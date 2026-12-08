/**
 * The local HTTP server: the login page, the operator's page, its script, two
 * shipment actions, the console's read-only snapshot and one explicit session
 * check. No framework, no runtime dependency beyond Node's own `http` module.
 *
 * **It binds `127.0.0.1` and nothing else.** This page can create shipments in
 * Envío Nube, so it must not be reachable from another machine: there is no
 * configurable host, no `0.0.0.0`, and no CORS header that would let a foreign
 * origin drive it. The session that makes creation possible lives in a Playwright
 * profile outside the repository; nothing in this server reads, logs or returns
 * it.
 *
 * **The app owns the front door.** Nginx used to enforce Basic Auth before
 * proxying, so the operator met the browser's native dialog. That is gone: the
 * server answers `GET /login` with its own card (`login.ts`), `POST /api/login`
 * with the password check (`auth.ts`), and every other path only with a valid
 * session cookie. The protection is data, not an `if` per route: each entry in
 * `createRoutes` declares `public: true` or `false`, and `handleRequest` applies
 * one rule to that flag. `PUBLIC_ROUTE_KEYS` is the matrix a test asserts, so a
 * new route cannot quietly become public or quietly forget the cookie.
 *
 * No session is not a 401 for a browser: a `GET` without a valid cookie is a
 * `302` to `/login`, because the operator should see the login card, not JSON. An
 * `/api/*` request without one is a `401` with a stable JSON shape, because the
 * page's own `fetch` calls need to recognise it. A tampered, expired or malformed
 * cookie is not a session: same `302`/`401`, nothing partial.
 *
 * The routes are data (`createRoutes`) so the surface can be asserted instead of
 * trusted: the only shipment-creating route is `/api/run`, which itself refuses
 * a duplicate or unresolved attempt in `actions.ts`. `POST /api/runs/resolve`
 * creates nothing: it writes the human outcome the gate asks for, through the
 * same store. The only routes that leave the process are `/api/session-check`
 * and the five session-renewal routes, which open a browser because the
 * operator asked for it. Everything else is a read of `/api/console`, which
 * returns a JSON snapshot and never file bytes.
 *
 * **The renewal dialog is the one browser driven request by request**
 * (`session-login.ts`, S8-S12). Its five routes are protected like every other
 * route; its state answers a closed fact (never what was typed, never the URL);
 * its screen route answers the one screenshot taken in memory, so nothing is read
 * from disk to serve it. It takes `browserLock` as `session-login` and holds it for
 * the whole dialog, so a renewal and a shipment can never share a Chromium.
 *
 * **There is no approval route.** Creating a shipment costs nothing, so the page
 * has no hash to approve and no token to confirm (R10 as amended). The CLI keeps
 * both gates; this server simply has nothing to gate.
 *
 * **There is no artifact route.** An earlier revision served every regular file
 * under `artifacts/` at `GET /artifacts/...` with no authentication of its own.
 * Those files are Playwright traces and screenshots: recipient personal data and
 * panel-session material. The route was removed instead of authenticated, because
 * the operator has SSH and retrieves the files from the mounted volume; a web
 * server that can create shipments must not also hand out PII. **No route returns
 * bytes read from disk**: the one route that answers bytes is the renewal screen,
 * and those bytes are a screenshot taken in memory for that request. Nothing in
 * this file reads a file's bytes to answer a request, and no route is a prefix.
 *
 * **One browser at a time, everywhere.** The queue's worker loop,
 * `/api/session-check` and the renewal dialog each drive a Chromium, and the
 * documented container has memory for one, so every browser-driving step takes
 * `browserLock` (`lock.ts`) under its own holder name: a session check that finds
 * the queue running gets a `409` with `LOCK_BUSY_MESSAGE`, the queue's worker
 * waits instead of opening a second browser, and a renewal start while either is
 * running is refused the same way, naming `run` or `session-check`. `/api/run`
 * itself never takes the lock (v0.4.0): stacking an approved submission into the
 * queue opens nothing, so the operator can keep loading shipments while one runs.
 *
 * **The login budget is per client, and one password is derived at a time.**
 * `clientAddress` resolves the bucket key — the real client behind the loopback
 * proxy, not the proxy, and never `X-Forwarded-For` — so five wrong guesses from
 * one address cannot lock anyone else out. The attempt is *reserved* before the
 * route awaits anything, and `auth.gate` admits one scrypt per process; a
 * concurrent attempt is a `429` with `Retry-After`, not a second derivation.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';

import { messageOf } from '../executor/errors';
import { analyzeMessage, resolveRun, type ActionDeps } from './actions';
import {
  LOGIN_API_PATH,
  LOGIN_BUSY_MESSAGE,
  LOGIN_BUSY_RETRY_AFTER_SECONDS,
  LOGIN_FAILED_MESSAGE,
  LOGIN_PATH,
  LOGOUT_API_PATH,
  SESSION_COOKIE_NAME,
  createAuthRuntime,
  createSessionToken,
  expiredSessionCookie,
  rateLimitMessage,
  readCookie,
  sessionCookie,
  verifySessionToken,
  type AuthConfig,
  type AuthRuntime,
  type StoredPasswordHash,
} from './auth';
import { CLIENT_JS, RESOLVE_RUN_PATH } from './client';
import { performSessionCheck, readConsole, resolveConsoleDeps } from './console';
import { LOGIN_HTML } from './login';
import { LOCK_BUSY_MESSAGE, withBrowserLock } from './lock';
import { queueFor } from './queue';
import { PAGE_HTML } from './page';
import {
  LOGIN_INPUT_INVALID_MESSAGE,
  SESSION_LOGIN_CANCEL_PATH,
  SESSION_LOGIN_INPUT_PATH,
  SESSION_LOGIN_SCREEN_PATH,
  SESSION_LOGIN_START_PATH,
  SESSION_LOGIN_STATE_PATH,
  loginInputFrom,
  productionLoginSession,
  type LoginSession,
} from './session-login';
import { SETTINGS_VERSION, isDuplicateWindowHours, saveSettings } from './settings';

export { CLIENT_JS, LOCK_BUSY_MESSAGE, LOGIN_HTML, PAGE_HTML, RESOLVE_RUN_PATH };

/** Loopback only. Not configurable, by design. */
export const HOST = '127.0.0.1';

/** Where `npm run ui` listens unless `--port` says otherwise. */
export const DEFAULT_PORT = 4319;

/**
 * Upper bound on a posted body, measured on the decoded text. A pasted WhatsApp
 * message is a few kilobytes; anything wildly bigger is refused instead of
 * buffered.
 */
export const MAX_BODY_LENGTH = 1_000_000;

/**
 * The bucket key the login budget counts: **the real client, not the proxy.**
 *
 * The rule, and why it is written this way:
 *
 * 1. **The peer decides first.** When the peer is not a loopback address the peer
 *    *is* the client and no header is consulted at all: a request cannot choose
 *    its own bucket by sending one.
 * 2. **A loopback peer means a proxy.** In the documented deployment Nginx
 *    listens on the public side and proxies to this port from `127.0.0.1`, so
 *    every external request shares that one peer address. Keying on the peer
 *    would put the operator and any attacker in one bucket, and five wrong
 *    guesses would lock the only operator out for the whole window.
 * 3. **So the client comes from `X-Real-IP`** — and *only* from `X-Real-IP`,
 *    because the documented Nginx sets `proxy_set_header X-Real-IP $remote_addr`,
 *    which overwrites anything the client sent. The value is used only when it
 *    parses as an IP address; anything else falls back to the peer, so a junk
 *    header cannot mint a bucket and cannot evade one.
 * 4. **`X-Forwarded-For` is never read.** Nginx *appends* to that header, so its
 *    first entry is attacker-supplied; keying on it would let one attacker rotate
 *    a fresh bucket per request and walk straight through the budget.
 *
 * The returned text is also the map key, so an IPv4-mapped IPv6 form and its
 * plain IPv4 form are one bucket rather than two. Two *different spellings* of
 * one IPv6 address (`2001:db8::1` and `2001:db8:0:0:0:0:0:1`) are two keys: the
 * proxy reports the address the kernel formatted, one spelling per client, so
 * this is not a way in — and normalising IPv6 text by hand here would be a
 * guess, not a rule.
 */
export function clientAddress(peer: string, headers: Record<string, string | string[] | undefined>): string {
  const peerAddress = peer.trim();
  if (!isLoopbackAddress(peerAddress)) return bucketKey(peerAddress);

  // Loopback peer: `X-Real-IP` is the only candidate, and only if it is an IP.
  const realIp = (headerValue(headers['x-real-ip']) ?? '').trim();
  if (realIp !== '' && isIP(realIp) !== 0) return bucketKey(realIp);

  // No usable header: the peer is all this process can honestly say.
  return bucketKey(peerAddress);
}

/** `127.0.0.0/8` and `::1`, including the IPv4-mapped form a dual-stack peer reports. */
function isLoopbackAddress(address: string): boolean {
  const text = bucketKey(address);
  if (text === '::1' || text === '0:0:0:0:0:0:0:1') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(text);
}

/** One canonical form per address, so a mapped and a plain IPv4 are one bucket. */
function bucketKey(address: string): string {
  const text = address.trim().toLowerCase();
  return text.startsWith('::ffff:') ? text.slice('::ffff:'.length) : text;
}

/**
 * The whole exception list, as data. Everything not named here requires a valid,
 * unexpired, correctly signed session cookie. A test asserts that the route table's
 * `public` flags are exactly this set, so the matrix cannot drift from the code.
 */
export const PUBLIC_ROUTE_KEYS: readonly string[] = [
  `GET ${LOGIN_PATH}`,
  'GET /app.js',
  `POST ${LOGIN_API_PATH}`,
];

/** The one sentence an `/api/*` request gets without a session. */
export const UNAUTHORIZED_MESSAGE = 'Esta ruta requiere una sesión válida: entrá por /login.';

/**
 * The refusal `POST /api/settings` answers when the posted window is not one of
 * the three the operator may choose (S3). It names them, because the sentence is
 * the whole error report the panel shows inline.
 */
export const SETTINGS_INVALID_MESSAGE =
  'Esa ventana no existe: elegí desactivado, 24 horas o 48 horas. No se guardó nada.';

/**
 * The answer when this process was started without a settings path. Only a test
 * server is in that position: a save must never fall back to a path relative to
 * whatever the working directory happens to be.
 */
export const SETTINGS_UNAVAILABLE_MESSAGE =
  'Este servidor no tiene una configuración conectada: no se guardó nada.';

/** The stable JSON shape of an unauthenticated API answer. */
export interface UnauthorizedBody {
  status: 'unauthorized';
  reason: string;
}

export interface UiResponse {
  status: number;
  contentType: string;
  /** Text. Always present: a route that answers bytes leaves it empty. */
  body: string;
  /**
   * The bytes a route produced **in memory**, for the one route that answers
   * binary — the renewal screen's PNG. Never bytes read from disk: nothing in this
   * server serves a file.
   */
  bytes?: Uint8Array;
  /** Extra headers. Only `set-cookie` and `location` are ever written. */
  headers?: Record<string, string>;
}

/**
 * What one request carries into a route handler. The auth runtime (config, attempt
 * budget, one-slot derivation gate and clock), the raw `cookie` header, the bucket
 * key the login budget counts and the request's own clock.
 */
export interface RouteContext {
  auth: AuthRuntime;
  cookieHeader: string | undefined;
  /** The login budget's key, from `clientAddress`: the real client, not the peer. */
  address: string;
  /** Milliseconds since the epoch, so a test can age a session. */
  now: number;
  /** `true` when the request arrived over TLS: the direct socket, or the proxy's header. */
  encrypted?: boolean;
}

export interface Route {
  method: 'GET' | 'POST';
  path: string;
  /** One line for the UI map, and for the assertion that no route does more. */
  purpose: string;
  /** `true` for the login page, its script and the login POST: no cookie needed. */
  public: boolean;
  handle(body: string, context: RouteContext): Promise<UiResponse>;
}

/**
 * True when one request path belongs to a route. Every route is an exact path:
 * there is no prefix route, so a request cannot name a file below a route.
 */
function routeMatches(route: Route, path: string): boolean {
  return route.path === path;
}

function json(status: number, value: unknown, headers: Record<string, string> = {}): UiResponse {
  return { status, contentType: 'application/json; charset=utf-8', body: JSON.stringify(value), headers };
}

/** A `302` for a browser: show the login card instead of JSON. */
function seeOther(location: string, headers: Record<string, string> = {}): UiResponse {
  return { status: 302, contentType: 'text/html; charset=utf-8', body: '', headers: { location, ...headers } };
}

/**
 * A `POST` answered with a redirect to `GET /login`: `303` is the status that says
 * "the next request is a GET", so a refresh cannot re-post the logout.
 */
function redirectToLogin(headers: Record<string, string> = {}): UiResponse {
  return { status: 303, contentType: 'text/html; charset=utf-8', body: '', headers: { location: LOGIN_PATH, ...headers } };
}

function unauthorized(path: string): UiResponse {
  if (path.startsWith('/api/')) {
    const body: UnauthorizedBody = { status: 'unauthorized', reason: UNAUTHORIZED_MESSAGE };
    return json(401, body);
  }
  // A browser asked for a page: send it to the card instead of showing JSON.
  return seeOther(LOGIN_PATH);
}

/**
 * A request that arrived while another one holds the browser lock. `409`, the
 * one message from `lock.ts`, and nothing was read or written on its behalf.
 */
function busy(heldBy: string | null): UiResponse {
  return json(409, { status: 'busy', heldBy, reason: LOCK_BUSY_MESSAGE });
}

function html(body: string): UiResponse {
  return { status: 200, contentType: 'text/html; charset=utf-8', body };
}

function javascript(body: string): UiResponse {
  return { status: 200, contentType: 'text/javascript; charset=utf-8', body };
}

/**
 * A `200` with bytes taken in memory for this request: the renewal screen.
 *
 * `body` stays empty on purpose, so a caller that treats every answer as text
 * cannot mistake a screenshot for one, and `cache-control: no-store` (set for
 * every answer in `send`) keeps a frame of the login form out of every cache.
 */
function png(bytes: Uint8Array): UiResponse {
  return { status: 200, contentType: 'image/png', body: '', bytes };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface ParsedBody {
  ok: boolean;
  value: Record<string, unknown>;
  reason: string;
}

function parseBody(body: string): ParsedBody {
  if (body.trim() === '') return { ok: true, value: {}, reason: '' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    return { ok: false, value: {}, reason: `the body is not JSON: ${messageOf(error)}` };
  }
  if (!isRecord(parsed)) return { ok: false, value: {}, reason: 'the body must be a JSON object' };
  return { ok: true, value: parsed, reason: '' };
}

function textField(source: Record<string, unknown>, key: string): string {
  const value = source[key];
  return typeof value === 'string' ? value : '';
}

function formField(source: Record<string, unknown>): Record<string, unknown> {
  const form = source['form'];
  return isRecord(form) ? form : {};
}

/** Whether this request carries a session that verifies and has not expired. */
export function hasValidSession(context: RouteContext): boolean {
  const token = readCookie(context.cookieHeader, SESSION_COOKIE_NAME);
  return verifySessionToken(token, context.auth.config.sessionSecret, context.now).ok;
}

/**
 * A `429`: the sentence, the seconds, and which limit answered. The `cause` is in
 * the body so a caller (and a test) can tell a spent budget from a busy
 * verification slot; it reveals nothing about the password or the configuration.
 */
function rateLimited(
  reason: string,
  retryAfterSeconds: number,
  cause: 'attempt-budget' | 'verification-busy',
): UiResponse {
  return json(
    429,
    { status: 'rate-limited', cause, reason, retryAfterSeconds },
    { 'retry-after': String(retryAfterSeconds) },
  );
}

/**
 * `POST /api/login`, the one place a password is compared.
 *
 * The order is fixed, and every step before the derivation is synchronous:
 *
 * 1. **The body is validated** (a malformed or empty body is an attempt, not an
 *    error, so it takes the same path as a wrong password).
 * 2. **The attempt is reserved** — `limiter.reserve` checks the budget and records
 *    the attempt in one synchronous call, with no `await` between them. A parallel
 *    burst therefore cannot all pass the check while the first scrypt is still
 *    running: reservations five onwards are a `429`, before any CPU is spent.
 * 3. **One derivation runs at a time** (`auth.gate`). A request that finds the
 *    slot busy is answered `429` with `Retry-After` and `cause:
 *    'verification-busy'`, and its reservation is **given back**: the refusal is
 *    the server's limit, not that client's failure, so it must not spend that
 *    client's budget (an operator's double submit must not lock them out).
 * 4. **A correct password clears the key's budget**; a wrong one leaves the
 *    reservation in place.
 */
async function login(body: string, context: RouteContext): Promise<UiResponse> {
  const parsed = parseBody(body);
  const password = parsed.ok ? textField(parsed.value, 'password') : '';

  // Reserve before awaiting anything: the check and the increment are one step.
  const reservation = context.auth.limiter.reserve(context.address);
  if (!reservation.allowed) {
    return rateLimited(rateLimitMessage(reservation.retryAfterSeconds), reservation.retryAfterSeconds, 'attempt-budget');
  }

  let matched = false;
  if (password !== '') {
    const check = await context.auth.gate.check(password);
    if (check.busy) {
      if (reservation.attemptId !== null) {
        context.auth.limiter.release(context.address, reservation.attemptId);
      }
      return rateLimited(LOGIN_BUSY_MESSAGE, LOGIN_BUSY_RETRY_AFTER_SECONDS, 'verification-busy');
    }
    matched = check.matched;
  }

  if (!matched) return json(401, { status: 'unauthorized', reason: LOGIN_FAILED_MESSAGE });

  context.auth.limiter.reset(context.address);
  const token = createSessionToken(context.auth.config.sessionSecret, context.now);
  return json(
    200,
    { status: 'ok', expiresAt: token.expiry },
    { 'set-cookie': sessionCookie(token, context.encrypted) },
  );
}

/**
 * The whole surface of the page. Seventeen routes: the login card, the
 * document, its script, the login and logout actions, the shipment enqueue
 * action, the queue read, the human resolution of an open run, the console
 * snapshot, the agent's settings save, the one explicit session check, and the
 * five that drive a session renewal. Nothing else exists to navigate to, and
 * nothing below exists to fetch.
 */
export interface RouteOptions {
  /**
   * The renewal dialog. Defaults to the process-wide one (`productionLoginSession`),
   * so production needs no wiring; a test injects its own to drive the routes
   * without opening a browser.
   */
  login?: LoginSession;
}

export function createRoutes(deps: ActionDeps, options: RouteOptions = {}): Route[] {
  // The console reads the same store the gate and every write use (S6). In file
  // mode there is no store at all: the console's own direct file reader stays in
  // force, so `runStore` must be absent rather than `null`.
  const consoleDeps = resolveConsoleDeps({
    recordDir: deps.recordDir,
    ...(deps.settingsPath === undefined ? {} : { settingsPath: deps.settingsPath }),
    ...(deps.console ?? {}),
    ...(deps.runStore === undefined || deps.runStore === null ? {} : { runStore: deps.runStore }),
  });
  // Named `renewal`: `login` in this file is the password route's handler.
  const renewal = options.login ?? productionLoginSession();

  return [
    {
      method: 'GET',
      path: LOGIN_PATH,
      purpose: 'la tarjeta de entrada: una contraseña, un botón y el error en la propia página',
      public: true,
      handle: async () => html(LOGIN_HTML),
    },
    {
      method: 'GET',
      path: '/',
      purpose: 'la unica pagina: pegar el mensaje, revisar los datos y crear el envio',
      public: false,
      handle: async () => html(PAGE_HTML),
    },
    {
      method: 'GET',
      path: '/app.js',
      purpose: 'el script de la pagina: unas pocas llamadas fetch, sin framework',
      public: true,
      handle: async () => javascript(CLIENT_JS),
    },
    {
      method: 'POST',
      path: LOGIN_API_PATH,
      purpose: 'compara la contraseña con MDL_PASSWORD_HASH y, si coincide, firma la cookie de sesión',
      public: true,
      handle: async (body, context) => await login(body, context),
    },
    {
      method: 'POST',
      path: LOGOUT_API_PATH,
      purpose: 'cierra la sesión: borra la cookie y vuelve a la tarjeta de entrada',
      public: false,
      handle: async (_body, context) => redirectToLogin({ 'set-cookie': expiredSessionCookie(context.encrypted) }),
    },
    {
      method: 'POST',
      path: '/api/analyze',
      purpose: 'parsea el mensaje pegado y devuelve el formulario editable, o el rechazo con sus motivos',
      public: false,
      handle: async (body) => {
        const parsed = parseBody(body);
        if (!parsed.ok) return json(400, { status: 'bad-request', reason: parsed.reason });
        return json(200, analyzeMessage(textField(parsed.value, 'message')));
      },
    },
    {
      method: 'POST',
      path: '/api/run',
      purpose: 'encola el envio aprobado: sin ceremonia, solo el mensaje y los datos; se crean solos de a uno',
      public: false,
      handle: async (body) => {
        const parsed = parseBody(body);
        if (!parsed.ok) return json(400, { status: 'bad-request', reason: parsed.reason });

        const mode = textField(parsed.value, 'mode');
        if (mode !== 'create') {
          return json(400, {
            status: 'bad-request',
            reason: 'mode debe ser "create"',
          });
        }

        // v0.4.0: a create attempt never holds the browser lock — it stacks into
        // the persistent queue and answers at once (`status: 'enqueued'`). The
        // prior-attempt and duplicate gates are checked at execution time, when
        // the queue's worker reaches the entry, so the operator can keep loading
        // shipments while one runs (the operator asked for exactly that).
        const stacked = await queueFor(deps).enqueue(textField(parsed.value, 'message'), formField(parsed.value));
        if (!stacked.ok) {
          if (stacked.kind === 'invalid-form') return json(200, { status: 'invalid-form', errors: stacked.errors });
          return json(409, { status: 'queue-full', reason: stacked.reason });
        }
        return json(200, { status: 'enqueued', queueId: stacked.entryId, position: stacked.position });
      },
    },
    {
      method: 'GET',
      path: '/api/queue',
      purpose: 'la cola de envios en el orden del panel: en proceso, en espera y terminadas, con su desenlace',
      public: false,
      handle: async () => json(200, await queueFor(deps).snapshot()),
    },
    {
      method: 'POST',
      path: RESOLVE_RUN_PATH,
      purpose: 'resuelve una corrida abierta con la decision humana: sin crear o creada con su #EM, en el almacen activo',
      public: false,
      handle: async (body) => {
        const parsed = parseBody(body);
        if (!parsed.ok) return json(400, { status: 'bad-request', reason: parsed.reason });

        const resolved = await resolveRun(parsed.value, deps);
        if (resolved.ok) {
          // The updated console snapshot, read through the same active store:
          // the row the operator just resolved is no longer unresolved.
          return json(200, await readConsole(consoleDeps));
        }

        const status =
          resolved.kind === 'invalid'
            ? 400
            : resolved.kind === 'not-found'
              ? 404
              : resolved.kind === 'already-resolved'
                ? 409
                : 500;
        return json(status, { status: resolved.kind, reason: resolved.reason });
      },
    },
    {
      method: 'GET',
      path: '/api/console',
      purpose:
        'estado de solo lectura para el rail: sesion, runs, errores, la ventana de duplicados y el vencimiento de la cookie del panel',
      public: false,
      handle: async () => json(200, await readConsole(consoleDeps)),
    },
    {
      method: 'POST',
      path: '/api/settings',
      purpose:
        'guarda la ventana de duplicados del agente: cada corrida la relee, asi que vale desde la proxima',
      public: false,
      handle: async (body) => {
        const parsed = parseBody(body);
        if (!parsed.ok) return json(400, { status: 'bad-request', reason: parsed.reason });

        // The same predicate the store validates with: a value outside the three
        // windows the operator may choose never reaches the disk (S3).
        const hours = parsed.value['duplicateWindowHours'];
        if (!isDuplicateWindowHours(hours)) {
          return json(400, { status: 'invalid-settings', reason: SETTINGS_INVALID_MESSAGE });
        }

        // The page writes through the store the create path reads on every
        // attempt, so the change needs no rebuild and no restart (S4). No path,
        // no write: this process was started without a settings file.
        const settingsPath = deps.settingsPath;
        if (settingsPath === undefined) {
          return json(503, { status: 'unavailable', reason: SETTINGS_UNAVAILABLE_MESSAGE });
        }

        try {
          const saved = await saveSettings({ version: SETTINGS_VERSION, duplicateWindowHours: hours }, settingsPath);
          return json(200, { status: 'saved', settings: { duplicateWindowHours: saved.duplicateWindowHours } });
        } catch (error) {
          return json(500, { status: 'error', reason: `La configuración no se guardó: ${messageOf(error)}` });
        }
      },
    },
    {
      method: 'POST',
      path: '/api/session-check',
      purpose:
        'corre session-check solo cuando el operador lo pide: abre un navegador y guarda el resultado en el historial',
      public: false,
      handle: async () => {
        // The same lock as `/api/run`: one Chromium at a time in this process,
        // and the timeout escalation runs inside it, so a wedged browser cannot
        // be left behind holding the lock.
        const guarded = await withBrowserLock('session-check', async () => performSessionCheck(consoleDeps));
        if (!guarded.ok) return busy(guarded.holder);

        const outcome = guarded.value;
        return json(200, { ...outcome.snapshot, check: outcome.check, problems: outcome.problems });
      },
    },
    {
      method: 'POST',
      path: SESSION_LOGIN_START_PATH,
      purpose:
        'abre el navegador de la sesion a renovar: toma el mismo lock de un solo Chromium y se queda esperando al operador',
      public: false,
      handle: async () => {
        const started = await renewal.start();
        // A busy lock is the same 409 and the same sentence as every other
        // browser route: the refusal says who holds it, and nothing was opened.
        if (!started.ok) return busy(started.holder);
        return json(200, started.fact);
      },
    },
    {
      method: 'GET',
      path: SESSION_LOGIN_STATE_PATH,
      purpose:
        'en que esta la renovacion de sesion: los ocho estados, sin inferir nada desde la pagina',
      public: false,
      handle: async () => json(200, renewal.state()),
    },
    {
      method: 'GET',
      path: SESSION_LOGIN_SCREEN_PATH,
      purpose:
        'la pantalla del navegador de sesion: una captura PNG por pedido, tomada en memoria y nunca guardada',
      public: false,
      handle: async () => {
        const shot = await renewal.screen();
        if (!shot.ok) return json(shot.status, { status: 'unavailable', reason: shot.reason });
        return png(shot.png);
      },
    },
    {
      method: 'POST',
      path: SESSION_LOGIN_INPUT_PATH,
      purpose:
        'reenvia un clic, una tecla o un texto al navegador de sesion y devuelve solo el estado nuevo',
      public: false,
      handle: async (body) => {
        const parsed = parseBody(body);
        // The body is the operator's own typing: its parse error is never quoted
        // back, only the fixed sentence (S11).
        if (!parsed.ok) return json(400, { status: 'bad-request', reason: LOGIN_INPUT_INVALID_MESSAGE });

        const command = loginInputFrom(parsed.value);
        if (command === null) return json(400, { status: 'bad-request', reason: LOGIN_INPUT_INVALID_MESSAGE });

        const answer = await renewal.input(command);
        if (!answer.ok) return json(answer.status, { status: 'unavailable', reason: answer.reason });
        return json(200, answer.fact);
      },
    },
    {
      method: 'POST',
      path: SESSION_LOGIN_CANCEL_PATH,
      purpose:
        'cierra el navegador de la renovacion y deja el archivo de sesion anterior tal como estaba',
      public: false,
      handle: async () => json(200, await renewal.cancel()),
    },
  ];
}

/**
 * Dispatches one request. Authentication comes first, before routing, so an
 * unknown path is not a way to learn the surface: without a session it is the same
 * `302` (browser) or `401` (API) as any other protected path. Once authenticated,
 * an unknown path is a 404 and a known exact path with the wrong method is a 405.
 * There is no route that resolves a file name.
 *
 * `options` carries the renewal dialog, exactly as `createRoutes` does: production
 * passes nothing and gets the process-wide one, a test injects a fake so it can
 * drive the routes without a browser.
 */
export async function handleRequest(
  method: string,
  path: string,
  body: string,
  deps: ActionDeps,
  context: RouteContext,
  options: RouteOptions = {},
): Promise<UiResponse> {
  const routes = createRoutes(deps, options);
  const route = routes.find((candidate) => candidate.method === method && routeMatches(candidate, path));

  if (route === undefined || !route.public) {
    if (!hasValidSession(context)) return unauthorized(path);
  }
  if (route !== undefined) return await route.handle(body, context);

  if (routes.some((candidate) => routeMatches(candidate, path))) {
    return json(405, { status: 'method-not-allowed', method, path });
  }
  return json(404, { status: 'not-found', path });
}

function pathnameOf(url: string): string {
  try {
    return new URL(url, `http://${HOST}`).pathname;
  } catch {
    return url;
  }
}

/** One header, whether Node gave us a string or a repeated value. */
function headerValue(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value.join('; ') : value;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let body = '';
    let tooLarge = false;

    request.on('data', (chunk) => {
      if (tooLarge) return;
      body += chunk.toString('utf8');
      if (body.length > MAX_BODY_LENGTH) {
        tooLarge = true;
        reject(new Error(`the body is longer than ${MAX_BODY_LENGTH} characters`));
      }
    });
    request.on('end', () => {
      if (!tooLarge) resolve(body);
    });
    request.on('error', (error) => {
      reject(error);
    });
  });
}

function send(response: ServerResponse, result: UiResponse): void {
  response.statusCode = result.status;
  response.setHeader('content-type', result.contentType);
  response.setHeader('cache-control', 'no-store');
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('referrer-policy', 'no-referrer');
  // Deliberately no access-control-* header: no other origin may drive this page.
  for (const [name, value] of Object.entries(result.headers ?? {})) response.setHeader(name, value);
  response.end(result.bytes ?? result.body);
}

async function respond(
  request: IncomingMessage,
  response: ServerResponse,
  deps: ActionDeps,
  auth: AuthRuntime,
): Promise<void> {
  const method = (request.method ?? 'GET').toUpperCase();
  const path = pathnameOf(request.url ?? '/');

  const context: RouteContext = {
    auth,
    cookieHeader: headerValue(request.headers['cookie']),
    // The real client, not the proxy: see `clientAddress` for the rule.
    address: clientAddress(request.socket?.remoteAddress ?? 'unknown', request.headers),
    now: auth.now(),
    // `Secure` needs a real TLS hop: this socket, or the proxy reporting `https`.
    encrypted: request.socket?.encrypted === true || request.headers['x-forwarded-proto'] === 'https',
  };

  let body = '';
  if (method === 'POST') {
    try {
      body = await readBody(request);
    } catch (error) {
      send(
        response,
        json(413, {
          status: 'bad-request',
          reason: `the body was refused: ${messageOf(error)}`,
        }),
      );
      return;
    }
  }

  try {
    send(response, await handleRequest(method, path, body, deps, context));
  } catch (error) {
    send(response, json(500, { status: 'error', reason: messageOf(error) }));
  }
}

export interface UiServerOptions {
  deps: ActionDeps;
  /**
   * The login configuration from `readAuthConfig`. Required, and there is no
   * default: a server with no configured password is not a server this process
   * starts.
   */
  auth: AuthConfig;
  /** `0` picks a free port; the default is `DEFAULT_PORT`. The host is never an option. */
  port?: number;
  /** The clock used for cookie expiry and the login budget. A test seam. */
  now?: () => number;
  /** The login budget. A test seam; the defaults are five attempts per 15 minutes. */
  loginRateLimit?: { limit?: number; windowMs?: number };
  /**
   * The one-slot derivation gate's verifier. A test seam; production derives with
   * `verifyPassword`, and only one derivation runs at a time either way.
   */
  loginVerifier?: (password: string, stored: StoredPasswordHash) => Promise<boolean>;
}

export interface StartedUiServer {
  server: Server;
  /** Always `127.0.0.1`. */
  host: string;
  port: number;
  url: string;
  /** The configured runtime: the config, the failure budget and the clock. */
  auth: AuthRuntime;
  close(): Promise<void>;
}

/** Starts the page. There is no host parameter: loopback is the whole point. */
export async function startUiServer(options: UiServerOptions): Promise<StartedUiServer> {
  const requested = options.port ?? DEFAULT_PORT;
  const auth = createAuthRuntime(options.auth, {
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.loginRateLimit?.limit === undefined ? {} : { limit: options.loginRateLimit.limit }),
    ...(options.loginRateLimit?.windowMs === undefined ? {} : { windowMs: options.loginRateLimit.windowMs }),
    ...(options.loginVerifier === undefined ? {} : { verify: options.loginVerifier }),
  });

  const server = createServer((request, response) => {
    void respond(request, response, options.deps, auth);
  });

  await new Promise<void>((resolve) => {
    server.listen(requested, HOST, resolve);
  });

  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : requested;

  return {
    server,
    host: HOST,
    port,
    url: `http://${HOST}:${port}`,
    auth,
    close: async () => {
      // Stop the queue worker first, so a mid-drain entry finishes being written
      // (its outcome lands on disk) before the server itself goes down.
      await queueFor(options.deps).stop();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined || error === null ? resolve() : reject(error)));
      });
    },
  };
}
