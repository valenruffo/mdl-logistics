import assert from "node:assert/strict";
import test from "node:test";

import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import type {
  SessionInfo,
  StartSessionParams,
  WebSocketConnection,
} from "bedrock-agentcore/browser";

import type { RunStore } from "../../../src/cli/runStore";
import { createApi } from "./api";
import {
  ADMIN_APP_PATH,
  createSessionLogin,
  ENVIO_NUBE_FRAME_HOST,
  type AwsSender,
  type BrowserLike,
  type ConnectedBrowserLike,
  type ContextLike,
  type CdpConnector,
  type LoginState,
  type PageLike,
  type SessionLogin,
} from "./session-login";

const BUCKET = "mdl-session-test";
const SESSION_KEY = "storage-state.json";
const LOGIN_STATE_KEY = "login-session.json";
const NOW = Date.parse("2026-02-01T00:00:00.000Z");
const ADMIN_URL = `https://store.example${ADMIN_APP_PATH}`;
const SIGNED_URL_SECRET = "signed-1";
const COOKIE_SECRET = "COOKIE_SECRET_VALUE";

// ------------------------------------------------------------------ S3 fake

interface S3Fake {
  sender: AwsSender;
  objects: Map<string, string>;
  puts: PutObjectCommand[];
  deletes: DeleteObjectCommand[];
}

function s3Fake(initial: Record<string, unknown> = {}): S3Fake {
  const objects = new Map<string, string>();
  for (const [key, value] of Object.entries(initial)) {
    objects.set(key, JSON.stringify(value));
  }
  const puts: PutObjectCommand[] = [];
  const deletes: DeleteObjectCommand[] = [];

  const sender: AwsSender = {
    send: async (command: unknown) => {
      if (command instanceof GetObjectCommand) {
        const key = String(command.input.Key);
        if (!objects.has(key)) {
          const error = new Error("NoSuchKey");
          error.name = "NoSuchKey";
          throw error;
        }
        const body = objects.get(key)!;
        return { Body: { transformToString: async () => body } };
      }
      if (command instanceof PutObjectCommand) {
        puts.push(command);
        objects.set(String(command.input.Key), String(command.input.Body));
        return {};
      }
      if (command instanceof DeleteObjectCommand) {
        deletes.push(command);
        objects.delete(String(command.input.Key));
        return {};
      }
      throw new Error("unexpected S3 command");
    },
  };

  return { sender, objects, puts, deletes };
}

// --------------------------------------------------------------- browser fake

class FakeBrowser implements BrowserLike {
  starts: StartSessionParams[] = [];
  attached: string[] = [];
  stops = 0;
  liveViewUrls: string[] = [];
  getSessionCalls: (string | undefined)[] = [];
  getSessionError: Error | null = null;
  sessionStatus: string;

  constructor(
    private readonly sessionId: string,
    sessionStatus = "READY",
  ) {
    this.sessionStatus = sessionStatus;
  }

  async startSession(params?: StartSessionParams): Promise<SessionInfo> {
    if (params !== undefined) this.starts.push(params);
    return {
      sessionName: params?.sessionName ?? "default",
      sessionId: this.sessionId,
      createdAt: new Date(0),
    };
  }

  attachSession(sessionId: string): void {
    this.attached.push(sessionId);
  }

  async stopSession(): Promise<void> {
    this.stops += 1;
  }

  async getSession(params?: {
    sessionId?: string;
  }): Promise<{ status: string }> {
    this.getSessionCalls.push(params?.sessionId);
    if (this.getSessionError !== null) throw this.getSessionError;
    return { status: this.sessionStatus };
  }

  async generateLiveViewUrl(expiresIn?: number): Promise<string> {
    const url = `https://live.example/view?token=${SIGNED_URL_SECRET}-${this.liveViewUrls.length + 1}&expires=${String(expiresIn)}`;
    this.liveViewUrls.push(url);
    return url;
  }

  async generateWebSocketUrl(): Promise<WebSocketConnection> {
    return {
      url: "wss://browser.example/automation?token=automation-secret",
      headers: { authorization: "signed-header-secret" },
    };
  }
}

interface CdpFake {
  connect: CdpConnector;
  setUrl(url: string): void;
  closes(): number;
  gotos: string[];
  cookiesAdded: unknown[][];
  events: string[];
  urlsSeen: string[];
  headersSeen: Record<string, string>[];
}

function cdpFake(options: {
  url?: string;
  frames?: string[];
  storageState?: unknown;
  addCookiesError?: Error;
} = {}): CdpFake {
  let currentUrl = options.url ?? `${ADMIN_URL}#/dashboard`;
  let closes = 0;
  const gotos: string[] = [];
  const cookiesAdded: unknown[][] = [];
  const events: string[] = [];
  const urlsSeen: string[] = [];
  const headersSeen: Record<string, string>[] = [];
  const frames = (options.frames ?? []).map((url) => ({ url: () => url }));

  const page: PageLike = {
    url: () => currentUrl,
    goto: async (url: string) => {
      gotos.push(url);
      events.push("goto");
      currentUrl = `${ADMIN_URL}#/dashboard`;
      return null;
    },
    frames: () => frames,
  };
  const context: ContextLike = {
    pages: () => [page],
    newPage: async () => page,
    storageState: async () => options.storageState ?? { cookies: [] },
    addCookies: async (cookies: unknown[]) => {
      cookiesAdded.push(cookies);
      events.push("addCookies");
      if (options.addCookiesError !== undefined) throw options.addCookiesError;
    },
  };
  const browser: ConnectedBrowserLike = {
    contexts: () => [context],
    newContext: async () => context,
    close: async () => {
      closes += 1;
    },
  };

  return {
    connect: async (url, headers) => {
      urlsSeen.push(url);
      headersSeen.push(headers);
      return browser;
    },
    setUrl: (url) => {
      currentUrl = url;
    },
    closes: () => closes,
    gotos,
    cookiesAdded,
    events,
    urlsSeen,
    headersSeen,
  };
}

function loginState(overrides: Partial<LoginState> = {}): LoginState {
  return {
    sessionId: "session-1",
    browserId: "browser-1",
    startedAt: "2026-02-01T00:00:00.000Z",
    ...overrides,
  };
}

function harness(options: {
  s3?: S3Fake;
  browser?: FakeBrowser;
  cdp?: CdpFake;
  browserId?: string;
  storeOrigin?: string;
} = {}) {
  const s3 = options.s3 ?? s3Fake();
  const browser = options.browser ?? new FakeBrowser("session-1");
  const cdp = options.cdp ?? cdpFake();
  const browserConfigs: { region: string; identifier: string }[] = [];

  const service = createSessionLogin({
    s3: s3.sender,
    region: "us-east-2",
    bucket: BUCKET,
    sessionKey: SESSION_KEY,
    loginStateKey: LOGIN_STATE_KEY,
    browserId: options.browserId ?? "browser-1",
    storeOrigin: options.storeOrigin ?? "https://store.example",
    now: () => NOW,
    createBrowser: (config) => {
      browserConfigs.push(config);
      return browser;
    },
    connect: cdp.connect,
  });

  return { service, s3, browser, cdp, browserConfigs };
}

// --------------------------------------------------------------------- tests

test("start creates a browser session, stores metadata and returns a signed URL", async () => {
  const { service, s3, browser, cdp, browserConfigs } = harness();

  const result = await service.start();

  assert.deepEqual(result, { liveViewUrl: browser.liveViewUrls[0], expiresIn: 300 });
  assert.deepEqual(browserConfigs, [
    { region: "us-east-2", identifier: "browser-1" },
  ]);
  assert.equal(browser.starts.length, 1);
  assert.equal(browser.starts[0]?.sessionName, `mdl-login-${NOW}`);
  assert.equal(browser.starts[0]?.timeout, 900);
  assert.deepEqual(browser.starts[0]?.viewport, { width: 1280, height: 800 });
  assert.deepEqual(cdp.gotos, [ADMIN_URL]);
  assert.deepEqual(cdp.cookiesAdded, [], "missing storage state is an empty context");
  assert.deepEqual(cdp.urlsSeen, [
    "wss://browser.example/automation?token=automation-secret",
  ]);
  assert.deepEqual(cdp.headersSeen, [{ authorization: "signed-header-secret" }]);
  assert.equal(cdp.closes(), 1, "Playwright must disconnect");
  assert.equal(browser.stops, 0, "the session stays alive for the human");

  const stored = JSON.parse(s3.objects.get(LOGIN_STATE_KEY)!) as LoginState;
  assert.deepEqual(stored, loginState({ startedAt: new Date(NOW).toISOString() }));
  assert.equal(s3.puts[0]?.input.ServerSideEncryption, "AES256");
});

test("start adds the stored cookies before opening the admin app", async () => {
  const storageState = {
    cookies: [
      { name: "admn_session", value: COOKIE_SECRET, domain: "store.example" },
      { name: "other", value: "OTHER_SECRET", domain: "store.example" },
    ],
    origins: [],
  };
  const s3 = s3Fake({ [SESSION_KEY]: storageState });
  const cdp = cdpFake();
  const { service, browser } = harness({ s3, cdp });

  const result = await service.start();

  assert.deepEqual(result, { liveViewUrl: browser.liveViewUrls[0], expiresIn: 300 });
  assert.deepEqual(cdp.cookiesAdded, [storageState.cookies]);
  assert.deepEqual(cdp.events, ["addCookies", "goto"]);
  assert.deepEqual(
    s3.puts.map((put) => put.input.Key),
    [LOGIN_STATE_KEY],
    "renewal does not persist a second copy of the storage state",
  );
});

test("start ignores malformed storage state and still opens the admin app", async (t) => {
  const cases = [
    ["invalid JSON", "{"],
    ["invalid shape", JSON.stringify({ cookies: "not-an-array" })],
  ] as const;

  for (const [name, contents] of cases) {
    await t.test(name, async () => {
      const s3 = s3Fake();
      s3.objects.set(SESSION_KEY, contents);
      const cdp = cdpFake();
      const { service, browser } = harness({ s3, cdp });

      const result = await service.start();

      assert.deepEqual(result, {
        liveViewUrl: browser.liveViewUrls[0],
        expiresIn: 300,
      });
      assert.deepEqual(cdp.cookiesAdded, []);
      assert.deepEqual(cdp.gotos, [ADMIN_URL]);
    });
  }
});

test("start still opens the admin app when stored cookies cannot be added", async () => {
  const storageState = {
    cookies: [{ name: "admn_session", value: COOKIE_SECRET }],
  };
  const s3 = s3Fake({ [SESSION_KEY]: storageState });
  const cdp = cdpFake({ addCookiesError: new Error("invalid cookie") });
  const { service, browser } = harness({ s3, cdp });

  const result = await service.start();

  assert.deepEqual(result, { liveViewUrl: browser.liveViewUrls[0], expiresIn: 300 });
  assert.deepEqual(cdp.cookiesAdded, [storageState.cookies]);
  assert.deepEqual(cdp.gotos, [ADMIN_URL]);
});

test("start attaches to existing state and mints a fresh URL without a second session", async () => {
  const existing = loginState({ sessionId: "existing-session" });
  const { service, s3, browser, cdp } = harness({
    s3: s3Fake({ [LOGIN_STATE_KEY]: existing }),
  });

  const result = await service.start();

  assert.deepEqual(result, { liveViewUrl: browser.liveViewUrls[0], expiresIn: 300 });
  assert.equal(browser.starts.length, 0);
  assert.deepEqual(browser.attached, ["existing-session"]);
  assert.deepEqual(browser.getSessionCalls, ["existing-session"]);
  assert.equal(cdp.closes(), 0, "an attach only signs a URL; no CDP connection");
  assert.deepEqual(JSON.parse(s3.objects.get(LOGIN_STATE_KEY)!), existing);
});

test("start replaces stale state with a fresh session when the persisted session is TERMINATED", async () => {
  const existing = loginState({ sessionId: "stale-session" });
  const browser = new FakeBrowser("fresh-session", "TERMINATED");
  const { service, s3, cdp } = harness({
    s3: s3Fake({ [LOGIN_STATE_KEY]: existing }),
    browser,
  });

  const result = await service.start();

  assert.deepEqual(result, { liveViewUrl: browser.liveViewUrls[0], expiresIn: 300 });
  assert.deepEqual(browser.attached, ["stale-session"]);
  assert.deepEqual(browser.getSessionCalls, ["stale-session"]);
  assert.equal(browser.stops, 1, "the dead session is stopped best-effort");
  assert.equal(s3.deletes.length, 1);
  assert.equal(s3.deletes[0]?.input.Key, LOGIN_STATE_KEY);
  assert.equal(browser.starts.length, 1, "a fresh session is started");
  assert.deepEqual(cdp.gotos, [ADMIN_URL]);

  const stored = JSON.parse(s3.objects.get(LOGIN_STATE_KEY)!) as LoginState;
  assert.deepEqual(
    stored,
    loginState({
      sessionId: "fresh-session",
      startedAt: new Date(NOW).toISOString(),
    }),
  );
  assert.notEqual(stored.sessionId, existing.sessionId);
});

test("start recovers with a fresh session when getSession throws", async () => {
  const existing = loginState({ sessionId: "stale-session" });
  const browser = new FakeBrowser("fresh-session");
  browser.getSessionError = new Error("session not found");
  const { service, s3 } = harness({
    s3: s3Fake({ [LOGIN_STATE_KEY]: existing }),
    browser,
  });

  const result = await service.start();

  assert.deepEqual(result, { liveViewUrl: browser.liveViewUrls[0], expiresIn: 300 });
  assert.equal(browser.stops, 1);
  assert.equal(s3.deletes.length, 1);
  assert.equal(browser.starts.length, 1);

  const stored = JSON.parse(s3.objects.get(LOGIN_STATE_KEY)!) as LoginState;
  assert.deepEqual(
    stored,
    loginState({
      sessionId: "fresh-session",
      startedAt: new Date(NOW).toISOString(),
    }),
  );
});

test("status is idle when no login state exists", async () => {
  const { service, browser } = harness();
  assert.deepEqual(await service.status(), { status: "idle" });
  assert.equal(browser.attached.length, 0);
});

test("status returns idle and deletes stale state when the session is not ready", async () => {
  const browser = new FakeBrowser("session-1", "TERMINATED");
  const { service, s3, cdp } = harness({
    s3: s3Fake({ [LOGIN_STATE_KEY]: loginState() }),
    browser,
  });

  assert.deepEqual(await service.status(), { status: "idle" });
  assert.deepEqual(browser.getSessionCalls, ["session-1"]);
  assert.equal(browser.stops, 1, "the dead session is stopped best-effort");
  assert.equal(s3.objects.has(LOGIN_STATE_KEY), false);
  assert.equal(s3.deletes.length, 1);
  assert.equal(cdp.urlsSeen.length, 0, "stale state never reaches CDP");
  assert.equal(cdp.closes(), 0);
  assert.equal(browser.liveViewUrls.length, 0);
});

test("status waits on the login page and returns a fresh live-view URL", async () => {
  const { service, s3, browser, cdp } = harness({
    s3: s3Fake({ [LOGIN_STATE_KEY]: loginState() }),
    cdp: cdpFake({ url: "https://store.example/auth/login?next=%2Fadmin" }),
  });

  const result = await service.status();

  assert.deepEqual(result, {
    status: "waiting",
    liveViewUrl: browser.liveViewUrls[0],
  });
  assert.deepEqual(browser.attached, ["session-1"]);
  assert.equal(browser.stops, 0);
  assert.equal(s3.puts.length, 0, "nothing is written while waiting");
  assert.equal(s3.objects.has(LOGIN_STATE_KEY), true);
  assert.equal(cdp.closes(), 1);
});

test("status saves storageState with SSE, stops the session and clears the state", async () => {
  const storageState = {
    cookies: [
      {
        name: "admn_session",
        value: COOKIE_SECRET,
        domain: "store.example",
        expires: 1_893_456_000,
      },
      { name: "other", value: "OTHER_SECRET", expires: 1_893_456_001 },
    ],
    origins: [
      {
        origin: "https://store.example",
        localStorage: [{ name: "token", value: "ORIGIN_SECRET" }],
      },
    ],
  };
  const { service, s3, browser, cdp } = harness({
    s3: s3Fake({ [LOGIN_STATE_KEY]: loginState() }),
    cdp: cdpFake({
      url: `${ADMIN_URL}#/dashboard`,
      frames: [`https://${ENVIO_NUBE_FRAME_HOST}/dashboard`],
      storageState,
    }),
  });

  const result = await service.status();

  assert.deepEqual(result, { status: "done", expiresAt: 1_893_456_000 });
  assert.equal(JSON.stringify(result).includes(COOKIE_SECRET), false);
  assert.equal(JSON.stringify(result).includes("OTHER_SECRET"), false);
  assert.equal(JSON.stringify(result).includes("ORIGIN_SECRET"), false);
  assert.equal(browser.stops, 1);
  assert.equal(s3.objects.has(LOGIN_STATE_KEY), false);
  assert.equal(cdp.closes(), 1);

  const storagePut = s3.puts.find((put) => put.input.Key === SESSION_KEY);
  assert.ok(storagePut, "storage-state.json must be written");
  assert.equal(storagePut.input.Bucket, BUCKET);
  assert.equal(storagePut.input.ServerSideEncryption, "AES256");
  assert.deepEqual(JSON.parse(String(storagePut.input.Body)), storageState);
});

test("status still waits when the Envío Nube frame is on a login URL", async () => {
  const { service, browser } = harness({
    s3: s3Fake({ [LOGIN_STATE_KEY]: loginState() }),
    cdp: cdpFake({
      url: `${ADMIN_URL}#/dashboard`,
      frames: [`https://${ENVIO_NUBE_FRAME_HOST}/auth/login`],
    }),
  });

  const result = await service.status();
  assert.deepEqual(result, {
    status: "waiting",
    liveViewUrl: browser.liveViewUrls[0],
  });
  assert.equal(browser.stops, 0);
});

test("cancel stops the session and clears the state; a second cancel is idle-safe", async () => {
  const { service, s3, browser } = harness({
    s3: s3Fake({ [LOGIN_STATE_KEY]: loginState() }),
  });

  assert.deepEqual(await service.cancel(), { status: "cancelled" });
  assert.equal(browser.stops, 1);
  assert.deepEqual(browser.attached, ["session-1"]);
  assert.equal(s3.objects.has(LOGIN_STATE_KEY), false);
  assert.equal(s3.deletes.length, 1);

  assert.deepEqual(await service.cancel(), { status: "cancelled" });
  assert.equal(browser.stops, 1);
  assert.equal(s3.deletes.length, 1);
});

test("no cookie value, signed URL or automation material is logged", async () => {
  const lines: string[] = [];
  const original = {
    log: console.log,
    error: console.error,
    warn: console.warn,
  };
  const capture = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  };
  console.log = capture;
  console.error = capture;
  console.warn = capture;

  try {
    const storageState = {
      cookies: [
        { name: "admn_session", value: COOKIE_SECRET, expires: 1_893_456_000 },
      ],
    };
    const { service } = harness({
      s3: s3Fake({ [SESSION_KEY]: storageState }),
      cdp: cdpFake({
        url: `${ADMIN_URL}#/dashboard`,
        storageState,
      }),
    });
    await service.start();
    await service.status();
  } finally {
    console.log = original.log;
    console.error = original.error;
    console.warn = original.warn;
  }

  const output = lines.join("\n");
  assert.equal(output.includes(COOKIE_SECRET), false);
  assert.equal(output.includes(SIGNED_URL_SECRET), false);
  assert.equal(output.includes("automation-secret"), false);
  assert.equal(output.includes("signed-header-secret"), false);
});

test("the API routes expose start, status and cancel through the injected service", async () => {
  const calls: string[] = [];
  const sessionLogin: SessionLogin = {
    start: async () => {
      calls.push("start");
      return { liveViewUrl: "https://live.example/signed", expiresIn: 300 };
    },
    status: async () => {
      calls.push("status");
      return { status: "idle" };
    },
    cancel: async () => {
      calls.push("cancel");
      return { status: "cancelled" };
    },
  };
  const runStore: RunStore = {
    loadAll: async () => [],
    writeAttempt: async () => "fake",
    writeOutcome: async () => "fake",
    describe: () => ({ record: "fake", outcome: "fake" }),
    listDocuments: async () => [],
  };
  const app = createApi({
    runStore,
    s3: { send: async () => ({}) },
    sqs: { send: async () => ({}) },
    sessionBucket: BUCKET,
    sessionKey: SESSION_KEY,
    sessionLogin,
  });

  const started = await app.request("http://dashboard.local/api/session/login", {
    method: "POST",
  });
  assert.equal(started.status, 200);
  assert.deepEqual(await started.json(), {
    liveViewUrl: "https://live.example/signed",
    expiresIn: 300,
  });

  const status = await app.request("http://dashboard.local/api/session/login");
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { status: "idle" });

  const cancelled = await app.request("http://dashboard.local/api/session/login", {
    method: "DELETE",
  });
  assert.equal(cancelled.status, 200);
  assert.deepEqual(await cancelled.json(), { status: "cancelled" });
  assert.deepEqual(calls, ["start", "status", "cancel"]);
});