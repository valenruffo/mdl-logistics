/**
 * The session renewal from the page's side (S8 and S10 of
 * `odd/tasks/duplicate-window.md`).
 *
 * The operator's rule, in their own words: "poneme un boton en configuracion que
 * sea Actualizar token … me abra el navegador todo perfecto para iniciar sesion,
 * poner mi codigo, y ahi que tome esa sesion y guarde todo y me cierre el
 * navegador solo automatico cuando este todo listo, no pienso tirar un solo
 * comando". So this file asserts the page, never a command: one button, one
 * viewer, the store's own browser screen, the operator's clicks and 2FA code
 * forwarded, and the dialog closing itself when the saved session is verified.
 *
 * What these tests pin, one rule each:
 *
 * 1. **The button is in Configuración and starts the renewal.** `Actualizar
 *    token` sits in that block with one line saying what it does and that it
 *    closes by itself; clicking it posts the start route and opens the viewer
 *    with the state the server answered.
 * 2. **The viewer shows the state word and the browser screen.** Every word is
 *    Spanish and comes from the state route; the screen is the screen route,
 *    refreshed on the interval; `cancelar` ends the dialog through its own route
 *    and stops the interval.
 * 3. **A click is forwarded at the image's own size.** The panel is a scaled
 *    copy of a 1280x800 browser, so the coordinates posted are the image's, never
 *    the CSS box's.
 * 4. **The code field forwards its text, clears, and Enter submits it** — and
 *    what was typed appears nowhere in the page, an attribute, a title, a URL or
 *    a sentence.
 * 5. **`listo` reloads the console snapshot**, so the rail shows the renewed
 *    expiry, and says so.
 * 6. **A terminal failure says what happened and offers to try again**: `falló`,
 *    `cancelado` and `vencido`.
 * 7. **The page invents no route**: it drives the renewal through exactly the
 *    five the server already answers.
 *
 * Everything is offline (R11): the real `CLIENT_JS` against a tiny fake DOM, a
 * stubbed `fetch` and an injected interval, so no browser, no store, no network.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SESSION_LOGIN_CANCEL_PATH,
  SESSION_LOGIN_INPUT_PATH,
  SESSION_LOGIN_SCREEN_PATH,
  SESSION_LOGIN_START_PATH,
  SESSION_LOGIN_STATE_PATH,
} from '../../src/ui/session-login';
import { CLIENT_JS, PAGE_HTML } from '../../src/ui/server';

// ------------------------------------------------------------- the fake DOM

/**
 * The slice of `Element` the client script uses. Text is kept apart from the
 * children so `textContent` reads the way a reader sees the line: the node's own
 * text followed by its descendants'.
 *
 * The three things a screenshot needs are here too, because the click scaling is
 * about them: the CSS box (`box`), the image's own size (`naturalWidth`,
 * `naturalHeight`) and where the pointer landed (`clientX`/`clientY` on the
 * fired event).
 */
class FakeNode {
  children: FakeNode[] = [];
  attrs = new Map<string, string>();
  listeners = new Map<string, ((event?: unknown) => void)[]>();
  ownText = '';
  className: string | null = '';
  hidden = false;
  disabled = false;
  value = '';
  src = '';
  naturalWidth = 0;
  naturalHeight = 0;
  box = { left: 0, top: 0, width: 0, height: 0 };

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

  addEventListener(event: string, handler: (payload?: unknown) => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(handler);
    this.listeners.set(event, list);
  }

  /** The operator's gesture: a click, a key, anything the client listens for. */
  fire(event: string, payload?: unknown): void {
    for (const handler of this.listeners.get(event) ?? []) handler(payload);
  }

  getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
    return this.box;
  }

  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  /** The one selector the rail asks for is its dot, `.b`; the page provides it. */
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

/** Every string the operator could read on the rendered page. */
function readableText(registry: Map<string, FakeNode>): string {
  const parts: string[] = [];
  for (const node of registry.values()) {
    parts.push(node.textContent, node.value, node.src, node.getAttribute('title') ?? '');
    for (const [name, value] of node.attrs) {
      if (name === 'aria-label' || name === 'title' || name === 'alt') parts.push(value);
    }
  }
  return parts.join('\n');
}

// ------------------------------------------------------------- the harness

interface Reply {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
}

function jsonReply(status: number, value: unknown): Reply {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => value,
    text: async () => JSON.stringify(value),
  };
}

/** One dialog state as the renewal's state route answers it. */
interface Fact {
  state: string;
  reason: string;
  active: boolean;
  check: string | null;
  elapsedMs: number;
}

const ENDED_STATES = ['listo', 'falló', 'cancelado', 'vencido'];

function fact(state: string, reason = ''): Fact {
  return {
    state,
    reason,
    active: ENDED_STATES.indexOf(state) === -1,
    check: state === 'listo' ? 'usable' : null,
    elapsedMs: 12_000,
  };
}

/** The console snapshot the rail reads, shaped as `/api/console` answers it. */
function consoleSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: 'ok',
    readAt: '2026-03-02T10:00:00.000Z',
    runtime: {},
    session: { lastCheck: null, expiry: { daysRemaining: 12, soon: false } },
    runs: { rows: [], total: 0 },
    artifacts: { runs: [] },
    errors: { latest: null },
    warnings: [],
    settings: { duplicateWindowHours: 0 },
    ...overrides,
  };
}

interface Replies {
  console: Reply;
  start: Reply;
  state: Reply;
  input: Reply;
  cancel: Reply;
}

/** The injected `setInterval`/`clearInterval`, ticked by the test. */
interface Clock {
  arm(callback: () => void, delayMs?: number): number;
  disarm(id: number): void;
  /** Runs every armed interval once and lets the promise chains settle. */
  tick(): Promise<void>;
  /** How many intervals are armed right now. */
  armed(): number;
}

function scheduler(): Clock {
  const timers = new Map<number, () => void>();
  let nextId = 1;
  return {
    arm: (callback) => {
      const id = nextId;
      nextId += 1;
      timers.set(id, callback);
      return id;
    },
    disarm: (id) => {
      timers.delete(id);
    },
    armed: () => timers.size,
    tick: async () => {
      for (const callback of [...timers.values()]) callback();
      await settle();
    },
  };
}

/** A few turns of the microtask/macrotask queue: one fetch and its render. */
async function settle(turns = 6): Promise<void> {
  for (let tick = 0; tick < turns; tick += 1) await new Promise((resolve) => setTimeout(resolve, 5));
}

interface Harness {
  node(id: string): FakeNode;
  text(id: string): string;
  className(id: string): string;
  /** Every request the page made, as `METHOD url`, in order. */
  calls: string[];
  /** Every body posted to the renewal's input route, in order. */
  inputs: Record<string, unknown>[];
  /** The next answers the stubbed routes give; a test replaces one per step. */
  replies: Replies;
  clock: Clock;
  /** Everything readable on the rendered page, for the no-echo assertions. */
  readable(): string;
}

/** Runs the real client script against the fake DOM, one stubbed route each. */
async function renderPage(initial: Partial<Replies> = {}): Promise<Harness> {
  const registry = new Map<string, FakeNode>();
  const calls: string[] = [];
  const inputs: Record<string, unknown>[] = [];
  const clock = scheduler();

  // The page's own markup says which blocks start closed: the harness reads it
  // rather than guessing, so `hidden` in the page is `hidden` in the test.
  const closedInMarkup = new Set(
    [...PAGE_HTML.matchAll(/id="([^"]+)"[^>]*\shidden(?=[\s>])/g)].map((match) => match[1] ?? ''),
  );

  const replies: Replies = {
    console: jsonReply(200, consoleSnapshot()),
    start: jsonReply(200, fact('abriendo')),
    state: jsonReply(200, fact('abriendo')),
    input: jsonReply(200, fact('esperando-codigo')),
    cancel: jsonReply(200, fact('cancelado', 'la actualización se canceló: el navegador se cerró.')),
    ...initial,
  };

  const node = (id: string): FakeNode => {
    let found = registry.get(id);
    if (found === undefined) {
      found = new FakeNode('div', id);
      if (closedInMarkup.has(id)) found.hidden = true;
      registry.set(id, found);
    }
    return found;
  };

  const fakeDocument = {
    documentElement: new FakeNode('html'),
    getElementById: node,
    createElement: (tag: string) => new FakeNode(tag),
    location: {
      assign: () => undefined,
    },
  };

  const fakeFetch = async (url: string, init?: { method?: string; body?: string }): Promise<Reply> => {
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push(method + ' ' + url);

    if (url === '/api/console') return replies.console;
    if (url === '/api/queue') return jsonReply(200, { entries: [], pending: 0 });
    if (url === SESSION_LOGIN_START_PATH) return replies.start;
    if (url === SESSION_LOGIN_STATE_PATH) return replies.state;
    if (url === SESSION_LOGIN_CANCEL_PATH) return replies.cancel;
    if (url === SESSION_LOGIN_INPUT_PATH) {
      inputs.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return replies.input;
    }
    throw new Error(`the page must not fetch ${url}`);
  };

  const fakeStorage = { getItem: () => null, setItem: () => undefined };

  // The script is an IIFE: its `setInterval`/`clearInterval` come from these
  // parameters, which is how the test owns the clock.
  const run = new Function(
    'document',
    'fetch',
    'localStorage',
    'matchMedia',
    'setInterval',
    'clearInterval',
    CLIENT_JS,
  );
  run(fakeDocument, fakeFetch, fakeStorage, undefined, clock.arm, clock.disarm);
  await settle();

  return {
    node,
    text: (id) => node(id).textContent,
    className: (id) => node(id).className ?? '',
    calls,
    inputs,
    replies,
    clock,
    readable: () => readableText(registry),
  };
}

// ------------------------------------- 1. the button, in Configuración, starts

test('the Configuración block offers Actualizar token and the click starts the renewal', async () => {
  // The block, its button and its one line, from the page's own markup.
  const settingsAt = PAGE_HTML.indexOf('id="rail-settings-heading"');
  const errorsAt = PAGE_HTML.indexOf('id="rail-errors-heading"');
  const buttonAt = PAGE_HTML.indexOf('id="session-renew-button"');
  assert.ok(settingsAt > 0 && errorsAt > settingsAt, 'the rail still carries Configuración before Errores');
  assert.ok(buttonAt > settingsAt && buttonAt < errorsAt, 'Actualizar token sits inside Configuración');
  assert.match(PAGE_HTML, /<button type="button" id="session-renew-button">Actualizar token<\/button>/);

  const note = /<p class="rail-line" id="session-renew-note">([\s\S]*?)<\/p>/.exec(PAGE_HTML);
  assert.ok(note, 'the button carries the one line that says what it does');
  const line = (note[1] ?? '').toLowerCase();
  assert.match(line, /navegador/, 'it says it opens the store browser');
  assert.match(line, /contrase/, 'where the operator types their password');
  assert.match(line, /c[oó]digo/, 'and their code');
  assert.match(line, /se cierra solo/, 'and that it closes by itself');
  assert.match(line, /sin comando|no hace falta ning[uú]n comando/, 'and needs no command');

  // The viewer: every element it drives exists in the markup, closed until asked.
  assert.match(PAGE_HTML, /<section[^>]*id="session-renew"[^>]*\shidden/);
  for (const id of [
    'session-renew-state',
    'session-renew-live',
    'session-renew-screen',
    'session-renew-code',
    'session-renew-code-send',
    'session-renew-cancel',
    'session-renew-message',
    'session-renew-status',
  ]) {
    assert.match(PAGE_HTML, new RegExp(`id="${id}"`), `the page renders #${id}`);
  }
  assert.match(PAGE_HTML, /id="session-renew-cancel">cancelar</, 'the control is the operator\'s word');
  assert.match(PAGE_HTML, /id="session-renew-code-send">Enviar código</, 'and the code has its own button');

  const page = await renderPage();
  assert.equal(page.node('session-renew').hidden, true, 'the viewer is closed until the operator asks');

  page.node('session-renew-button').fire('click');
  await settle();

  assert.ok(page.calls.includes('POST /api/session-login/start'), 'the click starts the renewal');
  assert.equal(page.node('session-renew').hidden, false, 'and opens the viewer');
  assert.equal(page.text('session-renew-state'), 'abriendo', 'the state word is the server\'s own');
  assert.equal(page.node('session-renew-button').disabled, true, 'the button spins while the dialog runs');
  assert.match(page.node('session-renew-button').className ?? '', /\bworking\b/);
});

// ------------------------------------ 2. the state word and the browser screen

test('the viewer shows the state word and the screen, refreshed, with cancelar', async () => {
  const page = await renderPage();
  page.node('session-renew-button').fire('click');
  await settle();

  page.replies.state = jsonReply(200, fact('esperando-login'));
  await page.clock.tick();

  assert.equal(page.text('session-renew-state'), 'esperando el login', 'the state word is Spanish');
  const screen = page.node('session-renew-screen');
  assert.ok(
    screen.src.startsWith(SESSION_LOGIN_SCREEN_PATH),
    'the screen is the screen route, not an artifact',
  );
  assert.equal(page.node('session-renew-live').hidden, false, 'the live controls are on screen while it waits');

  const firstFrame = screen.src;
  page.replies.state = jsonReply(200, fact('esperando-codigo'));
  await page.clock.tick();

  assert.equal(page.text('session-renew-state'), 'esperando el código');
  assert.notEqual(screen.src, firstFrame, 'the screen refreshes on the interval');

  // cancelar ends the dialog through its own route, and the interval stops.
  page.replies.cancel = jsonReply(
    200,
    fact('cancelado', 'la actualización se canceló: el navegador se cerró y el archivo de sesión quedó como estaba.'),
  );
  page.node('session-renew-cancel').fire('click');
  await settle();

  assert.ok(page.calls.includes('POST /api/session-login/cancel'), 'cancelar uses the cancel route');
  assert.equal(page.text('session-renew-state'), 'cancelado');
  assert.equal(page.clock.armed(), 0, 'a terminal state stops the interval');

  const cancelledFrame = screen.src;
  await page.clock.tick();
  assert.equal(screen.src, cancelledFrame, 'and no further frame is requested');
});

// --------------------------- 3. a click is forwarded at the image's own size

test('a click on the screen is forwarded as coordinates of the image, not the CSS box', async () => {
  const page = await renderPage();
  page.node('session-renew-button').fire('click');
  await settle();
  page.replies.state = jsonReply(200, fact('esperando-login'));
  await page.clock.tick();

  // The panel shows a 1280x800 browser scaled into 640x400 CSS pixels.
  const screen = page.node('session-renew-screen');
  screen.naturalWidth = 1280;
  screen.naturalHeight = 800;
  screen.box = { left: 0, top: 0, width: 640, height: 400 };

  screen.fire('click', { clientX: 100, clientY: 50 });
  await settle();

  assert.deepEqual(page.inputs, [{ x: 200, y: 100 }], 'the click goes to the browser, scaled up');

  // The viewport is not always at the origin: the box's own offset is removed
  // first, so the same gesture on a scrolled page lands on the same pixel.
  screen.box = { left: 40, top: 10, width: 320, height: 200 };
  screen.fire('click', { clientX: 140, clientY: 60 });
  await settle();

  assert.deepEqual(page.inputs[1], { x: 400, y: 200 }, 'the CSS offset is not part of the click');
  assert.deepEqual(
    page.inputs.map((input) => Object.keys(input).sort()),
    [['x', 'y'], ['x', 'y']],
    'a click posts coordinates and nothing else',
  );
});

// ------------------------------------------ 4. the code field forwards, clears

test('the code field forwards its text and clears, and Enter submits it', async () => {
  const page = await renderPage();
  page.node('session-renew-button').fire('click');
  await settle();
  page.replies.state = jsonReply(200, fact('esperando-codigo'));
  await page.clock.tick();

  const field = page.node('session-renew-code');
  field.value = '482913';
  page.node('session-renew-code-send').fire('click');
  await settle();

  assert.deepEqual(page.inputs, [{ text: '482913' }], 'the code goes as text, once');
  assert.equal(field.value, '', 'the field clears itself');
  assert.equal(page.readable().includes('482913'), false, 'the code appears nowhere on the page');

  field.value = '112233';
  field.fire('keydown', { key: 'Enter' });
  await settle();

  assert.deepEqual(page.inputs[1], { text: '112233' }, 'Enter submits the same way');
  assert.equal(field.value, '', 'and clears too');
  assert.equal(page.readable().includes('112233'), false, 'no echo, no title, no URL, no sentence');

  // An accidental Enter in an empty field is not an empty code.
  field.fire('keydown', { key: 'Enter' });
  await settle();
  assert.equal(page.inputs.length, 2, 'an empty field posts nothing');
});

// ---------------------------------- 5. listo reloads the rail and says so

test('listo reloads the console snapshot, so the rail shows the renewed expiry', async () => {
  const page = await renderPage();
  assert.equal(page.text('rail-expiry'), 'vence en 12 días', 'the rail starts on the expiry it read');

  page.node('session-renew-button').fire('click');
  await settle();

  page.replies.state = jsonReply(200, fact('guardando'));
  await page.clock.tick();
  assert.equal(page.text('session-renew-state'), 'guardando');
  assert.doesNotMatch(
    page.text('session-renew-message'),
    /listo/i,
    'nothing says listo on a file whose check has not answered (S10)',
  );
  assert.equal(page.node('session-renew-button').disabled, true, 'still spinning while it saves and checks');

  // The verified session: the next console read carries the renewed expiry.
  page.replies.console = jsonReply(
    200,
    consoleSnapshot({
      session: {
        lastCheck: { runAt: '2026-03-02T10:05:00.000Z', result: 'usable', exitCode: 0, durationMs: 11_000 },
        expiry: { daysRemaining: 30, soon: false },
      },
    }),
  );
  page.replies.state = jsonReply(200, fact('listo'));

  const readsBefore = page.calls.filter((call) => call === 'GET /api/console').length;
  await page.clock.tick();
  await settle();

  assert.equal(page.text('session-renew-state'), 'listo');
  assert.equal(page.clock.armed(), 0, 'listo is terminal: the interval stops');
  assert.ok(
    page.calls.filter((call) => call === 'GET /api/console').length > readsBefore,
    'the console snapshot is read again',
  );
  assert.equal(page.text('rail-expiry'), 'vence en 30 días', 'the rail shows the renewed expiry');

  const message = page.text('session-renew-message');
  assert.match(message, /guardada y verificada/, 'the panel says the session is saved and verified');
  assert.match(message, /vencimiento/, 'and that the rail now shows the new expiry');
  assert.equal(page.node('session-renew-button').disabled, false, 'the button is ready again');
});

// ------------------------ 6. a terminal failure says what happened, and offers

test('falló, cancelado and vencido say what happened and offer to try again', async () => {
  const scenarios = [
    {
      state: 'falló',
      word: 'falló',
      tone: 'bad',
      reason: 'la sesión se guardó pero el chequeo no la aprobó (resultado: unusable): no se informa «listo».',
    },
    {
      state: 'cancelado',
      word: 'cancelado',
      tone: 'warn',
      reason: 'la actualización se canceló: el navegador se cerró y el archivo de sesión quedó como estaba.',
    },
    {
      state: 'vencido',
      word: 'vencido',
      tone: 'warn',
      reason:
        'la actualización no se completó en 10 minuto(s): el navegador se cerró solo y el archivo de sesión quedó como estaba.',
    },
  ];

  for (const scenario of scenarios) {
    const page = await renderPage();
    page.node('session-renew-button').fire('click');
    await settle();

    page.replies.state = jsonReply(200, fact(scenario.state, scenario.reason));
    await page.clock.tick();

    assert.equal(page.text('session-renew-state'), scenario.word, `the state word is ${scenario.word}`);
    const message = page.text('session-renew-message');
    assert.ok(message.includes(scenario.reason), `${scenario.word} says what happened`);
    assert.match(message, /Actualizar token/, 'and offers to try again');
    assert.match(page.className('session-renew-message'), new RegExp(`\\b${scenario.tone}\\b`));
    assert.equal(page.node('session-renew-live').hidden, true, 'there is nothing left to drive');
    assert.equal(page.clock.armed(), 0, 'and nothing left to poll');
    assert.equal(page.node('session-renew-button').disabled, false, 'a retry is one click away');
    assert.doesNotMatch(page.node('session-renew-button').className ?? '', /working/);
  }
});

// ------------------------------------------- 7. the five routes, and no other

test('the page drives the renewal through the five existing routes and invents no other', () => {
  const referenced = [...new Set([...CLIENT_JS.matchAll(/\/api\/session-login\/[a-z-]+/g)].map((match) => match[0]))];
  assert.deepEqual(
    referenced.sort(),
    [
      SESSION_LOGIN_CANCEL_PATH,
      SESSION_LOGIN_INPUT_PATH,
      SESSION_LOGIN_SCREEN_PATH,
      SESSION_LOGIN_START_PATH,
      SESSION_LOGIN_STATE_PATH,
    ].sort(),
    'the client names exactly the routes the server answers',
  );
});
