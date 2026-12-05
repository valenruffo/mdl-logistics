/**
 * The Configuración block in the rail: the duplicate window the operator picks
 * (S3), saved on change and taking effect on the next run (S4), with the one
 * sentence that keeps the panel honest about the other refusal (S2b).
 *
 * What these tests pin, one rule each:
 *
 * 1. **The block exists in the rail** — an `h2` "Configuración" below SESIÓN and
 *    before ERRORES, one labelled `select` with exactly three options in the
 *    order `desactivado`, `24 horas`, `48 horas`, and the rail shows the value in
 *    force by reading it back from `/api/console`, never a default guess.
 * 2. **Changing it saves**, and the block reports the result inline: `guardado`
 *    on success, the server's reason in red on a refusal. An invalid value
 *    changes nothing: `POST /api/settings` refuses it and the stored file keeps
 *    the value it had.
 * 3. **The saved value is what the next run reads**: the store the create path
 *    opens on every attempt returns the new window, with no rebuild and no
 *    restart.
 * 4. **The panel does not imply the selector disables every refusal** (S2b): the
 *    line under it states that a run that was clicked and never reconciled
 *    always stops the message, whatever the window says.
 *
 * The route table itself is asserted in `tests/unit/ui-console.test.ts`, which
 * now carries `POST /api/settings` in the protected list.
 *
 * Everything is offline and fictional (R11): temporary directories, an executor
 * that refuses to run, the real client script against a tiny fake DOM and a
 * stubbed `fetch`. No browser, no panel, no network.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';

import type { ActionDeps } from '../../src/ui/actions';
import { loadSettings, saveSettings } from '../../src/ui/settings';
import { CLIENT_JS, PAGE_HTML, startUiServer } from '../../src/ui/server';
import { TEST_AUTH, authFetch } from './auth-fixtures';

// ------------------------------------------------------------- the fake DOM

/**
 * The slice of `Element` the client script uses. `textContent` reads like a
 * reader sees it: the node's own text followed by its descendants'.
 */
class FakeNode {
  children: FakeNode[] = [];
  attrs = new Map<string, string>();
  listeners = new Map<string, (() => void)[]>();
  ownText = '';
  className: string | null = '';
  hidden = false;
  disabled = false;
  value = '';

  constructor(
    readonly tagName: string,
    readonly id = '',
  ) {}

  appendChild(child: FakeNode): FakeNode {
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeNode): FakeNode {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    return child;
  }

  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  addEventListener(event: string, handler: () => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(handler);
    this.listeners.set(event, list);
  }

  fire(event: string): void {
    for (const handler of this.listeners.get(event) ?? []) handler();
  }

  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  /** The one selector the rail asks for is its dot, `.b`. */
  querySelectorAll(selector: string): FakeNode[] {
    if (selector !== '.b') return [];
    let dot = this.children.find((child) => (child.className ?? '').split(' ').includes('b'));
    if (dot === undefined) {
      dot = new FakeNode('span');
      dot.className = 'b';
      this.children.push(dot);
    }
    return [dot];
  }

  get textContent(): string {
    return this.ownText + this.children.map((child) => child.textContent).join('');
  }

  set textContent(value: string) {
    this.ownText = value;
    this.children = [];
  }
}

// ------------------------------------------------------- the page's own markup

/** The window options exactly as the page renders them, in document order. */
function pageWindowOptions(): { value: string; label: string }[] {
  const block = /<select id="duplicate-window"[^>]*>([\s\S]*?)<\/select>/.exec(PAGE_HTML);
  assert.ok(block, 'the rail renders the duplicate window select');
  return [...(block[1] ?? '').matchAll(/<option value="([^"]*)">([^<]*)<\/option>/g)].map((match) => ({
    value: match[1] ?? '',
    label: match[2] ?? '',
  }));
}

/** The select the page's markup describes, so the client renders a real control. */
function pageSelect(): FakeNode {
  const select = new FakeNode('select', 'duplicate-window');
  for (const option of pageWindowOptions()) {
    const node = new FakeNode('option');
    node.value = option.value;
    node.textContent = option.label;
    select.appendChild(node);
  }
  // A real select with no `selected` attribute reports its first option.
  select.value = pageWindowOptions()[0]?.value ?? '';
  return select;
}

// ------------------------------------------------------------- the harness

interface Reply {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
}

function jsonReply(status: number, value: unknown): Reply {
  return { ok: status >= 200 && status < 300, status, json: async () => value, text: async () => JSON.stringify(value) };
}

interface Harness {
  select: FakeNode;
  status: FakeNode;
  /** Every body posted to `/api/settings`, in order. */
  posted: { duplicateWindowHours?: unknown }[];
  /** Change the control the way the operator does and let the chain settle. */
  choose(value: string): Promise<void>;
  text(id: string): string;
  className(id: string): string;
  navigated: string[];
}

/**
 * Runs the real client script against the fake DOM and the page's own markup,
 * with `/api/console` answering the given snapshot and `/api/settings` answering
 * whatever the caller decides.
 */
async function renderWindow(
  snapshot: unknown,
  replySettings: (body: { duplicateWindowHours?: unknown }) => Reply,
): Promise<Harness> {
  const registry = new Map<string, FakeNode>();
  const navigated: string[] = [];
  const posted: { duplicateWindowHours?: unknown }[] = [];

  const node = (id: string): FakeNode => {
    let found = registry.get(id);
    if (found === undefined) {
      found = id === 'duplicate-window' ? pageSelect() : new FakeNode('div', id);
      registry.set(id, found);
    }
    return found;
  };

  const fakeDocument = {
    documentElement: new FakeNode('html'),
    getElementById: node,
    createElement: (tag: string) => new FakeNode(tag),
    location: {
      assign: (url: string) => {
        navigated.push(url);
      },
    },
  };

  const fakeFetch = async (url: string, init?: { method?: string; body?: string }) => {
    if (url === '/api/console') return jsonReply(200, snapshot);
    if (url === '/api/queue') return jsonReply(200, { entries: [], pending: 0 });
    if (url === '/api/settings') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { duplicateWindowHours?: unknown };
      posted.push(body);
      return replySettings(body);
    }
    throw new Error(`the page must not fetch ${url}`);
  };

  const fakeStorage = { getItem: () => null, setItem: () => undefined };

  const run = new Function('document', 'fetch', 'localStorage', 'matchMedia', CLIENT_JS);
  run(fakeDocument, fakeFetch, fakeStorage, undefined);

  const settle = async (): Promise<void> => {
    for (let tick = 0; tick < 4; tick += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  };
  await settle();

  return {
    select: node('duplicate-window'),
    status: node('duplicate-window-status'),
    posted,
    choose: async (value: string) => {
      node('duplicate-window').value = value;
      node('duplicate-window').fire('change');
      await settle();
    },
    text: (id) => node(id).textContent,
    className: (id) => node(id).className ?? '',
    navigated,
  };
}

// ------------------------------------------------------------- the fixtures

interface Box {
  root: string;
  recordDir: string;
  settingsPath: string;
}

async function box(name: string): Promise<Box> {
  const root = await mkdtemp(path.join(tmpdir(), `mdl-ui-settings-${name}-`));
  return {
    root,
    recordDir: path.join(root, 'run-records'),
    settingsPath: path.join(root, 'artifacts', 'settings.json'),
  };
}

async function cleanup(target: Box): Promise<void> {
  await rm(target.root, { recursive: true, force: true });
}

function deps(target: Box): ActionDeps {
  return {
    executor: {
      runDryRun: async () => {
        throw new Error('the settings panel never opens the panel');
      },
      runCreate: async () => {
        throw new Error('the settings panel never opens the panel');
      },
    },
    recordDir: target.recordDir,
    settingsPath: target.settingsPath,
  };
}

async function start(target: Box): Promise<{ url: string; close: () => Promise<void> }> {
  const started = await startUiServer({ port: 0, deps: deps(target), auth: TEST_AUTH });
  return { url: started.url, close: async () => await started.close() };
}

interface ConsoleBody {
  settings?: { duplicateWindowHours?: number };
  status?: string;
}

async function consoleBody(url: string): Promise<ConsoleBody> {
  const response = await authFetch(`${url}/api/console`);
  assert.equal(response.status, 200);
  return (await response.json()) as ConsoleBody;
}

async function postWindow(url: string, value: unknown): Promise<Response> {
  return authFetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ duplicateWindowHours: value }),
  });
}

// ------------------------- 1. the block, its three options and the value in force

test('the rail offers desactivado, 24 horas and 48 horas in order and shows the window in force', async () => {
  const target = await box('options');
  await saveSettings({ version: 1, duplicateWindowHours: 24 }, target.settingsPath);
  const server = await start(target);

  try {
    // The block is in the rail, below SESIÓN and before ERRORES, like the rest.
    const sessionAt = PAGE_HTML.indexOf('id="rail-session-heading"');
    const settingsAt = PAGE_HTML.indexOf('id="rail-settings-heading"');
    const errorsAt = PAGE_HTML.indexOf('id="rail-errors-heading"');
    const railEnd = PAGE_HTML.indexOf('</aside>');
    assert.ok(sessionAt > 0 && errorsAt > sessionAt, 'the rail still carries SESIÓN and ERRORES');
    assert.ok(settingsAt > sessionAt && settingsAt < errorsAt, 'Configuración sits between SESIÓN and ERRORES');
    assert.ok(settingsAt < railEnd, 'and inside the rail itself');
    assert.match(PAGE_HTML, /<h2 id="rail-settings-heading">Configuración<\/h2>/);

    // One labelled select with exactly the three choices, in the documented order.
    assert.equal(
      (PAGE_HTML.match(/<select/g) ?? []).length,
      1,
      'the rail offers exactly one select: no dialog, no second control',
    );
    assert.match(PAGE_HTML, /<label[^>]*for="duplicate-window"/, 'the select carries its own label');
    assert.deepEqual(pageWindowOptions(), [
      { value: '0', label: 'desactivado' },
      { value: '24', label: '24 horas' },
      { value: '48', label: '48 horas' },
    ]);

    // The window in force comes from the page's own data, not from a default.
    const snapshot = await consoleBody(server.url);
    assert.equal(snapshot.settings?.duplicateWindowHours, 24, 'GET /api/console carries the window in force');

    const rail = await renderWindow(snapshot, () => jsonReply(500, { status: 'unexpected' }));
    assert.equal(rail.select.value, '24', 'the select shows the window in force');
    assert.deepEqual(rail.navigated, [], 'nothing redirected the page');
  } finally {
    await server.close();
    await cleanup(target);
  }
});

// ------------------------------- 2. an invalid value is refused and changes nothing

test('an invalid window is refused with a reason and the stored file is untouched', async () => {
  const target = await box('invalid');
  await saveSettings({ version: 1, duplicateWindowHours: 24 }, target.settingsPath);
  const server = await start(target);

  try {
    for (const refused of [12, '24', null, undefined, 0.5]) {
      const response = await postWindow(server.url, refused);
      const body = (await response.json()) as { status: string; reason: string };
      assert.equal(response.status, 400, `${JSON.stringify(refused)} must be refused`);
      assert.equal(body.status, 'invalid-settings');
      assert.ok(body.reason.length > 0, 'the refusal is readable, not an empty string');
      assert.match(body.reason, /desactivado|24|48/, 'it names the values the operator may choose');

      assert.equal(
        (await loadSettings(target.settingsPath)).duplicateWindowHours,
        24,
        `${JSON.stringify(refused)} must not reach the file`,
      );
    }

    // Nothing half-written is left behind, and the page keeps reading the old value.
    assert.deepEqual(await readdir(path.join(target.root, 'artifacts')), ['settings.json']);
    assert.equal((await consoleBody(server.url)).settings?.duplicateWindowHours, 24);
  } finally {
    await server.close();
    await cleanup(target);
  }
});

// ------------------------------------- 3. a saved value is what the next run reads

test('changing the window from the rail saves it through the route', async () => {
  const target = await box('save');
  const server = await start(target);

  try {
    // No file yet: the page shows the shipped default and reads it back.
    assert.equal((await consoleBody(server.url)).settings?.duplicateWindowHours, 0, 'the default is desactivado');

    const rail = await renderWindow(await consoleBody(server.url), (body) =>
      jsonReply(200, { status: 'saved', settings: { duplicateWindowHours: body.duplicateWindowHours } }),
    );
    assert.equal(rail.select.value, '0', 'the rail starts on the value in force');

    await rail.choose('48');

    assert.deepEqual(rail.posted, [{ duplicateWindowHours: 48 }], 'the choice is posted once, as a number');
    assert.equal(rail.text('duplicate-window-status'), 'guardado', 'the block reports the save inline');
    assert.match(rail.className('duplicate-window-status'), /\bok\b/);
    assert.equal(rail.select.value, '48', 'and keeps showing what was saved');
  } finally {
    await server.close();
    await cleanup(target);
  }
});

test('a saved window is what the next run reads, with no rebuild and no restart', async () => {
  const target = await box('read-back');
  const server = await start(target);

  try {
    const response = await postWindow(server.url, 48);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { status: string; settings: { duplicateWindowHours: number } };
    assert.equal(body.status, 'saved');
    assert.equal(body.settings.duplicateWindowHours, 48);

    // The store the create path opens on every attempt now returns the new
    // window (S4), and a reload reads it back instead of a default guess.
    assert.equal((await loadSettings(target.settingsPath)).duplicateWindowHours, 48);
    assert.equal((await consoleBody(server.url)).settings?.duplicateWindowHours, 48, 'a reload reads it back');

    // And back to off, from the same panel, with no restart in between.
    assert.equal((await postWindow(server.url, 0)).status, 200);
    assert.equal((await loadSettings(target.settingsPath)).duplicateWindowHours, 0);
  } finally {
    await server.close();
    await cleanup(target);
  }
});

test('a refused save leaves the control on the value in force and shows the reason in red', async () => {
  const target = await box('refused-save');
  await saveSettings({ version: 1, duplicateWindowHours: 24 }, target.settingsPath);
  const server = await start(target);

  try {
    const reason = 'ventana inválida: elegí desactivado, 24 horas o 48 horas';
    const rail = await renderWindow(await consoleBody(server.url), () =>
      jsonReply(400, { status: 'invalid-settings', reason }),
    );
    assert.equal(rail.select.value, '24');

    await rail.choose('12');

    assert.equal(rail.text('duplicate-window-status'), reason, 'the problem is reported, not hidden');
    assert.match(rail.className('duplicate-window-status'), /\bbad\b/, 'in red');
    assert.notEqual(rail.text('duplicate-window-status'), 'guardado', 'a refusal never reads as saved');
    assert.equal(rail.select.value, '24', 'the control goes back to the value still in force');
    assert.equal((await loadSettings(target.settingsPath)).duplicateWindowHours, 24);
  } finally {
    await server.close();
    await cleanup(target);
  }
});

// ---------------------------------- 4. the panel never implies the gate is off

test('the panel says an unreconciled run always stops the message, whatever the window says', async () => {
  const note = /<p class="rail-line" id="duplicate-window-note">([^<]*)<\/p>/.exec(PAGE_HTML);
  assert.ok(note, 'the line under the select is rendered');
  const text = (note[1] ?? '').toLowerCase();

  assert.match(text, /clicke|clic/, 'it names the run that was clicked');
  assert.match(text, /sin resolver|sin conciliar|nunca se concili/, 'and that it was never reconciled');
  assert.match(text, /siempre frena|siempre bloquea|siempre detiene/, 'it says that case always stops the message');
  assert.match(text, /diga lo que diga|sea cual sea|pase lo que pase/, 'whatever this setting says (S2b)');

  // It sits between the select and the block's status, so it is read with the control.
  const selectAt = PAGE_HTML.indexOf('id="duplicate-window"');
  const noteAt = PAGE_HTML.indexOf('id="duplicate-window-note"');
  const statusAt = PAGE_HTML.indexOf('id="duplicate-window-status"');
  assert.ok(selectAt > 0 && noteAt > selectAt && statusAt > noteAt);
});

// ------------------------------- 5. the route follows the same rules as the queue

test('the settings route is cookie-protected and the console keeps its other sections', async () => {
  const target = await box('auth');
  const server = await start(target);

  try {
    // The route exists as data, and it is not in the public exception list.
    const { createRoutes } = await import('../../src/ui/server');
    const route = createRoutes(deps(target)).find(
      (candidate) => candidate.method === 'POST' && candidate.path === '/api/settings',
    );
    assert.ok(route, 'POST /api/settings is declared in the route table');
    assert.equal(route.public, false, 'it needs a session, exactly like /api/queue');

    const anonymous = await fetch(`${server.url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ duplicateWindowHours: 24 }),
    });
    assert.equal(anonymous.status, 401, 'POST /api/settings needs a session, exactly like /api/queue');
    assert.equal((await loadSettings(target.settingsPath)).duplicateWindowHours, 0, 'nothing was written');

    // The snapshot the rail already fetches keeps every section it had, and adds this one.
    const snapshot = (await (await authFetch(`${server.url}/api/console`)).json()) as Record<string, unknown>;
    for (const key of ['status', 'readAt', 'runtime', 'session', 'runs', 'artifacts', 'errors', 'warnings']) {
      assert.ok(key in snapshot, `GET /api/console still carries ${key}`);
    }
  } finally {
    await server.close();
    await cleanup(target);
  }
});
