import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type {
  SessionInfo,
  StartSessionParams,
  WebSocketConnection,
} from "bedrock-agentcore/browser";
import { chromium } from "playwright-core";

/**
 * Session renewal through an interactive AgentCore Browser live view.
 *
 * The human logs in inside the remote browser; this module only opens the store
 * admin entry, mints short-lived live-view URLs, and recognises when the admin
 * shell is back. It never automates credentials, recovery/access-key steps or
 * navigation: whatever the store asks, the operator does it in the live view.
 *
 * Everything external is injected (S3 sender, Browser factory, CDP connector,
 * clock) so the suite runs offline. The module logs nothing: signed URLs and
 * storageState material must never reach the server logs.
 */

/** The small structural surface of an AWS client the module needs. */
export interface AwsSender {
  send(command: unknown): Promise<unknown>;
}

/** Persisted metadata for the one in-flight login. Not a credential. */
export interface LoginState {
  sessionId: string;
  browserId: string;
  startedAt: string;
}

export interface LoginStartResult {
  liveViewUrl: string;
  expiresIn: number;
}

export type LoginStatusResult =
  | { status: "done"; expiresAt: number | null }
  | { status: "waiting"; liveViewUrl: string }
  | { status: "idle" };

export interface LoginCancelResult {
  status: "cancelled";
}

export interface SessionLogin {
  start(): Promise<LoginStartResult>;
  status(): Promise<LoginStatusResult>;
  cancel(): Promise<LoginCancelResult>;
}

export interface BrowserLike {
  startSession(params?: StartSessionParams): Promise<SessionInfo>;
  attachSession(sessionId: string): void;
  stopSession(): Promise<void>;
  getSession(params?: { sessionId?: string }): Promise<{ status: string }>;
  generateLiveViewUrl(expiresIn?: number): Promise<string>;
  generateWebSocketUrl(): Promise<WebSocketConnection>;
}

export interface FrameLike {
  url(): string;
}

export interface PageLike {
  url(): string;
  goto(
    url: string,
    options?: { waitUntil?: "domcontentloaded"; timeout?: number },
  ): Promise<unknown>;
  frames?(): FrameLike[];
  mainFrame?(): FrameLike;
  context?(): ContextLike;
}

export interface ContextLike {
  pages(): PageLike[];
  newPage(): Promise<PageLike>;
  storageState(): Promise<unknown>;
  addCookies?(cookies: unknown[]): Promise<void>;
}

export interface ConnectedBrowserLike {
  contexts(): ContextLike[];
  newContext?(): Promise<ContextLike>;
  close(): Promise<void>;
}

export type BrowserFactory = (config: {
  region: string;
  identifier: string;
}) => BrowserLike | Promise<BrowserLike>;

export type CdpConnector = (
  url: string,
  headers: Record<string, string>,
) => Promise<ConnectedBrowserLike>;

export interface SessionLoginDependencies {
  s3?: AwsSender;
  region?: string;
  bucket?: string;
  sessionKey?: string;
  loginStateKey?: string;
  browserId?: string;
  storeOrigin?: string;
  createBrowser?: BrowserFactory;
  connect?: CdpConnector;
  now?: () => number;
}

export const DEFAULT_SESSION_KEY = "storage-state.json";
export const DEFAULT_LOGIN_STATE_KEY = "login-session.json";
/** The same browser the Lambda worker uses; override with MDL_BROWSER_ID. */
export const DEFAULT_BROWSER_ID = "mdl_worker-M6VPsSrYYS";
export const LIVE_VIEW_EXPIRES_IN = 300;
export const LOGIN_SESSION_TIMEOUT_SECONDS = 900;
export const LOGIN_VIEWPORT = { width: 1280, height: 800 } as const;
export const ADMIN_APP_PATH = "/admin/apps/envionube";
export const LOGIN_PATH = "/auth/login";
/** Substring of the Envío Nube iframe `src`; never locate the frame by index. */
export const ENVIO_NUBE_FRAME_HOST = "services-ne-app-front-ar.nuvemshop.com.br";

const DEFAULT_REGION = "us-east-2";
const ADMIN_NAVIGATION_TIMEOUT_MS = 45_000;

/**
 * An expected, safe failure. Its message is fixed text chosen here, so it never
 * carries a signed URL, a cookie or a storageState document.
 */
export class SessionLoginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionLoginError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissing(error: unknown): boolean {
  if (!isRecord(error)) return false;
  if (error["name"] === "NoSuchKey" || error["name"] === "NotFound") return true;
  const metadata = error["$metadata"];
  return isRecord(metadata) && metadata["httpStatusCode"] === 404;
}

function isLoginState(value: unknown): value is LoginState {
  return (
    isRecord(value) &&
    typeof value["sessionId"] === "string" &&
    value["sessionId"] !== "" &&
    typeof value["browserId"] === "string" &&
    value["browserId"] !== "" &&
    typeof value["startedAt"] === "string"
  );
}

/** Only the expiry of the session cookie leaves the module; never its value. */
export function expiryOfStorageState(value: unknown): number | null {
  if (!isRecord(value) || !Array.isArray(value["cookies"])) return null;
  for (const cookie of value["cookies"]) {
    if (!isRecord(cookie) || cookie["name"] !== "admn_session") continue;
    const expires = cookie["expires"];
    if (typeof expires !== "number" || !Number.isFinite(expires) || expires <= 0) {
      return null;
    }
    return expires;
  }
  return null;
}

/**
 * The admin shell is back when the top page is the Envío Nube admin app and not
 * the store login. If the cross-origin Envío Nube frame is already mounted, a
 * login URL inside it means the human is still authenticating.
 */
export function isAdminAppLoaded(page: PageLike): boolean {
  let url: string;
  try {
    url = page.url();
  } catch {
    return false;
  }
  if (!url.includes(ADMIN_APP_PATH) || url.includes(LOGIN_PATH)) return false;

  let frames: FrameLike[] = [];
  try {
    frames = typeof page.frames === "function" ? page.frames() : [];
  } catch {
    return true;
  }
  for (const frame of frames) {
    let frameUrl: string;
    try {
      frameUrl = frame.url();
    } catch {
      continue;
    }
    if (frameUrl.includes(ENVIO_NUBE_FRAME_HOST) && frameUrl.includes(LOGIN_PATH)) {
      return false;
    }
  }
  return true;
}

function defaultS3(region: string): AwsSender {
  return new S3Client({ region }) as unknown as AwsSender;
}

// Loaded lazily: `bedrock-agentcore` is ESM-only, and a static import would
// break CommonJS consumers (the offline test runner is one). This is also the
// worker's established pattern.
const defaultBrowser: BrowserFactory = async (config) => {
  const { Browser } = await import("bedrock-agentcore/browser");
  return new Browser(config) as unknown as BrowserLike;
};

const defaultConnect: CdpConnector = async (url, headers) => {
  const browser = await chromium.connectOverCDP(url, { headers });
  return browser as unknown as ConnectedBrowserLike;
};

/**
 * A persisted renewal is only usable while its remote browser session is
 * READY. TERMINATED/expired sessions and lookup failures both mean the state
 * is stale; the caller self-heals by stopping best-effort and starting fresh.
 * No logging: session identifiers stay out of the server logs.
 */
async function isSessionReady(
  client: BrowserLike,
  sessionId: string,
): Promise<boolean> {
  try {
    const session = await client.getSession({ sessionId });
    return session.status === "READY";
  } catch {
    return false;
  }
}

export function createSessionLogin(
  deps: SessionLoginDependencies = {},
): SessionLogin {
  const region = deps.region ?? process.env.AWS_REGION ?? DEFAULT_REGION;
  const bucket = deps.bucket ?? process.env.MDL_SESSION_BUCKET ?? "";
  const sessionKey =
    deps.sessionKey ?? process.env.MDL_SESSION_KEY ?? DEFAULT_SESSION_KEY;
  const loginStateKey =
    deps.loginStateKey ?? process.env.MDL_LOGIN_STATE_KEY ?? DEFAULT_LOGIN_STATE_KEY;
  const configuredBrowserId =
    deps.browserId ?? process.env.MDL_BROWSER_ID ?? DEFAULT_BROWSER_ID;
  const storeOrigin = deps.storeOrigin ?? process.env.MDL_STORE_ORIGIN ?? "";
  const now = deps.now ?? Date.now;
  const s3 = deps.s3 ?? defaultS3(region);
  const createBrowser = deps.createBrowser ?? defaultBrowser;
  const connect = deps.connect ?? defaultConnect;

  function requireBucket(): string {
    if (bucket === "") {
      throw new SessionLoginError("MDL_SESSION_BUCKET is not configured");
    }
    return bucket;
  }

  function adminAppUrl(): string {
    if (storeOrigin === "") {
      throw new SessionLoginError("MDL_STORE_ORIGIN is not configured");
    }
    return `${storeOrigin.replace(/\/+$/, "")}${ADMIN_APP_PATH}`;
  }

  async function readState(): Promise<LoginState | null> {
    const target = requireBucket();
    let response: unknown;
    try {
      response = await s3.send(
        new GetObjectCommand({ Bucket: target, Key: loginStateKey }),
      );
    } catch (error) {
      if (isMissing(error)) return null;
      throw new SessionLoginError("the login state could not be read");
    }

    const body = isRecord(response) ? response["Body"] : undefined;
    const transform = isRecord(body) ? body["transformToString"] : undefined;
    if (typeof transform !== "function") return null;

    let text: string;
    try {
      text = await (transform as () => Promise<string>).call(body);
    } catch {
      throw new SessionLoginError("the login state could not be read");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new SessionLoginError("the login state is not valid JSON");
    }
    return isLoginState(parsed) ? parsed : null;
  }

  async function writeState(state: LoginState): Promise<void> {
    const target = requireBucket();
    try {
      await s3.send(
        new PutObjectCommand({
          Bucket: target,
          Key: loginStateKey,
          Body: JSON.stringify(state),
          ContentType: "application/json",
          ServerSideEncryption: "AES256",
        }),
      );
    } catch {
      throw new SessionLoginError("the login state could not be written");
    }
  }

  async function deleteState(): Promise<void> {
    const target = requireBucket();
    try {
      await s3.send(
        new DeleteObjectCommand({ Bucket: target, Key: loginStateKey }),
      );
    } catch {
      throw new SessionLoginError("the login state could not be deleted");
    }
  }

  async function writeStorageState(storageState: unknown): Promise<void> {
    const target = requireBucket();
    try {
      await s3.send(
        new PutObjectCommand({
          Bucket: target,
          Key: sessionKey,
          Body: JSON.stringify(storageState),
          ContentType: "application/json",
          ServerSideEncryption: "AES256",
        }),
      );
    } catch {
      throw new SessionLoginError("the session could not be saved");
    }
  }

  /**
   * Read the same storage-state object the worker uses. A missing, unreadable
   * or malformed object means an empty browser context, never a logged error
   * or exposed session material.
   */
  async function readStorageState(): Promise<unknown | null> {
    const target = requireBucket();
    try {
      const response = await s3.send(
        new GetObjectCommand({ Bucket: target, Key: sessionKey }),
      );
      const body = isRecord(response) ? response["Body"] : undefined;
      const transform = isRecord(body) ? body["transformToString"] : undefined;
      if (typeof transform !== "function") return null;
      const text = await (transform as () => Promise<string>).call(body);
      return JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  }

  async function attachedClient(state: LoginState): Promise<BrowserLike> {
    const client = await createBrowser({ region, identifier: state.browserId });
    try {
      client.attachSession(state.sessionId);
    } catch {
      throw new SessionLoginError("the browser session could not be attached");
    }
    return client;
  }

  async function freshLiveViewUrl(client: BrowserLike): Promise<string> {
    try {
      return await client.generateLiveViewUrl(LIVE_VIEW_EXPIRES_IN);
    } catch {
      throw new SessionLoginError("the live view URL could not be created");
    }
  }

  async function start(): Promise<LoginStartResult> {
    requireBucket();

    const existing = await readState();
    if (existing !== null) {
      const client = await attachedClient(existing);
      if (await isSessionReady(client, existing.sessionId)) {
        const liveViewUrl = await freshLiveViewUrl(client);
        return { liveViewUrl, expiresIn: LIVE_VIEW_EXPIRES_IN };
      }

      // The persisted session is TERMINATED/expired (or cannot be inspected):
      // self-heal so the next start creates a fresh session instead of signing
      // a live-view URL for a dead one. Both cleanups are best effort.
      await client.stopSession().catch(() => {});
      await deleteState().catch(() => {});
    }

    // Resolve configuration before creating anything remote.
    const target = adminAppUrl();
    const identifier = configuredBrowserId;
    const client = await createBrowser({ region, identifier });
    let started = false;

    try {
      const session = await client.startSession({
        sessionName: `mdl-login-${now()}`,
        timeout: LOGIN_SESSION_TIMEOUT_SECONDS,
        // The installed SDK names this option `viewport`; its wire field is
        // `viewPort`. The values match the live view's remote desktop.
        viewport: { width: LOGIN_VIEWPORT.width, height: LOGIN_VIEWPORT.height },
      });
      started = true;

      let connection: WebSocketConnection;
      try {
        connection = await client.generateWebSocketUrl();
      } catch {
        throw new SessionLoginError("the browser session could not be connected");
      }

      let browser: ConnectedBrowserLike | null = null;
      try {
        browser = await connect(connection.url, connection.headers);
        const context =
          browser.contexts()[0] ??
          (typeof browser.newContext === "function"
            ? await browser.newContext()
            : null);
        if (context === null) {
          throw new Error("the browser session has no context");
        }
        const page = context.pages()[0] ?? (await context.newPage());
        const storageState = await readStorageState();
        if (
          isRecord(storageState) &&
          Array.isArray(storageState["cookies"]) &&
          typeof context.addCookies === "function"
        ) {
          try {
            await context.addCookies(storageState["cookies"]);
          } catch {
            // The operator can still authenticate manually in the live view.
          }
        }
        await page.goto(target, {
          waitUntil: "domcontentloaded",
          timeout: ADMIN_NAVIGATION_TIMEOUT_MS,
        });
      } catch (error) {
        if (error instanceof SessionLoginError) throw error;
        throw new SessionLoginError("the store admin app could not be opened");
      } finally {
        // Disconnect Playwright only: the remote session must stay alive for
        // the human in the live view.
        if (browser !== null) await browser.close().catch(() => {});
      }

      const liveViewUrl = await freshLiveViewUrl(client);
      await writeState({
        sessionId: session.sessionId,
        browserId: identifier,
        startedAt: new Date(now()).toISOString(),
      });
      return { liveViewUrl, expiresIn: LIVE_VIEW_EXPIRES_IN };
    } catch (error) {
      if (started) {
        // Do not leave a paid session running when setup failed. Best effort:
        // the original, safe error is the one worth reporting.
        await client.stopSession().catch(() => {});
        await deleteState().catch(() => {});
      }
      throw error;
    }
  }

  function findLoadedContext(
    browser: ConnectedBrowserLike,
  ): { context: ContextLike } | null {
    let contexts: ContextLike[];
    try {
      contexts = browser.contexts();
    } catch {
      return null;
    }
    for (const context of contexts) {
      let pages: PageLike[];
      try {
        pages = context.pages();
      } catch {
        continue;
      }
      for (const page of pages) {
        if (isAdminAppLoaded(page)) return { context };
      }
    }
    return null;
  }

  async function status(): Promise<LoginStatusResult> {
    const state = await readState();
    if (state === null) return { status: "idle" };

    const client = await attachedClient(state);
    if (!(await isSessionReady(client, state.sessionId))) {
      // Stale state must not surface as an inspection failure in the UI; clear
      // it so the next start begins a fresh renewal.
      await client.stopSession().catch(() => {});
      await deleteState().catch(() => {});
      return { status: "idle" };
    }

    let connection: WebSocketConnection;
    try {
      connection = await client.generateWebSocketUrl();
    } catch {
      throw new SessionLoginError("the browser session could not be connected");
    }

    let browser: ConnectedBrowserLike | null = null;
    let loadedContext: ContextLike | null = null;
    let storageState: unknown = null;
    try {
      browser = await connect(connection.url, connection.headers);
      const found = findLoadedContext(browser);
      if (found !== null) {
        loadedContext = found.context;
        try {
          storageState = await loadedContext.storageState();
        } catch {
          throw new SessionLoginError("the browser session state could not be read");
        }
      }
    } catch (error) {
      if (error instanceof SessionLoginError) throw error;
      throw new SessionLoginError("the browser session could not be inspected");
    } finally {
      // Always release the CDP connection, before any AWS write or stop.
      if (browser !== null) await browser.close().catch(() => {});
    }

    if (loadedContext !== null) {
      const expiresAt = expiryOfStorageState(storageState);
      await writeStorageState(storageState);
      try {
        await client.stopSession();
      } catch {
        throw new SessionLoginError("the browser session could not be stopped");
      }
      await deleteState();
      return { status: "done", expiresAt };
    }

    const liveViewUrl = await freshLiveViewUrl(client);
    return { status: "waiting", liveViewUrl };
  }

  async function cancel(): Promise<LoginCancelResult> {
    const state = await readState();
    if (state === null) return { status: "cancelled" };

    const client = await attachedClient(state);
    // A session that is already gone is effectively cancelled; the state must
    // be cleared either way so the next renewal starts cleanly.
    await client.stopSession().catch(() => {});
    await deleteState();
    return { status: "cancelled" };
  }

  return { start, status, cancel };
}