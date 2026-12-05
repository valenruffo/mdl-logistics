/**
 * The server side of the session renewal (T4a): one login dialog per process.
 *
 * Everything here is offline (R11): the browser, the session probe and the
 * session check are injected fakes, so no Chromium is launched and nothing leaves
 * the loopback socket. What is asserted:
 *
 *  - a start takes the shared browser lock, opens the browser and reaches
 *    `esperando-login`, and a second start never opens a second browser (S8);
 *  - nothing the operator types comes back in an answer, into a file, or into the
 *    invalid-input message (S11);
 *  - the admin shell saves the storageState atomically at mode 600 (POSIX), closes
 *    the browser, and only then runs the check; `listo` waits for it, and a check
 *    that does not pass never reports `listo` (S9, S10);
 *  - a cancel and a timeout close the browser by themselves and leave the previous
 *    session file byte-identical (S12);
 *  - the shared lock comes back on every path, and a login dialog and a session
 *    check can never share a Chromium;
 *  - the five routes are protected like every other route and the screen answers
 *    real PNG bytes from memory.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { SessionCheckResult } from '../../src/ui/sessionCheck';
import { LOCK_BUSY_MESSAGE, SingleFlightLock, browserLock } from '../../src/ui/lock';
import {
  LOGIN_INPUT_INVALID_MESSAGE,
  LOGIN_NO_BROWSER_MESSAGE,
  SESSION_LOGIN_CANCEL_PATH,
  SESSION_LOGIN_HOLDER,
  SESSION_LOGIN_INPUT_PATH,
  SESSION_LOGIN_SCREEN_PATH,
  SESSION_LOGIN_START_PATH,
  SESSION_LOGIN_STATE_PATH,
  contextSeedFor,
  createLoginSession,
  loginInputFrom,
  openLoginEntry,
  saveStorageState,
  type LoginBrowser,
  type LoginPage,
  type LoginProbeState,
  type LoginSession,
} from '../../src/ui/session-login';
import type { ActionDeps, UiExecutor } from '../../src/ui/actions';
import { createRoutes, handleRequest } from '../../src/ui/server';
import { testContext } from './auth-fixtures';

/** The bytes a fake screenshot answers: a PNG signature is enough to prove the pass-through. */
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A session file as it was before the renewal: mode and bytes are what S12 protects. */
const PREVIOUS_SESSION = `${JSON.stringify({ cookies: [{ name: 'admn_session', value: 'vieja' }], origins: [] }, null, 2)}\n`;

const FIXED_STORAGE_STATE = { cookies: [{ name: 'admn_session', value: 'nueva' }], origins: [] };

// ------------------------------------------------------------------ helpers

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** Polls a condition, so a test never depends on a fixed number of ticks. */
async function waitFor(what: string, condition: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (condition()) return;
    if (Date.now() >= deadline) assert.fail(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** Polls a condition that itself has to read the disk. */
async function waitUntil(what: string, condition: () => Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() >= deadline) assert.fail(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** The backups the renewal put aside, so a test can prove one existed and then went away. */
async function backupFiles(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  return (await readdir(dir)).filter((name) => name.includes('.bak-'));
}

/** A throwaway directory per test; removed in the test's own teardown. */
async function box(name: string): Promise<{ root: string; sessionDir: string; sessionPath: string }> {
  const root = await mkdtemp(path.join(tmpdir(), `mdl-login-${name}-`));
  const sessionDir = path.join(root, 'session');
  return { root, sessionDir, sessionPath: path.join(sessionDir, 'storage-state.json') };
}

/** The bytes of a file, or `null` when it does not exist. */
async function bytesOf(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return null;
  }
}

/** Every file under `dir`, so a test can prove nothing was written anywhere. */
async function filesUnder(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await filesUnder(full)));
    else found.push(full);
  }
  return found;
}

interface FakeBrowser {
  browser: LoginBrowser;
  /** What the dialog sent to the page, in order. */
  sent: string[];
  closes: () => number;
  shots: () => number;
  /** How many times the dialog took the session out, one per save attempt. */
  storageStates: () => number;
}

/** A browser the dialog can drive without Playwright: it records, it never renders. */
function fakeBrowser(storageState: unknown = FIXED_STORAGE_STATE): FakeBrowser {
  const sent: string[] = [];
  let closed = 0;
  let shots = 0;
  let storageStates = 0;

  const page: LoginPage = {
    mouse: {
      click: async (x, y) => {
        sent.push(`click ${String(x)},${String(y)}`);
      },
    },
    keyboard: {
      press: async (key) => {
        sent.push(`key ${key}`);
      },
      type: async (text) => {
        sent.push(`text ${text}`);
      },
    },
    screenshot: async () => {
      shots += 1;
      await sleep(1);
      return PNG_BYTES;
    },
  };

  const browser: LoginBrowser = {
    page,
    storageState: async () => {
      storageStates += 1;
      return storageState;
    },
    close: async () => {
      closed += 1;
    },
  };

  return { browser, sent, closes: () => closed, shots: () => shots, storageStates: () => storageStates };
}

interface DialogOptions {
  sessionPath: string;
  browser?: FakeBrowser;
  probe?: () => LoginProbeState;
  check?: () => Promise<SessionCheckResult>;
  openLogin?: () => Promise<LoginBrowser>;
  lock?: SingleFlightLock;
  timeoutMs?: number;
}

interface Dialog {
  session: LoginSession;
  fake: FakeBrowser;
  lock: SingleFlightLock;
  opens: () => number;
  /** How many times the dialog entered its check, so a test can release a gate safely. */
  checks: () => number;
}

function dialog(options: DialogOptions): Dialog {
  const fake = options.browser ?? fakeBrowser();
  const lock = options.lock ?? new SingleFlightLock();
  let opens = 0;
  let checks = 0;

  const session = createLoginSession({
    lock,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    openLogin: async () => {
      opens += 1;
      if (options.openLogin !== undefined) return await options.openLogin();
      return { browser: fake.browser, sessionPath: options.sessionPath };
    },
    probe: async () => (options.probe === undefined ? 'login-form' : options.probe()),
    check: async () => {
      checks += 1;
      return options.check === undefined ? 'usable' : await options.check();
    },
  });

  return { session, fake, lock, opens: () => opens, checks: () => checks };
}

async function startAndWait(session: LoginSession): Promise<void> {
  const started = await session.start();
  assert.equal(started.ok, true, 'the dialog must hold the lock at start');
  await waitFor('the dialog to wait for the operator', () => {
    const state = session.state().state;
    return state === 'esperando-login' || state === 'esperando-codigo';
  });
}

// -------------------------------------------------------------- 1. the start

test('a start takes the shared lock, opens the browser and waits for the login', async () => {
  const { root, sessionPath } = await box('start');
  const page = dialog({ sessionPath });

  try {
    const started = await page.session.start();
    assert.equal(started.ok, true);
    assert.equal(page.session.state().state, 'abriendo', 'the answer is immediate: opening takes seconds');
    assert.equal(page.lock.holder, SESSION_LOGIN_HOLDER, 'the dialog holds the one-Chromium lock');

    await waitFor('esperando-login', () => page.session.state().state === 'esperando-login');
    assert.equal(page.opens(), 1);
    assert.equal(page.session.state().active, true);
    assert.equal(page.session.state().check, null);

    // One session per process: a second start never opens a second browser.
    const again = await page.session.start();
    assert.equal(again.ok, true);
    await sleep(20);
    assert.equal(page.opens(), 1, 'a second start reused the session in flight');
  } finally {
    await page.session.cancel();
    await rm(root, { recursive: true, force: true });
  }
});

test('the two-factor step is its own state, not a guess by the page', async () => {
  const { root, sessionPath } = await box('code');
  const page = dialog({ sessionPath, probe: () => 'code-form' });

  try {
    await startAndWait(page.session);
    assert.equal(page.session.state().state, 'esperando-codigo');
  } finally {
    await page.session.cancel();
    await rm(root, { recursive: true, force: true });
  }
});

// ------------------------------------------------------- 2. the silence (S11)

test('a typed text never comes back and never reaches a file', async () => {
  const { root, sessionDir, sessionPath } = await box('silence');
  const secret = 'CODIGO-SECRETO-2FA-998877';
  const page = dialog({ sessionPath });

  try {
    await startAndWait(page.session);

    const answer = await page.session.input({ kind: 'text', text: secret });
    assert.equal(answer.ok, true);
    assert.match(JSON.stringify(answer), /esperando-login/);
    assert.doesNotMatch(JSON.stringify(answer), new RegExp(secret), 'the answer never echoes what was typed');
    assert.deepEqual(
      Object.keys((answer as { fact: Record<string, unknown> }).fact).sort(),
      ['active', 'check', 'elapsedMs', 'reason', 'state'],
      'the answer is only the state',
    );

    // It did reach the login form: the dialog is a window, not a filter.
    assert.match(page.fake.sent.join('\n'), new RegExp(secret));

    // Nor does it reach any file: no session file exists yet, and the whole box is silent.
    for (const file of await filesUnder(root)) {
      assert.doesNotMatch(await readFile(file, 'utf8'), new RegExp(secret), `${file} must not hold the text`);
    }
    assert.equal(await bytesOf(sessionPath), null, 'nothing is saved before the admin shell appears');

    // The input route's own refusal is fixed text: it never repeats what arrived.
    assert.equal(loginInputFrom({ text: secret, key: 'Enter' }), null);
    assert.doesNotMatch(LOGIN_INPUT_INVALID_MESSAGE, new RegExp(secret));
    assert.equal(await bytesOf(path.join(sessionDir, 'storage-state.json')), null);
  } finally {
    await page.session.cancel();
    await rm(root, { recursive: true, force: true });
  }
});

test('a click and a key are forwarded, and nothing is sent when no browser is open', async () => {
  const { root, sessionPath } = await box('input');
  const page = dialog({ sessionPath });

  try {
    const idle = await page.session.input({ kind: 'key', key: 'Enter' });
    assert.equal(idle.ok, false);
    assert.equal((idle as { status: number }).status, 409);
    assert.equal((idle as { reason: string }).reason, LOGIN_NO_BROWSER_MESSAGE);
    assert.deepEqual(page.fake.sent, [], 'no browser, no input');

    await startAndWait(page.session);
    const clicked = await page.session.input({ kind: 'click', x: 12, y: 34 });
    assert.equal(clicked.ok, true);
    const pressed = await page.session.input({ kind: 'key', key: 'Enter' });
    assert.equal(pressed.ok, true);
    assert.deepEqual(page.fake.sent, ['click 12,34', 'key Enter']);
  } finally {
    await page.session.cancel();
    await rm(root, { recursive: true, force: true });
  }
});

// ------------------------------------------- 3. the save, the close and S9/S10

test('the admin shell saves the file, closes the browser, and «listo» waits for the check', async () => {
  const { root, sessionDir, sessionPath } = await box('save');
  const gate = deferred<SessionCheckResult>();
  let checks = 0;
  const page = dialog({
    sessionPath,
    probe: () => 'ready',
    check: async () => {
      checks += 1;
      return await gate.promise;
    },
  });

  try {
    await page.session.start();
    await waitFor('guardando', () => page.session.state().state === 'guardando');
    await waitFor('the session file', () => existsSync(sessionPath));

    // Saved, closed, then checked — in that order, and never "listo" before the verdict.
    assert.deepEqual(JSON.parse(await readFile(sessionPath, 'utf8')), FIXED_STORAGE_STATE);
    assert.equal(page.fake.closes(), 1, 'the browser is closed before the check runs');
    assert.equal(checks, 1);
    assert.equal(page.session.state().state, 'guardando');
    assert.equal(page.session.state().active, true, 'the renewal is still in flight while the check runs');
    const noScreen = await page.session.screen();
    assert.equal(noScreen.ok, false, 'the browser is already closed: there is nothing left to screenshot');
    assert.equal(
      (await readdir(sessionDir)).some((name) => name.includes('.tmp-')),
      false,
      'the temp file is renamed, never left',
    );
    assert.equal(page.lock.holder, SESSION_LOGIN_HOLDER, 'the lock is held through the check');

    if (process.platform !== 'win32') {
      const mode = (await stat(sessionPath)).mode & 0o777;
      assert.equal(mode, 0o600, 'the session file is readable by its owner only');
    }

    gate.resolve('usable');
    await waitFor('listo', () => page.session.state().state === 'listo');
    assert.equal(page.session.state().check, 'usable');
    assert.equal(page.session.state().active, false);
    assert.equal(page.lock.free, true, 'the lock came back');
  } finally {
    gate.resolve('usable');
    await page.session.cancel();
    await rm(root, { recursive: true, force: true });
  }
});

test('a check that does not pass never reports «listo»', async () => {
  const { root, sessionPath } = await box('unusable');
  const page = dialog({ sessionPath, probe: () => 'ready', check: async () => 'unusable' });

  try {
    await page.session.start();
    await waitFor('the verdict', () => page.session.state().state === 'falló');
    assert.equal(page.session.state().check, 'unusable');
    assert.match(page.session.state().reason, /unusable/, 'the closed result is named, its output is not');
    assert.equal(page.lock.free, true);
  } finally {
    await page.session.cancel();
    await rm(root, { recursive: true, force: true });
  }
});

test('a failing open ends in «falló» with the browser lock back', async () => {
  const { root, sessionPath } = await box('open-failure');
  const page = dialog({
    sessionPath,
    openLogin: async () => {
      throw new Error('no browser on this machine');
    },
  });

  try {
    await page.session.start();
    await waitFor('the failure', () => page.session.state().state === 'falló');
    assert.match(page.session.state().reason, /no browser on this machine/);
    assert.equal(page.lock.free, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------- 4. cancel, timeout, and the file (S12)

test('a cancel closes the browser and leaves the previous session file byte-identical', async () => {
  const { root, sessionDir, sessionPath } = await box('cancel');
  await mkdir(sessionDir, { recursive: true });
  await writeFile(sessionPath, PREVIOUS_SESSION, { encoding: 'utf8' });
  const page = dialog({ sessionPath });

  try {
    await startAndWait(page.session);
    await page.session.input({ kind: 'text', text: 'algo-a-medio-escribir' });
    await page.session.cancel();

    assert.equal(page.session.state().state, 'cancelado');
    assert.equal(page.fake.closes(), 1, 'cancel closed the browser');
    assert.equal(page.lock.free, true);
    assert.equal(await readFile(sessionPath, 'utf8'), PREVIOUS_SESSION, 'the previous file is untouched');
    assert.deepEqual(await readdir(sessionDir), ['storage-state.json'], 'cancel wrote no temp file');

    // A cancelled dialog is over, not stuck: the next start opens a fresh browser.
    await startAndWait(page.session);
    assert.equal(page.opens(), 2, 'a terminal dialog never reuses the closed browser');
    await page.session.cancel();
  } finally {
    await page.session.cancel();
    await rm(root, { recursive: true, force: true });
  }
});

test('a cancel while the browser is still opening closes it as soon as it exists', async () => {
  const { root, sessionPath } = await box('cancel-opening');
  const gate = deferred<void>();
  const fake = fakeBrowser();
  const session = createLoginSession({
    lock: new SingleFlightLock(),
    openLogin: async () => {
      await gate.promise;
      return { browser: fake.browser, sessionPath };
    },
    probe: async () => 'login-form',
    check: async () => 'usable',
  });

  try {
    const started = await session.start();
    assert.equal(started.ok, true);
    assert.equal((await session.cancel()).state, 'cancelado');

    // The browser arrives after the cancel: it must not survive the dialog.
    gate.resolve();
    await waitFor('the late browser to be closed', () => fake.closes() === 1);
    assert.equal(session.state().state, 'cancelado', 'a late browser does not resurrect the dialog');
    assert.equal(session.state().active, false);
  } finally {
    await session.cancel();
    await rm(root, { recursive: true, force: true });
  }
});

test('a timeout ends the session by itself and leaves the previous session file byte-identical', async () => {
  const { root, sessionDir, sessionPath } = await box('timeout');
  await mkdir(sessionDir, { recursive: true });
  await writeFile(sessionPath, PREVIOUS_SESSION, { encoding: 'utf8' });
  const page = dialog({ sessionPath, timeoutMs: 25 });

  try {
    await page.session.start();
    await waitFor('vencido', () => page.session.state().state === 'vencido');
    assert.match(page.session.state().reason, /no se completó/);
    assert.equal(page.fake.closes(), 1, 'the timeout closed the browser');
    assert.equal(page.lock.free, true);
    assert.equal(await readFile(sessionPath, 'utf8'), PREVIOUS_SESSION, 'the previous file is untouched');
    assert.deepEqual(await readdir(sessionDir), ['storage-state.json']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ----------------------------------------------- 5. the one-Chromium lock

test('a login dialog and a session check never share one Chromium', async () => {
  const { root, sessionPath } = await box('shared-lock');
  assert.equal(browserLock.free, true, 'the shared lock must be free before this test');
  const page = dialog({ sessionPath, lock: browserLock });

  try {
    // A check in flight refuses the start, names itself, and opens nothing.
    const lease = browserLock.tryAcquire('session-check');
    assert.equal(lease.ok, true);
    const refused = await page.session.start();
    assert.equal(refused.ok, false);
    assert.equal((refused as { holder: string }).holder, 'session-check');
    assert.equal((refused as { reason: string }).reason, LOCK_BUSY_MESSAGE);
    assert.equal(page.opens(), 0, 'the refused start opened no browser');
    assert.equal(page.session.state().state, 'cancelado', 'a refused start changes nothing');

    if (lease.ok) lease.release();
    await startAndWait(page.session);
    assert.equal(browserLock.holder, SESSION_LOGIN_HOLDER);

    // And a check cannot take it back while the dialog is open.
    const stolen = browserLock.tryAcquire('session-check');
    assert.equal(stolen.ok, false);
    if (!stolen.ok) assert.equal(stolen.holder, SESSION_LOGIN_HOLDER);
  } finally {
    await page.session.cancel();
    assert.equal(browserLock.free, true, 'cancel released the shared lock');
    await rm(root, { recursive: true, force: true });
  }
});

test('the shared lock comes back after success, a failed check, a cancel and a timeout', async () => {
  const paths: Array<{ name: string; run: (session: LoginSession) => Promise<void> }> = [
    {
      name: 'success',
      run: async (session) => {
        await session.start();
        await waitFor('listo', () => session.state().state === 'listo');
      },
    },
    {
      name: 'a check that does not pass',
      run: async (session) => {
        await session.start();
        await waitFor('falló', () => session.state().state === 'falló');
      },
    },
    {
      name: 'cancel',
      run: async (session) => {
        await startAndWait(session);
        await session.cancel();
      },
    },
    {
      name: 'timeout',
      run: async (session) => {
        await session.start();
        await waitFor('vencido', () => session.state().state === 'vencido');
      },
    },
  ];

  const { root, sessionPath } = await box('every-path');
  try {
    for (const scenario of paths) {
      assert.equal(browserLock.free, true, `the lock must be free before «${scenario.name}»`);
      const page = dialog({
        sessionPath,
        lock: browserLock,
        timeoutMs: 25,
        probe: () => (scenario.name === 'cancel' || scenario.name === 'timeout' ? 'login-form' : 'ready'),
        check: async () => (scenario.name === 'success' ? 'usable' : 'unusable'),
      });
      await scenario.run(page.session);
      assert.equal(browserLock.free, true, `«${scenario.name}» must leave the lock free`);
      await page.session.cancel();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the lock still names its two original holders with the same sentence', () => {
  // Touched by T4a: the union gained a value. The old ones still behave as before.
  const lock = new SingleFlightLock();
  const run = lock.tryAcquire('run');
  assert.equal(run.ok, true);
  const refused = lock.tryAcquire('session-check');
  assert.equal(refused.ok, false);
  if (!refused.ok) {
    assert.equal(refused.holder, 'run');
    assert.equal(refused.reason, LOCK_BUSY_MESSAGE);
  }
  if (run.ok) run.release();
  assert.equal(lock.free, true);
  assert.match(LOCK_BUSY_MESSAGE, /un solo Chromium/);
});

// ------------------------------------------------ 6. the screen, not stored

test('the screen answers one screenshot at a time and is never stored', async () => {
  const { root, sessionPath } = await box('screen');
  const page = dialog({ sessionPath });

  try {
    const idle = await page.session.screen();
    assert.equal(idle.ok, false);
    assert.equal((idle as { status: number }).status, 409);

    await startAndWait(page.session);

    const [first, second] = await Promise.all([page.session.screen(), page.session.screen()]);
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.deepEqual((first as { png: Uint8Array }).png, PNG_BYTES);
    assert.deepEqual((second as { png: Uint8Array }).png, PNG_BYTES);
    assert.equal(page.fake.shots(), 1, 'two concurrent reads share the one screenshot in flight');

    await page.session.screen();
    assert.equal(page.fake.shots(), 2, 'a later read takes a fresh one');

    assert.deepEqual(await filesUnder(root), [], 'no frame is written anywhere');
  } finally {
    await page.session.cancel();
    await rm(root, { recursive: true, force: true });
  }
});

// ------------------------------------------------- 7. the atomic 600 save

test('saveStorageState writes atomically, at mode 600, and leaves no temp file', async () => {
  const { root, sessionDir, sessionPath } = await box('atomic');
  try {
    await saveStorageState(sessionPath, FIXED_STORAGE_STATE);
    assert.deepEqual(JSON.parse(await readFile(sessionPath, 'utf8')), FIXED_STORAGE_STATE);
    assert.deepEqual(await readdir(sessionDir), ['storage-state.json']);

    if (process.platform !== 'win32') {
      assert.equal((await stat(sessionPath)).mode & 0o777, 0o600);
    }

    // A second save replaces the file without ever leaving a half-written one.
    await saveStorageState(sessionPath, { cookies: [], origins: [] });
    assert.deepEqual(JSON.parse(await readFile(sessionPath, 'utf8')), { cookies: [], origins: [] });
    assert.deepEqual(await readdir(sessionDir), ['storage-state.json']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ----------------------------------------------------------- 8. the routes

function routeDeps(root: string): ActionDeps {
  const unused = async (): Promise<never> => {
    throw new Error('the login routes never run a shipment');
  };
  const executor: UiExecutor = { runDryRun: unused, runCreate: unused };
  return { executor, recordDir: path.join(root, 'run-records') };
}

test('the five renewals routes are protected exactly like /api/queue', async () => {
  const { root, sessionPath } = await box('routes-auth');
  const page = dialog({ sessionPath });
  const deps = routeDeps(root);
  const routes = createRoutes(deps, { login: page.session });
  const anonymous = testContext({ cookieHeader: undefined });

  try {
    const paths = [
      SESSION_LOGIN_START_PATH,
      SESSION_LOGIN_STATE_PATH,
      SESSION_LOGIN_SCREEN_PATH,
      SESSION_LOGIN_INPUT_PATH,
      SESSION_LOGIN_CANCEL_PATH,
    ];
    for (const routePath of paths) {
      for (const method of ['GET', 'POST'] as const) {
        const answer = await handleRequest(method, routePath, '', deps, anonymous);
        assert.equal(answer.status, 401, `${method} ${routePath} must require a session`);
      }
      const declared = routes.find((route) => route.path === routePath);
      assert.ok(declared, `${routePath} must be in the route table`);
      assert.equal(declared.public, false);
    }

    // Every one of them exists in the table under its own method.
    assert.deepEqual(
      routes
        .filter((route) => route.path.startsWith('/api/session-login/'))
        .map((route) => `${route.method} ${route.path}`)
        .sort(),
      [
        `GET ${SESSION_LOGIN_SCREEN_PATH}`,
        `GET ${SESSION_LOGIN_STATE_PATH}`,
        `POST ${SESSION_LOGIN_CANCEL_PATH}`,
        `POST ${SESSION_LOGIN_INPUT_PATH}`,
        `POST ${SESSION_LOGIN_START_PATH}`,
      ],
    );
  } finally {
    await page.session.cancel();
    await rm(root, { recursive: true, force: true });
  }
});

test('the screen route answers image/png bytes, and the input route only the state', async () => {
  const { root, sessionPath } = await box('routes');
  const secret = 'otro-codigo-que-no-se-repite-778899';
  const page = dialog({ sessionPath });
  const deps = routeDeps(root);
  createRoutes(deps, { login: page.session });

  try {
    const started = await handleRequest('POST', SESSION_LOGIN_START_PATH, '', deps, testContext(), { login: page.session });
    assert.equal(started.status, 200);
    await waitFor('esperando-login', () => page.session.state().state === 'esperando-login');

    const screen = await handleRequest('GET', SESSION_LOGIN_SCREEN_PATH, '', deps, testContext(), { login: page.session });
    assert.equal(screen.status, 200);
    assert.equal(screen.contentType, 'image/png');
    assert.deepEqual(screen.bytes, PNG_BYTES);

    const typed = await handleRequest(
      'POST',
      SESSION_LOGIN_INPUT_PATH,
      JSON.stringify({ text: secret }),
      deps,
      testContext(),
      { login: page.session },
    );
    assert.equal(typed.status, 200);
    assert.doesNotMatch(typed.body, new RegExp(secret), 'the route never repeats what was typed');
    assert.deepEqual(Object.keys(JSON.parse(typed.body) as Record<string, unknown>).sort(), [
      'active',
      'check',
      'elapsedMs',
      'reason',
      'state',
    ]);

    const garbled = await handleRequest(
      'POST',
      SESSION_LOGIN_INPUT_PATH,
      `{"text":"${secret}"`,
      deps,
      testContext(),
      { login: page.session },
    );
    assert.equal(garbled.status, 400);
    assert.equal(JSON.parse(garbled.body).reason, LOGIN_INPUT_INVALID_MESSAGE);
    assert.doesNotMatch(garbled.body, new RegExp(secret), 'a malformed body is not quoted back either');

    const cancelled = await handleRequest('POST', SESSION_LOGIN_CANCEL_PATH, '', deps, testContext(), {
      login: page.session,
    });
    assert.equal(cancelled.status, 200);
    assert.equal(JSON.parse(cancelled.body).state, 'cancelado');
  } finally {
    await page.session.cancel();
    await rm(root, { recursive: true, force: true });
  }
});

test('a second start while a check holds the lock is a 409 with the lock sentence', async () => {
  const { root, sessionPath } = await box('routes-busy');
  assert.equal(browserLock.free, true);
  const page = dialog({ sessionPath, lock: browserLock });
  const deps = routeDeps(root);
  createRoutes(deps, { login: page.session });

  try {
    const lease = browserLock.tryAcquire('run');
    assert.equal(lease.ok, true);
    const answer = await handleRequest('POST', SESSION_LOGIN_START_PATH, '', deps, testContext(), { login: page.session });
    assert.equal(answer.status, 409);
    const body = JSON.parse(answer.body) as { status: string; heldBy: string; reason: string };
    assert.equal(body.status, 'busy');
    assert.equal(body.heldBy, 'run');
    assert.equal(body.reason, LOCK_BUSY_MESSAGE);
    if (lease.ok) lease.release();
  } finally {
    await page.session.cancel();
    await rm(root, { recursive: true, force: true });
  }
});

// --------------------------------------- 9. the previous session comes back
// A failed or cancelled renewal must leave the file it found: the previous
// session is put aside by rename before the new one is written, and renamed back
// whenever the renewal does not end in «listo» (S12).

test('a non-usable check puts the previous session file back, byte-identical', async () => {
  const { root, sessionDir, sessionPath } = await box('restore-unusable');
  await mkdir(sessionDir, { recursive: true });
  await writeFile(sessionPath, PREVIOUS_SESSION, { encoding: 'utf8' });
  const page = dialog({ sessionPath, probe: () => 'ready', check: async () => 'unusable' });

  try {
    await page.session.start();
    await waitFor('falló', () => page.session.state().state === 'falló');

    assert.equal(page.session.state().check, 'unusable');
    assert.equal(await readFile(sessionPath, 'utf8'), PREVIOUS_SESSION, 'the unverified file was rolled back');
    assert.deepEqual(await readdir(sessionDir), ['storage-state.json'], 'and its backup went with it');
    assert.equal(page.lock.free, true);
  } finally {
    await page.session.cancel();
    await rm(root, { recursive: true, force: true });
  }
});

test('a check that throws puts the previous session file back too', async () => {
  const { root, sessionDir, sessionPath } = await box('restore-throw');
  await mkdir(sessionDir, { recursive: true });
  await writeFile(sessionPath, PREVIOUS_SESSION, { encoding: 'utf8' });
  const page = dialog({
    sessionPath,
    probe: () => 'ready',
    check: async () => {
      throw new Error('el chequeo se cayó');
    },
  });

  try {
    await page.session.start();
    await waitFor('falló', () => page.session.state().state === 'falló');

    assert.match(page.session.state().reason, /el chequeo falló/);
    assert.match(page.session.state().reason, /el chequeo se cayó/);
    assert.equal(await readFile(sessionPath, 'utf8'), PREVIOUS_SESSION, 'a thrown check is not a saved session');
    assert.deepEqual(await readdir(sessionDir), ['storage-state.json']);
    assert.equal(page.lock.free, true);
  } finally {
    await page.session.cancel();
    await rm(root, { recursive: true, force: true });
  }
});

test('a cancel during the save rolls the file back and ends «cancelado», never «listo»', async () => {
  const { root, sessionDir, sessionPath } = await box('cancel-guardando');
  await mkdir(sessionDir, { recursive: true });
  await writeFile(sessionPath, PREVIOUS_SESSION, { encoding: 'utf8' });
  const gate = deferred<SessionCheckResult>();
  const page = dialog({ sessionPath, probe: () => 'ready', check: async () => await gate.promise });

  try {
    await page.session.start();
    await waitFor('guardando', () => page.session.state().state === 'guardando');
    await waitUntil('the previous session to be put aside', async () => (await backupFiles(sessionDir)).length === 1);

    // The rename cannot be interrupted mid-write, so the cancel is recorded and
    // answered with the state in force — and honoured when the check answers.
    const cancelled = await page.session.cancel();
    assert.equal(cancelled.state, 'guardando');
    assert.equal(cancelled.active, true);

    gate.resolve('usable');
    await waitFor('cancelado', () => page.session.state().state === 'cancelado');
    assert.notEqual(page.session.state().state, 'listo');
    assert.equal(page.session.state().check, 'usable', 'the check ran; the operator cancelled anyway');
    assert.equal(await readFile(sessionPath, 'utf8'), PREVIOUS_SESSION, 'the previous session came back');
    assert.deepEqual(await readdir(sessionDir), ['storage-state.json']);
    assert.equal(page.lock.free, true);
  } finally {
    gate.resolve('usable');
    await page.session.cancel();
    await rm(root, { recursive: true, force: true });
  }
});

test('a successful renewal keeps the old file only until the check passes, then deletes the backup', async () => {
  const { root, sessionDir, sessionPath } = await box('backup-success');
  await mkdir(sessionDir, { recursive: true });
  await writeFile(sessionPath, PREVIOUS_SESSION, { encoding: 'utf8' });
  const gate = deferred<SessionCheckResult>();
  const page = dialog({ sessionPath, probe: () => 'ready', check: async () => await gate.promise });

  try {
    await page.session.start();
    await waitFor('guardando', () => page.session.state().state === 'guardando');

    // While the check runs, the previous session is still on disk as a backup and
    // the new one has already landed on the live path.
    await waitUntil('the backup', async () => (await backupFiles(sessionDir)).length === 1);
    await waitUntil('the saved session', async () => existsSync(sessionPath));
    assert.deepEqual(JSON.parse(await readFile(sessionPath, 'utf8')), FIXED_STORAGE_STATE);

    gate.resolve('usable');
    await waitFor('listo', () => page.session.state().state === 'listo');
    assert.deepEqual(await backupFiles(sessionDir), [], 'a verified session needs no backup');
    assert.deepEqual(JSON.parse(await readFile(sessionPath, 'utf8')), FIXED_STORAGE_STATE);
  } finally {
    gate.resolve('usable');
    await page.session.cancel();
    await rm(root, { recursive: true, force: true });
  }
});

test('no path leaves a backup on disk', async () => {
  // The backup has to outlive the write and die with the verdict, so each writing
  // scenario holds the dialog at its check until the test has seen the backup.
  interface Helpers {
    backupSeen: () => Promise<void>;
    checkStarted: () => Promise<void>;
  }

  const scenarios: Array<{
    name: string;
    /** `true` when this path writes a session and therefore puts the old one aside. */
    writes: boolean;
    run: (session: LoginSession, gate: Deferred<SessionCheckResult>, helpers: Helpers) => Promise<void>;
  }> = [
    {
      name: 'a verified session',
      writes: true,
      run: async (session, gate, helpers) => {
        await session.start();
        await waitFor('guardando', () => session.state().state === 'guardando');
        await helpers.backupSeen();
        gate.resolve('usable');
        await waitFor('listo', () => session.state().state === 'listo');
      },
    },
    {
      name: 'a check that does not pass',
      writes: true,
      run: async (session, gate, helpers) => {
        await session.start();
        await waitFor('guardando', () => session.state().state === 'guardando');
        await helpers.backupSeen();
        gate.resolve('unusable');
        await waitFor('falló', () => session.state().state === 'falló');
      },
    },
    {
      name: 'a check that throws',
      writes: true,
      run: async (session, gate, helpers) => {
        await session.start();
        await waitFor('guardando', () => session.state().state === 'guardando');
        await helpers.backupSeen();
        // Reject only once the check is in flight: a promise rejected before
        // anything awaits it is an unhandled rejection to Node, not a test setup.
        await helpers.checkStarted();
        gate.reject(new Error('el chequeo se cayó'));
        await waitFor('falló', () => session.state().state === 'falló');
      },
    },
    {
      name: 'a cancel during the save',
      writes: true,
      run: async (session, gate, helpers) => {
        await session.start();
        await waitFor('guardando', () => session.state().state === 'guardando');
        await helpers.backupSeen();
        await session.cancel();
        gate.resolve('usable');
        await waitFor('cancelado', () => session.state().state === 'cancelado');
      },
    },
    {
      name: 'a cancel before anything was saved',
      writes: false,
      run: async (session) => {
        await session.start();
        await session.cancel();
        await waitFor('cancelado', () => session.state().state === 'cancelado');
      },
    },
    {
      name: 'a timeout',
      writes: false,
      run: async (session) => {
        await session.start();
        await waitFor('vencido', () => session.state().state === 'vencido');
      },
    },
  ];

  for (const scenario of scenarios) {
    const { root, sessionDir, sessionPath } = await box('no-backup');
    await mkdir(sessionDir, { recursive: true });
    await writeFile(sessionPath, PREVIOUS_SESSION, { encoding: 'utf8' });
    const gate = deferred<SessionCheckResult>();
    const page = dialog({
      sessionPath,
      timeoutMs: 25,
      probe: () => (scenario.writes ? 'ready' : 'login-form'),
      check: async () => await gate.promise,
    });

    const helpers: Helpers = {
      backupSeen: async () => {
        await waitUntil(`«${scenario.name}» to put the old file aside`, async () => {
          return (await backupFiles(sessionDir)).length === 1;
        });
      },
      checkStarted: async () => {
        await waitFor(`«${scenario.name}» to reach the check`, () => page.checks() === 1);
      },
    };

    try {
      await scenario.run(page.session, gate, helpers);

      assert.deepEqual(await backupFiles(sessionDir), [], `«${scenario.name}» left a backup on disk`);
      if (!scenario.writes) {
        assert.equal(await readFile(sessionPath, 'utf8'), PREVIOUS_SESSION, `«${scenario.name}» touched the file`);
      }
      assert.equal(page.lock.free, true, `«${scenario.name}» must leave the lock free`);
    } finally {
      gate.resolve('usable');
      await page.session.cancel();
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('two inputs that both see the admin shell start one save, and the rollback still restores', async () => {
  const { root, sessionDir, sessionPath } = await box('single-complete');
  await mkdir(sessionDir, { recursive: true });
  await writeFile(sessionPath, PREVIOUS_SESSION, { encoding: 'utf8' });
  let probeState: LoginProbeState = 'login-form';
  const page = dialog({ sessionPath, probe: () => probeState, check: async () => 'unusable' });
  try {
    await startAndWait(page.session);
    probeState = 'ready';
    await Promise.all([page.session.input({ kind: 'key', key: 'Enter' }), page.session.input({ kind: 'key', key: 'Enter' })]);
    await waitFor('falló', () => page.session.state().state === 'falló');
    assert.equal(page.fake.storageStates(), 1, 'one completion, so one save');
    assert.equal(await readFile(sessionPath, 'utf8'), PREVIOUS_SESSION, 'the single backup still restored');
  } finally {
    await page.session.cancel();
    await rm(root, { recursive: true, force: true });
  }
});

test('a probe that cannot decide is retried until the page is ready, and no timer is left armed', async () => {
  const { root, sessionPath } = await box('retry');
  let probes = 0;
  const probe = () => {
    probes += 1;
    if (probes === 2) throw new Error('una navegación en curso');
    return probes === 1 ? 'login-form' : 'ready';
  };
  const page = dialog({ sessionPath, probe, check: async () => 'usable' });
  try {
    await startAndWait(page.session);
    await page.session.input({ kind: 'key', key: 'Enter' });
    assert.equal(page.session.state().state, 'esperando-login', 'the failed probe is not a verdict');
    await waitFor('listo', () => page.session.state().state === 'listo');
    const settled = probes;
    await sleep(1_200);
    assert.equal(probes, settled, 'no probe timer survives «listo»');
  } finally {
    await page.session.cancel();
    await rm(root, { recursive: true, force: true });
  }
});

test('a navigation that never reached the host fails at once and frees the lock', async () => {
  const { root, sessionPath } = await box('unreachable');
  const target = 'https://tienda.example.invalid/admin/apps/envionube/ar';
  const timeout = Object.assign(new Error('Timeout 60000ms exceeded'), { name: 'TimeoutError' });
  const unreachable = { url: () => 'about:blank', goto: async () => { throw new Error('net::ERR_NAME_NOT_RESOLVED'); } };
  const slow = { url: () => 'https://tienda.example.invalid/auth/login', goto: async () => { throw timeout; } };
  const page = dialog({
    sessionPath,
    openLogin: async () => {
      // The production opener's own step: the rule under test is the one that ships.
      await openLoginEntry(unreachable, target);
      return { browser: fakeBrowser().browser, sessionPath };
    },
  });
  try {
    // A slow page that did answer is benign: the store redirects to its login.
    await openLoginEntry(slow, target);
    await page.session.start();
    await waitFor('falló', () => page.session.state().state === 'falló');
    assert.match(page.session.state().reason, /host de la tienda.*ERR_NAME_NOT_RESOLVED/);
    assert.equal(page.lock.free, true, 'no Chromium is held for ten minutes');
  } finally {
    await page.session.cancel();
    await rm(root, { recursive: true, force: true });
  }
});

test('a missing session file is not used as a seed, and the first renewal completes', async () => {
  const { root, sessionPath } = await box('first-renewal');
  const seeds: Array<{ storageState?: string }> = [];
  const page = dialog({
    sessionPath,
    openLogin: async () => {
      seeds.push(contextSeedFor(sessionPath));
      return { browser: fakeBrowser().browser, sessionPath };
    },
    probe: () => 'ready',
    check: async () => 'usable',
  });
  try {
    await page.session.start();
    await waitFor('listo', () => page.session.state().state === 'listo');
    assert.deepEqual(seeds, [{}], 'no storageState without a file: newContext would reject with ENOENT');
    assert.deepEqual(JSON.parse(await readFile(sessionPath, 'utf8')), FIXED_STORAGE_STATE);
  } finally {
    await page.session.cancel();
    await rm(root, { recursive: true, force: true });
  }
});
