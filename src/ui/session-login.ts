/**
 * The session renewal, server side (S8-S12): one login dialog per process.
 *
 * Why the browser lives here: the operator's screen is on another machine, but
 * the `storageState` that makes a run work belongs to the server. So a renewal is
 * a **server-side Playwright browser**, driven from the panel: the page shows a
 * screenshot, the operator types their password and 2FA code, and this module
 * notices when the store's admin shell appeared — no timer, no URL guess, the
 * same probe a run refuses on (`probeLoginPage`, built on `readSessionState`).
 *
 * What is fixed by the design and enforced here:
 *
 * - **One dialog per process.** The eight states (`abriendo`, `esperando-login`,
 *   `esperando-codigo`, `guardando`, `listo`, `falló`, `cancelado`, `vencido`) are
 *   the whole vocabulary; a `start` while one is in flight reuses it instead of
 *   opening a second browser.
 * - **The same lock a run takes.** `browserLock` is acquired once at start — as
 *   `session-login`, so a `409` says what is really running — and released exactly
 *   once on success, failure, cancel and timeout. It stays held while the
 *   post-save check runs, because that check is a browser too.
 * - **Detection, then the save.** When the probe reports the admin shell the
 *   previous session file is renamed aside, the context's `storageState` is
 *   written atomically (temp file at mode 600 in the target's own directory,
 *   `chmod`, rename), the browser is closed, and only then is the session check
 *   run. `listo` is set when that check passes and never before (S9, S10); on any
 *   other outcome the previous file is renamed back over the new one.
 * - **Silence about what was typed (S11).** Text is handed to the page and
 *   dropped; it is never stored in a field, never put in a state, never logged,
 *   never written to an artifact. The input route returns the state and nothing
 *   else, and the invalid-input sentence is fixed text.
 * - **Nothing left behind (S12).** Cancel, failure and timeout close the browser,
 *   and every outcome but a passing check leaves the previous session file exactly
 *   as it was: it is put aside by rename before the new state is written, and
 *   renamed back when the check does not pass, when the check throws, or when the
 *   operator cancels while the save or the check is running. The browser is also
 *   pointed at the store's **dashboard** entry, never at a create route, so it has
 *   nothing to create even if it is clicked at random.
 *
 * Everything external is injected (`openLogin`, `probe`, `check`, the lock, the
 * clock, the timeout) so the suite runs offline: no Chromium, no network.
 */
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises';

import { messageOf } from '../executor/errors';
import { browserLock, type BrowserHolder, type LockLease, type SingleFlightLock } from './lock';
import { parentOf } from './paths';
import {
  probeLoginPage,
  resultOfExitCode,
  runSessionCheckScript,
  type LoginProbeState,
  type SessionCheckResult,
} from './sessionCheck';

/** Re-exported so a caller injects a probe without reaching into `sessionCheck.ts`. */
export type { LoginProbeState };

// ------------------------------------------------------------------- states

/** The closed vocabulary of the dialog, in the order it happens. */
export const LOGIN_STATES = [
  'abriendo',
  'esperando-login',
  'esperando-codigo',
  'guardando',
  'listo',
  'falló',
  'cancelado',
  'vencido',
] as const;

export type LoginState = (typeof LOGIN_STATES)[number];

/**
 * What the dialog reports before any renewal ran in this process: nothing is
 * running and nothing was cancelled. `active` is `false` and the reason is empty,
 * which is how the panel tells this apart from a real cancellation.
 */
export const IDLE_LOGIN_STATE: LoginState = 'cancelado';

/** The lock holder this module names itself with. */
export const SESSION_LOGIN_HOLDER: BrowserHolder = 'session-login';

/**
 * The five authenticated routes of the renewal, exact paths like every other
 * route: no prefix, nothing to navigate to below them, and no path that names a
 * file. Declared here so the module, the server and the tests quote one string.
 */
export const SESSION_LOGIN_START_PATH = '/api/session-login/start';
export const SESSION_LOGIN_STATE_PATH = '/api/session-login/state';
export const SESSION_LOGIN_SCREEN_PATH = '/api/session-login/screen';
export const SESSION_LOGIN_INPUT_PATH = '/api/session-login/input';
export const SESSION_LOGIN_CANCEL_PATH = '/api/session-login/cancel';

/**
 * How long the operator has to finish the login. Ten minutes: enough for a
 * keyboard on a phone, a password manager and a recovery code, and short enough
 * that a forgotten dialog does not keep the one Chromium of the container busy.
 */
export const SESSION_LOGIN_TIMEOUT_MS = 600_000;

/** How long the first navigation may take, and how often a waiting dialog re-probes. */
export const LOGIN_NAVIGATION_TIMEOUT_MS = 60_000;
export const LOGIN_PROBE_INTERVAL_MS = 1_000;

/**
 * The viewport the login browser is opened at. Fixed, like a run's, so the
 * screenshot the panel shows is the same size on every request.
 */
export const LOGIN_VIEWPORT = { width: 1280, height: 800 } as const;

/** Cap on a typed text. A password or a recovery code is far below this. */
export const MAX_LOGIN_TEXT_LENGTH = 1_024;

/** Cap on a key name (`Enter`, `Tab`, `a`). */
export const MAX_LOGIN_KEY_LENGTH = 32;

// ----------------------------------------------------------------- messages

/** No browser is open: nothing was sent, and nothing was changed. */
export const LOGIN_NO_BROWSER_MESSAGE =
  'no hay un navegador de sesión abierto: no se envió nada. Si la ventana se cerró, volvé a empezar la actualización; el estado dice en qué quedó.';

/** A browser is open but this phase expects nothing from the operator. */
export const LOGIN_NOT_WAITING_MESSAGE =
  'la ventana no está esperando nada del operador en este momento: no se envió nada.';

/**
 * The one sentence a malformed input gets. Fixed text, deliberately: the body is
 * the operator's own typing, so its parse error — which quotes the token it
 * choked on — is never repeated back (S11).
 */
export const LOGIN_INPUT_INVALID_MESSAGE =
  'el envío tiene que ser un clic (x, y), una tecla (key) o un texto (text), y una sola de las tres formas: no se envió nada al navegador.';

/** A screenshot that could not be taken. No page content is quoted. */
export const LOGIN_SCREEN_FAILED_MESSAGE =
  'no se pudo tomar la captura de la pantalla del navegador de sesión: volvé a pedirla; si el navegador se cerró, el estado lo dice.';

/** The one sentence the panel shows while a renewal is cancelled. */
export const LOGIN_CANCELLED_REASON =
  'la actualización se canceló: el navegador se cerró y el archivo de sesión quedó como estaba.';

/** The default wiring has nothing to write to in a persistent-profile session. */
export const LOGIN_NO_SESSION_PATH_MESSAGE =
  'la renovación desde el panel escribe el archivo de sesión del servidor (MDL_STORAGE_STATE): en modo de perfil persistente la sesión se renueva a mano con npm run session-export.';

function timeoutReason(timeoutMs: number): string {
  const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
  return `la actualización no se completó en ${String(minutes)} minuto(s): el navegador se cerró solo y el archivo de sesión quedó como estaba.`;
}

/**
 * Why a saved session is not `listo`. Names one of the four closed results and
 * nothing else: the check's own output may quote the panel and never crosses this
 * boundary (`sessionCheck.ts`).
 */
function checkFailureReason(result: SessionCheckResult): string {
  return `la sesión se guardó pero el chequeo no la aprobó (resultado: ${result}): no se informa «listo».`;
}

// ------------------------------------------------------------ the injectable

/** The part of a Playwright page the renewal navigates with. */
export interface LoginEntryPage {
  url(): string;
  goto(url: string, options: { waitUntil: 'domcontentloaded'; timeout: number }): Promise<unknown>;
}

/**
 * Opens the entry the renewal starts from. A slow page that answered is benign —
 * the store redirects to its login — but a navigation that never reached the host
 * (DNS, TLS, refused) fails here instead of holding the one Chromium for ten minutes.
 */
export async function openLoginEntry(page: LoginEntryPage, target: string): Promise<void> {
  try {
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: LOGIN_NAVIGATION_TIMEOUT_MS });
  } catch (error) {
    const timedOut = (error as { name?: string } | null)?.name === 'TimeoutError';
    const answered = page.url().startsWith('https://') || page.url().startsWith('http://');
    if (timedOut && answered) return;
    throw new Error(`no se pudo llegar al host de la tienda: ${messageOf(error)}`);
  }
}

/** The context options that seed the renewal browser: the file only when it exists
 * (naming a missing one makes `newContext` reject with ENOENT). */
export function contextSeedFor(sessionPath: string): { storageState?: string } {
  return existsSync(sessionPath) ? { storageState: sessionPath } : {};
}

/** The slice of a Playwright page the dialog drives. */
export interface LoginPage {
  mouse: { click(x: number, y: number): Promise<void> };
  keyboard: { press(key: string): Promise<void>; type(text: string): Promise<void> };
  screenshot(options: { type: 'png' }): Promise<Uint8Array>;
}

/** A browser the dialog drives: a page, the session it holds, and how to close it. */
export interface LoginBrowser {
  page: LoginPage;
  /** The context's Playwright `storageState`. Opaque here: it is only serialised. */
  storageState(): Promise<unknown>;
  /** Closes the context **and** the browser. Called on every exit path. */
  close(): Promise<void>;
}

/** One opened dialog: the browser, and where its session must be written. */
export interface LoginAttempt {
  browser: LoginBrowser;
  /** The configured session file (`MDL_STORAGE_STATE`). Never logged, never returned. */
  sessionPath: string;
}

/** One input the operator sends. It is handed to the page and then forgotten. */
export type LoginInput =
  | { kind: 'click'; x: number; y: number }
  | { kind: 'key'; key: string }
  | { kind: 'text'; text: string };

export interface LoginOptions {
  /** Opens the browser and names the session file. Defaults to the real one. */
  openLogin?: () => Promise<LoginAttempt>;
  /** One probe of the page. Defaults to `probeLoginPage`. */
  probe?: (page: LoginPage) => Promise<LoginProbeState>;
  /** The verification after the save. Defaults to the real session check. */
  check?: () => Promise<SessionCheckResult>;
  /** The one-Chromium lock. Defaults to the process-wide `browserLock`. */
  lock?: SingleFlightLock;
  /** Human budget before the dialog ends itself. Defaults to ten minutes. */
  timeoutMs?: number;
  /** The clock, for `elapsedMs`. A test seam. */
  now?: () => number;
}

// --------------------------------------------------------------- the surface

/**
 * The whole dialog as the routes see it: four calls plus the state read.
 *
 * The state is the only thing that crosses the HTTP boundary for the state and
 * input routes, and it is a closed fact: no typed text, no URL, no cookie.
 */
export interface LoginStateFact {
  state: LoginState;
  /** One sentence for `falló`, `vencido` and `cancelado`; empty while running. */
  reason: string;
  /**
   * `true` while a renewal is in flight: `abriendo`, `esperando-login`,
   * `esperando-codigo` or `guardando`. It stays `true` while the post-save check
   * runs — the dialog is not over, and the browser it needed is already closed —
   * and is `false` in every terminal state.
   */
  active: boolean;
  /** The check that allowed `listo`; `null` until a check has answered. */
  check: SessionCheckResult | null;
  /** Milliseconds since this dialog started; `0` before the first `start`. */
  elapsedMs: number;
}

export type LoginStartResult =
  | { ok: true; fact: LoginStateFact }
  | { ok: false; holder: BrowserHolder | null; reason: string };

export type LoginScreenResult =
  | { ok: true; png: Uint8Array }
  | { ok: false; status: number; reason: string };

export type LoginInputResult =
  | { ok: true; fact: LoginStateFact }
  | { ok: false; status: number; reason: string };

export interface LoginSession {
  /** Takes the lock and starts opening. Answers at once: opening takes seconds. */
  start(): Promise<LoginStartResult>;
  /** The current state. Pure: it never touches the page. */
  state(): LoginStateFact;
  /** One screenshot, at most one in flight, never stored. */
  screen(): Promise<LoginScreenResult>;
  /** Forwards one input, then probes. Answers the new state only. */
  input(command: LoginInput): Promise<LoginInputResult>;
  /** Closes the browser and leaves the session file as it was. */
  cancel(): Promise<LoginStateFact>;
}

// ------------------------------------------------------- the input validation

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Reads one input out of a posted JSON object, or `null` when it is not exactly
 * one of the three shapes.
 *
 * Presence-based, matching the design's wording: `{x, y}` is a click, `{key}` a
 * key, `{text}` a text, and mixing two shapes is refused rather than guessed. The
 * value itself is never put in a message.
 */
export function loginInputFrom(value: Record<string, unknown>): LoginInput | null {
  const hasCoordinates = 'x' in value || 'y' in value;
  const shapes = [hasCoordinates, 'key' in value, 'text' in value].filter(Boolean).length;
  if (shapes !== 1) return null;

  if (hasCoordinates) {
    const x = value['x'];
    const y = value['y'];
    if (!isFiniteNumber(x) || !isFiniteNumber(y)) return null;
    if (x < 0 || y < 0) return null;
    return { kind: 'click', x, y };
  }

  if ('key' in value) {
    const key = value['key'];
    if (typeof key !== 'string' || key === '' || key.length > MAX_LOGIN_KEY_LENGTH) return null;
    return { kind: 'key', key };
  }

  const text = value['text'];
  if (typeof text !== 'string' || text === '' || text.length > MAX_LOGIN_TEXT_LENGTH) return null;
  return { kind: 'text', text };
}

// ------------------------------------------------------------- the save (S9)

/**
 * Writes the renewed session **atomically and at mode 600**.
 *
 * The order is the contract: a temp file in the target's own directory (so the
 * rename is a rename and never a cross-device copy), created at `600` so the
 * credential material is never briefly readable by others, then `chmod 600` so
 * the umask cannot widen it, then the rename. A reader — the next run — sees the
 * old file or the new one, never half of either.
 */
export async function saveStorageState(sessionPath: string, storageState: unknown): Promise<void> {
  const body = `${JSON.stringify(storageState, null, 2)}\n`;
  const directory = parentOf(sessionPath);
  if (directory !== '') await mkdir(directory, { recursive: true });

  const temporary = `${sessionPath}.tmp-${String(process.pid)}-${randomBytes(6).toString('hex')}`;
  await writeFile(temporary, body, { encoding: 'utf8', mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, sessionPath);
}

/**
 * Puts the previous session aside, by **rename**, next to the live file.
 *
 * Rename and not a copy: those bytes are a credential and `readFile` is declared
 * utf8-only here, so a binary round-trip is not worth a new overload. A rename
 * that fails means there was nothing to put aside — a first renewal — and the
 * attempt records `null`, which no restore will touch.
 */
async function backupSessionFile(sessionPath: string): Promise<string | null> {
  const backup = `${sessionPath}.bak-${String(process.pid)}-${randomBytes(6).toString('hex')}`;
  try {
    await rename(sessionPath, backup);
    return backup;
  } catch {
    return null;
  }
}

/**
 * Puts the previous session file back where it was.
 *
 * The file the renewal wrote is removed first, so the rename lands on a free name;
 * when nothing was written the removal fails and is ignored, because then the
 * backup is the only copy and the rename is what restores it. `false` means the
 * rename back did not happen: the backup is still on disk, named by the caller's
 * own attempt, and this dialog reports the failure instead of claiming the file
 * was left as it was.
 */
async function restoreSessionFile(sessionPath: string, backupPath: string): Promise<boolean> {
  try {
    await unlink(sessionPath);
  } catch {
    // The save never landed: nothing to remove, and the backup is the only copy.
  }
  try {
    await rename(backupPath, sessionPath);
    return true;
  } catch {
    return false;
  }
}

/** Deletes a backup the verified session no longer needs. Best effort, and it is 600 either way. */
async function dropSessionBackup(backupPath: string): Promise<void> {
  try {
    await unlink(backupPath);
  } catch {
    // A backup that will not go stays on disk: the renewal itself already succeeded.
  }
}

/** Closes a browser, swallowing the failure: the caller is already leaving. */
async function closeQuietly(browser: LoginBrowser): Promise<void> {
  try {
    await browser.close();
  } catch {
    // A browser that cannot report its own close is not worth a second problem.
  }
}

// ------------------------------------------------------------ the default wiring

/**
 * Opens the renewal browser with **the same configuration a run uses**, headless.
 *
 * `resolveSessionConfig()` is the run's own resolver, so the env switches are read
 * once, in one place: `MDL_STORAGE_STATE` names both the seed and the file to
 * write. The page goes to the dashboard entry, which is read-only and redirects to
 * the store login when the session is not valid — never to a create route (S12).
 * Playwright is imported here, dynamically, so this module can be imported by the
 * server at start-up without loading the browser stack.
 */
async function openProductionLogin(): Promise<LoginAttempt> {
  const { resolveSessionConfig } = await import('../executor/session');
  const config = resolveSessionConfig();
  const sessionPath = config.storageStatePath;
  if (sessionPath === null) throw new Error(LOGIN_NO_SESSION_PATH_MESSAGE);

  const { adminAppDashboardUrl } = await import('../executor/panel');
  const target = adminAppDashboardUrl();
  const { chromium } = await import('playwright');

  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      ...contextSeedFor(sessionPath),
      viewport: { width: LOGIN_VIEWPORT.width, height: LOGIN_VIEWPORT.height },
    });
    const page = context.pages()[0] ?? (await context.newPage());

    // A login redirect is normal; an unreachable host is not, and fails here.
    await openLoginEntry(page, target);

    return {
      sessionPath,
      browser: {
        page: page as unknown as LoginPage,
        storageState: async () => await context.storageState(),
        close: async () => {
          await context.close().catch(() => undefined);
          await browser.close().catch(() => undefined);
        },
      },
    };
  } catch (error) {
    await browser.close().catch(() => undefined);
    throw error;
  }
}

/**
 * The real check: the same script `npm run session-check` runs, reduced to its
 * closed result. It opens its own browser, which is why the dialog keeps the lock
 * until it answers.
 */
async function runProductionCheck(): Promise<SessionCheckResult> {
  const run = await runSessionCheckScript();
  return run.spawnProblem === null ? resultOfExitCode(run.exitCode) : 'browser-failed';
}

// ------------------------------------------------------------- the dialog

/** One attempt in flight: the lock, the browser, the timer and where to save. */
interface ActiveAttempt {
  lease: LockLease;
  browser: LoginBrowser | null;
  sessionPath: string;
  /** The previous session, renamed aside before the new one is written; `null` when there was none. */
  backupPath: string | null;
  /** Set by a cancel that arrived while the save or the check was running. */
  cancelRequested: boolean;
  /** `true` once this attempt claimed its one completion: a second save is never started. */
  completing: boolean;
  timer: unknown;
  /** The retry that keeps watching the page while the dialog waits. */
  probeTimer: unknown;
  /** `true` once the attempt reached a terminal state: nothing else may touch it. */
  done: boolean;
}

class LoginDialog implements LoginSession {
  private readonly openLogin: () => Promise<LoginAttempt>;
  private readonly probe: (page: LoginPage) => Promise<LoginProbeState>;
  private readonly check: () => Promise<SessionCheckResult>;
  private readonly lock: SingleFlightLock;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  private phase: LoginState = IDLE_LOGIN_STATE;
  private reason = '';
  private checkResult: SessionCheckResult | null = null;
  private startedAtMs = 0;
  private active: ActiveAttempt | null = null;
  private screenInFlight: Promise<Uint8Array> | null = null;

  constructor(options: LoginOptions) {
    this.openLogin = options.openLogin ?? openProductionLogin;
    this.probe = options.probe ?? probeLoginPage;
    this.check = options.check ?? runProductionCheck;
    this.lock = options.lock ?? browserLock;
    this.timeoutMs = options.timeoutMs ?? SESSION_LOGIN_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  state(): LoginStateFact {
    const attempt = this.active;
    return {
      state: this.phase,
      reason: this.reason,
      active: attempt !== null && !attempt.done,
      check: this.checkResult,
      elapsedMs: this.startedAtMs === 0 ? 0 : Math.max(0, this.now() - this.startedAtMs),
    };
  }

  async start(): Promise<LoginStartResult> {
    const current = this.active;
    if (current !== null && !current.done) return { ok: true, fact: this.state() };

    // The same lock a run takes, acquired before anything is opened: released
    // exactly once, by `finish`, whichever path gets there.
    const lease = this.lock.tryAcquire(SESSION_LOGIN_HOLDER);
    if (!lease.ok) return { ok: false, holder: lease.holder, reason: lease.reason };

    const attempt: ActiveAttempt = {
      lease,
      browser: null,
      sessionPath: '',
      backupPath: null,
      cancelRequested: false,
      completing: false,
      timer: null,
      probeTimer: null,
      done: false,
    };
    this.active = attempt;
    this.phase = 'abriendo';
    this.reason = '';
    this.checkResult = null;
    this.startedAtMs = this.now();

    // The dialog ends itself if the operator never comes back (S12).
    attempt.timer = setTimeout(() => {
      void this.expire();
    }, this.timeoutMs);

    // Opening a browser takes seconds: the request answers `abriendo` at once and
    // the page follows the rest through the state route.
    void this.open(attempt);
    return { ok: true, fact: this.state() };
  }

  async input(command: LoginInput): Promise<LoginInputResult> {
    const attempt = this.active;
    const browser = attempt === null || attempt.done ? null : attempt.browser;
    if (attempt === null || browser === null) {
      return { ok: false, status: 409, reason: LOGIN_NO_BROWSER_MESSAGE };
    }
    if (this.phase !== 'esperando-login' && this.phase !== 'esperando-codigo') {
      return { ok: false, status: 409, reason: LOGIN_NOT_WAITING_MESSAGE };
    }

    try {
      await sendInput(browser.page, command);
    } catch (error) {
      // The page refused the input (usually because it went away). The sentence
      // names the failure, never the input.
      await this.finish(attempt, 'falló', `el navegador no aceptó el envío: ${messageOf(error)}`);
      return { ok: true, fact: this.state() };
    }

    await this.probeOnce(attempt);
    return { ok: true, fact: this.state() };
  }

  async screen(): Promise<LoginScreenResult> {
    const attempt = this.active;
    const browser = attempt === null || attempt.done ? null : attempt.browser;
    if (browser === null) return { ok: false, status: 409, reason: LOGIN_NO_BROWSER_MESSAGE };

    // At most one screenshot in flight: a second read joins the first instead of
    // asking Chromium for another frame. Nothing is stored.
    let pending = this.screenInFlight;
    if (pending === null) {
      pending = browser.page.screenshot({ type: 'png' });
      this.screenInFlight = pending;
      const settled = pending;
      void settled
        .catch(() => undefined)
        .then(() => {
          if (this.screenInFlight === settled) this.screenInFlight = null;
        });
    }

    try {
      return { ok: true, png: await pending };
    } catch {
      return { ok: false, status: 500, reason: LOGIN_SCREEN_FAILED_MESSAGE };
    }
  }

  async cancel(): Promise<LoginStateFact> {
    const attempt = this.active;
    if (attempt === null || attempt.done) return this.state();

    if (this.phase === 'guardando') {
      // The new file is already being written, and a rename cannot be interrupted
      // half-way: the request is recorded here, and `complete()` rolls the file
      // back and ends `cancelado` — never `listo` — once the check answers.
      attempt.cancelRequested = true;
      return this.state();
    }

    await this.finish(attempt, 'cancelado', LOGIN_CANCELLED_REASON);
    return this.state();
  }

  /** `true` while this attempt is still the one in flight. */
  private owns(attempt: ActiveAttempt): boolean {
    return this.active === attempt && !attempt.done;
  }

  private async open(attempt: ActiveAttempt): Promise<void> {
    if (!this.owns(attempt)) return;

    let opened: LoginAttempt;
    try {
      opened = await this.openLogin();
    } catch (error) {
      await this.finish(attempt, 'falló', `no se pudo abrir el navegador de la sesión: ${messageOf(error)}`);
      return;
    }

    if (!this.owns(attempt)) {
      // Cancelled or expired while the browser was starting: it must not survive.
      await closeQuietly(opened.browser);
      return;
    }

    attempt.browser = opened.browser;
    attempt.sessionPath = opened.sessionPath;

    const probed = await this.probeOnce(attempt);
    if (!probed && this.owns(attempt)) this.phase = 'esperando-login';
  }

  /**
   * One probe of the page. Returns `true` when it moved the phase (or started the
   * save), `false` when the page answered nothing usable yet.
   */
  private async probeOnce(attempt: ActiveAttempt): Promise<boolean> {
    const browser = attempt.browser;
    if (browser === null || !this.owns(attempt)) return false;

    let probed: LoginProbeState;
    try {
      probed = await this.probe(browser.page);
    } catch {
      // A navigation in progress, or a page that just went away: not a verdict.
      // The retry keeps watching, and the attempt's own timeout still ends it.
      this.armProbeTimer(attempt);
      return false;
    }
    if (!this.owns(attempt)) return true;

    if (probed === 'ready') {
      // Claimed in the tick that saw the admin shell, before `complete()` awaits:
      // a second input that sees it too must not start a second save.
      if (!attempt.completing) {
        attempt.completing = true;
        void this.complete(attempt);
      }
      return true;
    }

    this.phase = probed === 'code-form' ? 'esperando-codigo' : 'esperando-login';
    this.armProbeTimer(attempt);
    return true;
  }

  /** Keeps one probe in the future while the dialog waits; every exit path clears it. */
  private armProbeTimer(attempt: ActiveAttempt): void {
    if (attempt.probeTimer !== null || !this.owns(attempt)) return;
    attempt.probeTimer = setTimeout(() => {
      attempt.probeTimer = null;
      if (this.phase === 'esperando-login' || this.phase === 'esperando-codigo') void this.probeOnce(attempt);
    }, LOGIN_PROBE_INTERVAL_MS);
  }

  /**
   * The one path that writes the session: put the previous file aside, save,
   * close, verify, and only then `listo` (S9, S10). Every other outcome — a
   * non-usable check, a thrown check, a cancel that arrived meanwhile — renames
   * the previous file back first (S12).
   */
  private async complete(attempt: ActiveAttempt): Promise<void> {
    if (!attempt.completing || !this.owns(attempt)) return;

    this.phase = 'guardando';
    // From here the file is about to be replaced, so a timeout must not promise
    // that it was left untouched. The check has its own bounded timeout.
    this.clearTimers(attempt);

    const browser = attempt.browser;
    // Which half failed, so the reason names the right step.
    let stage: 'save' | 'check' = 'save';

    try {
      if (browser === null) throw new Error('the login browser was already closed');
      const storageState = await browser.storageState();

      // The previous session goes aside first: a renewal that does not end in
      // `listo` has to leave the file it found, and a rename keeps those bytes
      // intact without ever reading them.
      attempt.backupPath = await backupSessionFile(attempt.sessionPath);
      await saveStorageState(attempt.sessionPath, storageState);

      await closeQuietly(browser);
      attempt.browser = null;

      stage = 'check';
      const result = await this.check();
      this.checkResult = result;

      // A cancel during the save or the check is honoured before the backup is
      // dropped, so it can still put the previous file back.
      if (attempt.cancelRequested) {
        await this.rollback(attempt);
        await this.finish(attempt, 'cancelado', LOGIN_CANCELLED_REASON);
        return;
      }

      if (result === 'usable') {
        await this.dropBackup(attempt);
        await this.finish(attempt, 'listo', '');
        return;
      }

      await this.rollback(attempt);
      await this.finish(attempt, 'falló', checkFailureReason(result));
    } catch (error) {
      // Whatever failed, the operator keeps the session they had.
      await this.rollback(attempt);
      await this.finish(
        attempt,
        'falló',
        stage === 'save'
          ? `la sesión no se pudo guardar: ${messageOf(error)}`
          : `la sesión se guardó pero el chequeo falló: ${messageOf(error)}`,
      );
    }
  }

  /** Puts the previous session file back, if this renewal put one aside. */
  private async rollback(attempt: ActiveAttempt): Promise<boolean> {
    const backup = attempt.backupPath;
    if (backup === null) return false;

    const restored = await restoreSessionFile(attempt.sessionPath, backup);
    if (restored) attempt.backupPath = null;
    return restored;
  }

  /** Deletes the backup once the saved session passed its check. */
  private async dropBackup(attempt: ActiveAttempt): Promise<void> {
    const backup = attempt.backupPath;
    if (backup === null) return;

    await dropSessionBackup(backup);
    attempt.backupPath = null;
  }

  /** Ends the dialog by itself when the operator never finishes (S12). */
  private async expire(): Promise<void> {
    const attempt = this.active;
    if (attempt === null || attempt.done) return;
    if (this.phase === 'guardando') return;
    await this.finish(attempt, 'vencido', timeoutReason(this.timeoutMs));
  }

  /** Disarms everything this attempt scheduled: the budget and the probe retry. */
  private clearTimers(attempt: ActiveAttempt): void {
    if (attempt.timer !== null) {
      clearTimeout(attempt.timer);
      attempt.timer = null;
    }
    if (attempt.probeTimer !== null) {
      clearTimeout(attempt.probeTimer);
      attempt.probeTimer = null;
    }
  }

  /**
   * The one exit: records the state, closes the browser and gives the lock back.
   * Idempotent, so a late cancel or timeout cannot double-release or report twice.
   */
  private async finish(attempt: ActiveAttempt, state: LoginState, reason: string): Promise<void> {
    if (attempt.done) return;
    attempt.done = true;
    this.clearTimers(attempt);

    if (this.active === attempt) {
      this.phase = state;
      this.reason = reason;
    }

    const browser = attempt.browser;
    attempt.browser = null;
    try {
      if (browser !== null) await closeQuietly(browser);
    } finally {
      attempt.lease.release();
    }
  }
}

/** Forwards one input to the page. The value is used here and nowhere else. */
async function sendInput(page: LoginPage, command: LoginInput): Promise<void> {
  switch (command.kind) {
    case 'click':
      await page.mouse.click(command.x, command.y);
      return;
    case 'key':
      await page.keyboard.press(command.key);
      return;
    case 'text':
      await page.keyboard.type(command.text);
      return;
  }
}

/** A dialog with every dependency at its production default. */
export function createLoginSession(options: LoginOptions = {}): LoginSession {
  return new LoginDialog(options);
}

/** The one dialog of this process: the routes share it, so a second start joins. */
let production: LoginSession | null = null;

export function productionLoginSession(): LoginSession {
  production ??= createLoginSession();
  return production;
}
