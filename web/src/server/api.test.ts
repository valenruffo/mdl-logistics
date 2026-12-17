import assert from "node:assert/strict";
import test from "node:test";

import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { SendMessageCommand } from "@aws-sdk/client-sqs";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { NextRequest } from "next/server";

import {
  computeAnyApprovalHash,
  messageFingerprint,
  type ExistingRun,
} from "../../../src/cli/gates";
import type { QueueEntryPatch, QueueStore } from "../../../src/cli/queueStore";
import type { QueueEntry } from "../../../src/core/queue";
import type { RunOutcomeRecord } from "../../../src/cli/runRecord";
import type { RunRecordDocument, RunStore } from "../../../src/cli/runStore";
import { requestFromForm, type FormValues } from "../../../src/ui/form";
import { authorized } from "../auth";
import { warningMessageEs, WARNING_MESSAGES_ES } from "../components/analysis-messages";
import { parseMessage } from "../../../src/core/parse-message";
import { createApi, type AwsSender } from "./api";
import { handleApiRequest, isAuthApiPath } from "./auth-guard";

const RUN_ID = "2026-02-01T00-00-00-000Z-test";
const MESSAGE = "Pedido de prueba para encolar";
const BUCKET = "mdl-session-test";
const SESSION_KEY = "storage-state.json";

const NOOP_QUEUE_STORE: QueueStore = {
  put: async () => {},
  update: async () => {},
  list: async () => [],
};

/** Captures the queue table commands without any AWS call. */
function queueTableProbe(): {
  client: DynamoDBDocumentClient;
  commands: unknown[];
} {
  const commands: unknown[] = [];
  const client = {
    send: async (command: unknown) => {
      commands.push(command);
      return { Items: [] };
    },
  } as unknown as DynamoDBDocumentClient;
  return { client, commands };
}

interface QueueHarness {
  store: QueueStore;
  entries: QueueEntry[];
  puts: QueueEntry[];
  updates: { runId: string; patch: QueueEntryPatch }[];
  listLimits: number[];
  failPuts: boolean;
  failUpdates: boolean;
}

function queueHarness(
  configure: (harness: QueueHarness) => void = () => {},
): QueueHarness {
  const harness: QueueHarness = {
    entries: [],
    puts: [],
    updates: [],
    listLimits: [],
    failPuts: false,
    failUpdates: false,
    store: {
      put: async () => {},
      update: async () => {},
      list: async () => [],
    },
  };

  harness.store = {
    put: async (entry) => {
      if (harness.failPuts) throw new Error("queue put failed for Ana Pérez");
      harness.puts.push({ ...entry });
    },
    update: async (runId, patch) => {
      if (harness.failUpdates) throw new Error("queue update failed for Ana Pérez");
      harness.updates.push({ runId, patch: { ...patch } });
    },
    list: async (limit = 50) => {
      harness.listLimits.push(limit);
      return harness.entries.map((entry) => ({ ...entry }));
    },
  };

  configure(harness);
  return harness;
}

const FORM: FormValues = {
  modalidad: "domicilio",
  zipCode: "1901",
  province: "Buenos Aires",
  city: "La Plata",
  neighborhood: "Centro",
  address: "Calle 1",
  number: "123",
  complement: "",
  name: "Ana",
  lastName: "Pérez",
  height: "10",
  width: "20",
  depth: "30",
  weight: "500",
  declaredValue: "",
};

function existingRun(overrides: Partial<ExistingRun> = {}): ExistingRun {
  return {
    runId: RUN_ID,
    recordedAt: "2026-02-01T00:00:00.000Z",
    messageHash: messageFingerprint(MESSAGE),
    approvalHash: "b".repeat(64),
    confirmationToken: "",
    outcome: null,
    ...overrides,
  };
}

interface StoreHarness {
  store: RunStore;
  records: ExistingRun[];
  documents: RunRecordDocument[];
  outcomes: RunOutcomeRecord[];
  attempts: number;
}

function storeHarness(
  configure: (harness: StoreHarness) => void = () => {},
): StoreHarness {
  const harness = {
    records: [] as ExistingRun[],
    documents: [] as RunRecordDocument[],
    outcomes: [] as RunOutcomeRecord[],
    attempts: 0,
  } as StoreHarness;

  harness.store = {
    loadAll: async () => harness.records.map((record) => ({ ...record })),
    writeAttempt: async () => {
      harness.attempts += 1;
      return `fake:${RUN_ID}`;
    },
    writeOutcome: async (outcome) => {
      harness.outcomes.push(outcome);
      const target = harness.records.find((record) => record.runId === outcome.runId);
      if (target !== undefined) {
        target.outcome = {
          status: outcome.status,
          finishedAt: outcome.finishedAt,
          shipmentId: outcome.shipmentId,
        };
      }
      return `fake:${outcome.runId} (outcome)`;
    },
    describe: (runId) => ({
      record: `fake:${runId}`,
      outcome: `fake:${runId} (outcome)`,
    }),
    listDocuments: async () => harness.documents,
  };

  configure(harness);
  return harness;
}

function jsonRequest(path: string, method: string, body: unknown): Request {
  return new Request(`http://dashboard.local${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function appWith(
  harness: StoreHarness,
  sqs: AwsSender = { send: async () => ({}) },
  s3: AwsSender = { send: async () => ({}) },
  queueStore: QueueStore = NOOP_QUEUE_STORE,
) {
  return createApi({
    runStore: harness.store,
    sqs,
    s3,
    queueStore,
    queueUrl: "https://sqs.us-east-2.amazonaws.com/123456789012/mdl-shipments",
    sessionBucket: BUCKET,
    sessionKey: SESSION_KEY,
    now: () => Date.parse("2026-02-01T00:00:00.000Z"),
    createRunId: () => RUN_ID,
  });
}

async function enqueue(app: ReturnType<typeof createApi>) {
  return app.request(
    jsonRequest("/api/shipments", "POST", {
      message: MESSAGE,
      form: FORM,
      modality: "domicilio",
    }),
  );
}

// ------------------------------------------------------------------- enqueue

test("enqueue validates the form, hashes with the shared logic, and sends SQS", async () => {
  const harness = storeHarness();
  const sent: unknown[] = [];
  const sqs: AwsSender = {
    send: async (command) => {
      sent.push(command);
      return {};
    },
  };
  const app = appWith(harness, sqs);

  const response = await enqueue(app);
  assert.equal(response.status, 202);
  const body = (await response.json()) as { status: string; state: string; runId: string };
  assert.deepEqual(body, { status: "enqueued", state: "enqueued", runId: RUN_ID });

  assert.equal(harness.attempts, 0, "the API must not write the pre-click attempt");
  assert.equal(sent.length, 1);
  assert.ok(sent[0] instanceof SendMessageCommand);

  const built = requestFromForm(FORM);
  assert.equal(built.ok, true);
  if (!built.ok) return;

  const input = (sent[0] as SendMessageCommand).input;
  assert.equal(
    input.QueueUrl,
    "https://sqs.us-east-2.amazonaws.com/123456789012/mdl-shipments",
  );
  const queued = JSON.parse(String(input.MessageBody)) as Record<string, unknown>;
  assert.equal(queued["runId"], RUN_ID);
  assert.equal(queued["messageHash"], messageFingerprint(MESSAGE));
  assert.equal(queued["approvalHash"], computeAnyApprovalHash(built.value));
  assert.equal(queued["modality"], "domicilio");
  assert.deepEqual(queued["form"], { ...FORM, modalidad: "domicilio" });
});

test("enqueue writes the queue entry before sending SQS", async () => {
  const harness = storeHarness();
  const queue = queueHarness();
  const order: string[] = [];
  const put = queue.store.put;
  queue.store.put = async (entry) => {
    order.push("queue");
    await put(entry);
  };
  const sqs: AwsSender = {
    send: async () => {
      order.push("sqs");
      return {};
    },
  };
  const app = appWith(harness, sqs, undefined, queue.store);

  const response = await enqueue(app);

  assert.equal(response.status, 202);
  assert.deepEqual(order, ["queue", "sqs"]);
  assert.equal(queue.puts.length, 1);
  assert.deepEqual(queue.puts[0], {
    runId: RUN_ID,
    status: "enqueued",
    modality: "domicilio",
    createdAt: "2026-02-01T00:00:00.000Z",
    updatedAt: "2026-02-01T00:00:00.000Z",
    shipmentId: null,
    detail: null,
  });
});

test("an SQS failure marks the queue entry error without changing the response", async () => {
  const harness = storeHarness();
  const queue = queueHarness();
  const app = appWith(
    harness,
    {
      send: async () => {
        throw new Error("SQS unavailable for Ana Pérez");
      },
    },
    undefined,
    queue.store,
  );

  const response = await enqueue(app);

  assert.equal(response.status, 500);
  const body = (await response.json()) as { status: string };
  assert.equal(body.status, "failed");
  assert.equal(queue.puts.length, 1);
  assert.deepEqual(queue.updates, [
    { runId: RUN_ID, patch: { status: "error", detail: "SQS send failed" } },
  ]);
  assert.equal(JSON.stringify(queue.updates).includes("Ana Pérez"), false);
});

test("queue write failures never block the enqueue or change its response", async () => {
  const logged: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args);
  };

  try {
    const harness = storeHarness();
    const queue = queueHarness((current) => {
      current.failPuts = true;
    });
    let sends = 0;
    const app = appWith(
      harness,
      {
        send: async () => {
          sends += 1;
          return {};
        },
      },
      undefined,
      queue.store,
    );

    const response = await enqueue(app);

    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), {
      status: "enqueued",
      state: "enqueued",
      runId: RUN_ID,
    });
    assert.equal(sends, 1);
    assert.equal(queue.puts.length, 0);
    assert.equal(JSON.stringify(logged).includes("Ana Pérez"), false);
  } finally {
    console.error = originalError;
  }
});

test("a queue update failure cannot change the SQS failure path", async () => {
  const harness = storeHarness();
  const queue = queueHarness((current) => {
    current.failUpdates = true;
  });
  const app = appWith(
    harness,
    {
      send: async () => {
        throw new Error("SQS unavailable");
      },
    },
    undefined,
    queue.store,
  );

  const response = await enqueue(app);

  assert.equal(response.status, 500);
  const body = (await response.json()) as { status: string };
  assert.equal(body.status, "failed");
  assert.equal(queue.puts.length, 1, "the enqueued attempt is still written first");
  assert.equal(queue.updates.length, 0);
});

test("enqueue rejects an invalid form with the form's field errors", async () => {
  const harness = storeHarness();
  let sends = 0;
  const app = appWith(harness, {
    send: async () => {
      sends += 1;
      return {};
    },
  });

  const response = await app.request(
    jsonRequest("/api/shipments", "POST", {
      message: MESSAGE,
      form: { ...FORM, province: "", city: "" },
      modality: "domicilio",
    }),
  );
  assert.equal(response.status, 400);
  const body = (await response.json()) as {
    status: string;
    errors: { field: string; message: string }[];
  };
  assert.equal(body.status, "invalid-form");
  assert.ok(body.errors.some((issue) => issue.field === "province"));
  assert.ok(body.errors.some((issue) => issue.field === "city"));
  assert.equal(sends, 0);
  assert.equal(harness.attempts, 0);
});

test("enqueue rejects an over-limit value with the field and message, before the queue and SQS", async () => {
  const harness = storeHarness();
  const queue = queueHarness();
  let sends = 0;
  const app = appWith(
    harness,
    {
      send: async () => {
        sends += 1;
        return {};
      },
    },
    undefined,
    queue.store,
  );

  const response = await app.request(
    jsonRequest("/api/shipments", "POST", {
      message: MESSAGE,
      form: { ...FORM, address: "a".repeat(101) },
      modality: "domicilio",
    }),
  );
  assert.equal(response.status, 400);
  const body = (await response.json()) as {
    status: string;
    errors: { field: string; message: string }[];
  };
  assert.equal(body.status, "invalid-form");
  assert.deepEqual(body.errors, [
    { field: "address", message: "«Calle»: máximo 100 caracteres (tiene 101)" },
  ]);
  assert.equal(sends, 0);
  assert.equal(queue.puts.length, 0);
  assert.equal(harness.attempts, 0);

  // Exactly at the limit is accepted.
  const ok = await app.request(
    jsonRequest("/api/shipments", "POST", {
      message: MESSAGE,
      form: { ...FORM, address: "a".repeat(100) },
      modality: "domicilio",
    }),
  );
  assert.equal(ok.status, 202);
});

test("an unresolved run for the same message is a 409 and is not enqueued", async () => {
  const harness = storeHarness((current) => {
    current.records.push(existingRun());
  });
  let sends = 0;
  const app = appWith(harness, {
    send: async () => {
      sends += 1;
      return {};
    },
  });

  const response = await enqueue(app);
  assert.equal(response.status, 409);
  const body = (await response.json()) as { status: string; reason: string };
  assert.equal(body.status, "refused");
  assert.match(body.reason, /unresolved/);
  assert.equal(sends, 0);
  assert.equal(harness.attempts, 0);
});

// ------------------------------------------------------------------- queue

function queueEntry(overrides: Partial<QueueEntry> = {}): QueueEntry {
  return {
    runId: RUN_ID,
    status: "enqueued",
    modality: "domicilio",
    createdAt: "2026-02-01T00:00:00.000Z",
    updatedAt: "2026-02-01T00:00:00.000Z",
    shipmentId: null,
    detail: null,
    ...overrides,
  };
}

test("queue returns the store entries newest-first projection", async () => {
  const harness = storeHarness();
  const queue = queueHarness((current) => {
    current.entries.push(
      queueEntry({ runId: "run-old", status: "created", shipmentId: "#EM1" }),
      queueEntry({ runId: "run-new", status: "running", createdAt: "2026-02-01T00:00:02.000Z", updatedAt: "2026-02-01T00:00:02.000Z" }),
    );
  });
  const app = appWith(harness, undefined, undefined, queue.store);

  const response = await app.request("http://dashboard.local/api/queue");

  assert.equal(response.status, 200);
  const body = (await response.json()) as { entries: QueueEntry[] };
  assert.deepEqual(body, { entries: [queue.entries[1]!, queue.entries[0]!] });
  assert.deepEqual(queue.listLimits, [50]);
});

async function withQueueTable(
  value: string | undefined,
  run: () => void | Promise<void>,
): Promise<void> {
  const previous = process.env.MDL_QUEUE_TABLE;
  if (value === undefined) delete process.env.MDL_QUEUE_TABLE;
  else process.env.MDL_QUEUE_TABLE = value;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.MDL_QUEUE_TABLE;
    else process.env.MDL_QUEUE_TABLE = previous;
  }
}

test("queue resolves its table from MDL_QUEUE_TABLE with the production fallback", async () => {
  const cases: { configured: string | undefined; expected: string }[] = [
    { configured: undefined, expected: "mdl-dashboard-queue" },
    { configured: "", expected: "mdl-dashboard-queue" },
    { configured: "   ", expected: "mdl-dashboard-queue" },
    { configured: "custom-queue-table", expected: "custom-queue-table" },
  ];

  for (const { configured, expected } of cases) {
    await withQueueTable(configured, async () => {
      const harness = storeHarness();
      const probe = queueTableProbe();
      const app = createApi({
        runStore: harness.store,
        dynamo: probe.client,
        sqs: { send: async () => ({}) },
        s3: { send: async () => ({}) },
        queueUrl: "https://sqs.us-east-2.amazonaws.com/123456789012/mdl-shipments",
        sessionBucket: BUCKET,
        sessionKey: SESSION_KEY,
        now: () => Date.parse("2026-02-01T00:00:00.000Z"),
        createRunId: () => RUN_ID,
      });

      const response = await app.request("http://dashboard.local/api/queue");

      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { entries: [] });
      assert.equal(probe.commands.length, 1);
      const command = probe.commands[0] as { input?: { TableName?: string } };
      assert.equal(command.input?.TableName, expected);
    });
  }
});

test("an injected queue store wins over the MDL_QUEUE_TABLE fallback", async () => {
  await withQueueTable(undefined, async () => {
    const harness = storeHarness();
    const queue = queueHarness((current) => {
      current.entries.push(queueEntry({ runId: "run-injected" }));
    });
    const app = appWith(harness, undefined, undefined, queue.store);

    const response = await app.request("http://dashboard.local/api/queue");

    assert.equal(response.status, 200);
    const body = (await response.json()) as { entries: QueueEntry[] };
    assert.deepEqual(body.entries.map((entry) => entry.runId), ["run-injected"]);
    assert.deepEqual(queue.listLimits, [50]);
  });
});

test("queue is an empty 200 response for an explicitly disabled store", async () => {
  await withQueueTable(undefined, async () => {
    const harness = storeHarness();
    const app = createApi({
      runStore: harness.store,
      queueStore: null,
      sqs: { send: async () => ({}) },
      s3: { send: async () => ({}) },
      queueUrl: "https://sqs.us-east-2.amazonaws.com/123456789012/mdl-shipments",
      sessionBucket: BUCKET,
      sessionKey: SESSION_KEY,
      now: () => Date.parse("2026-02-01T00:00:00.000Z"),
      createRunId: () => RUN_ID,
    });

    const response = await app.request("http://dashboard.local/api/queue");

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { entries: [] });
  });
});

// --------------------------------------------------------------------- runs

test("runs returns only the safe row projection and counts", async () => {
  const harness = storeHarness((current) => {
    current.documents.push({
      runId: RUN_ID,
      attempt: {
        runId: RUN_ID,
        recordedAt: "2026-02-01T00:00:00.000Z",
        messageHash: "a".repeat(64),
        approvalHash: "b".repeat(64),
        status: "attempted-unresolved",
        payload: {
          customer: { name: "NOMBRE SECRETO", lastName: "APELLIDO SECRETO" },
          address: { address: "CALLE SECRETA 123", city: "CIUDAD SECRETA" },
        },
      },
      outcome: {
        runId: RUN_ID,
        status: "created",
        finishedAt: "2026-02-01T00:00:05.000Z",
        shipmentId: "#EM1053",
        durationMs: 1250,
        costShown: {
          summaryModality: "Andreani — $ 8.500",
          detailShipmentData: "Costo $ 8.500",
        },
      },
      problems: [],
    });
  });
  const app = appWith(harness);

  const response = await app.request("http://dashboard.local/api/runs");
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    rows: Record<string, unknown>[];
    counts: Record<string, number>;
  };
  assert.deepEqual(body.counts, {
    total: 1,
    unresolved: 0,
    created: 1,
    unknown: 0,
    notCreated: 0,
  });

  const row = body.rows[0];
  assert.ok(row);
  assert.deepEqual(Object.keys(row).sort(), [
    "durationMs",
    "problems",
    "quote",
    "recordedAt",
    "runId",
    "shipmentId",
    "state",
    "unresolved",
  ]);
  assert.equal(row["shipmentId"], "#EM1053");
  assert.equal(row["durationMs"], 1250);
  assert.equal(row["quote"], "Costo $ 8.500");
  assert.equal(row["unresolved"], false);

  const serialized = JSON.stringify(body);
  assert.equal(serialized.includes("payload"), false);
  assert.equal(serialized.includes("NOMBRE SECRETO"), false);
  assert.equal(serialized.includes("APELLIDO SECRETO"), false);
  assert.equal(serialized.includes("CALLE SECRETA"), false);
  assert.equal(serialized.includes("CIUDAD SECRETA"), false);
});

// ------------------------------------------------------------------ resolve

test("resolve writes a human outcome and refuses a second resolution", async () => {
  const harness = storeHarness((current) => {
    current.records.push(existingRun());
  });
  const app = appWith(harness);

  const invalid = await app.request(
    jsonRequest("/api/runs/resolve", "POST", { runId: RUN_ID, status: "created" }),
  );
  assert.equal(invalid.status, 400);
  assert.equal(harness.outcomes.length, 0);

  const response = await app.request(
    jsonRequest("/api/runs/resolve", "POST", {
      runId: RUN_ID,
      status: "created",
      shipmentId: "  #EM42  ",
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(harness.outcomes.length, 1);
  const written = harness.outcomes[0];
  assert.ok(written);
  assert.equal(written.runId, RUN_ID);
  assert.equal(written.status, "created");
  assert.equal(written.shipmentId, "#EM42");
  assert.equal(written.recordedBy, "human");

  const second = await app.request(
    jsonRequest("/api/runs/resolve", "POST", { runId: RUN_ID, status: "not-created" }),
  );
  assert.equal(second.status, 409);
  const body = (await second.json()) as { status: string; reason: string };
  assert.equal(body.status, "already-resolved");
  assert.match(body.reason, /already resolved/);
  assert.equal(harness.outcomes.length, 1, "the first human outcome is never rewritten");
});

// ------------------------------------------------------------------ session

test("session GET returns only the admn_session expiry and location", async () => {
  const storageState = {
    cookies: [
      {
        name: "admn_session",
        value: "SECRET_SESSION_VALUE",
        domain: "example.test",
        expires: 1_893_456_000,
      },
      { name: "other", value: "OTHER_SECRET_VALUE", expires: 1_893_456_001 },
    ],
    origins: [{ origin: "https://example.test", localStorage: [{ value: "ORIGIN_SECRET" }] }],
  };

  let commandSeen: unknown;
  const s3: AwsSender = {
    send: async (command) => {
      commandSeen = command;
      return {
        Body: {
          transformToString: async () => JSON.stringify(storageState),
        },
      };
    },
  };
  const app = appWith(storeHarness(), { send: async () => ({}) }, s3);

  const response = await app.request("http://dashboard.local/api/session");
  assert.equal(response.status, 200);
  const body = (await response.json()) as Record<string, unknown>;
  assert.deepEqual(body, {
    bucket: BUCKET,
    key: SESSION_KEY,
    expiresAt: 1_893_456_000,
  });
  assert.ok(commandSeen instanceof GetObjectCommand);
  assert.deepEqual((commandSeen as GetObjectCommand).input, {
    Bucket: BUCKET,
    Key: SESSION_KEY,
  });

  const serialized = JSON.stringify(body);
  assert.equal(serialized.includes("SECRET_SESSION_VALUE"), false);
  assert.equal(serialized.includes("OTHER_SECRET_VALUE"), false);
  assert.equal(serialized.includes("ORIGIN_SECRET"), false);
});

test("session PUT rejects a malformed storageState without writing S3", async () => {
  let writes = 0;
  const s3: AwsSender = {
    send: async () => {
      writes += 1;
      return {};
    },
  };
  const app = appWith(storeHarness(), { send: async () => ({}) }, s3);

  const response = await app.request(
    jsonRequest("/api/session", "PUT", { cookies: "not-an-array" }),
  );
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /cookies array/);
  assert.equal(writes, 0);
});

test("session PUT writes valid JSON with server-side encryption", async () => {
  let commandSeen: unknown;
  const s3: AwsSender = {
    send: async (command) => {
      commandSeen = command;
      return {};
    },
  };
  const app = appWith(storeHarness(), { send: async () => ({}) }, s3);
  const storageState = { cookies: [{ name: "admn_session", value: "secret" }] };

  const response = await app.request(
    jsonRequest("/api/session", "PUT", storageState),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.ok(commandSeen instanceof PutObjectCommand);
  const input = (commandSeen as PutObjectCommand).input;
  assert.equal(input.Bucket, BUCKET);
  assert.equal(input.Key, SESSION_KEY);
  assert.equal(input.ServerSideEncryption, "AES256");
  assert.deepEqual(JSON.parse(String(input.Body)), storageState);
});

// --------------------------------------------------------------------- auth

async function withAuthUrl(
  value: string | undefined,
  run: () => void | Promise<void>,
): Promise<void> {
  const previous = process.env.AUTH_URL;
  if (value === undefined) delete process.env.AUTH_URL;
  else process.env.AUTH_URL = value;

  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.AUTH_URL;
    else process.env.AUTH_URL = previous;
  }
}

test("unauthenticated pages redirect to AUTH_URL and preserve the requested path", async () => {
  await withAuthUrl("https://dashboard.example", async () => {
    const response = await authorized({
      auth: null,
      request: new NextRequest("http://localhost:3000/runs?status=open"),
    });

    assert.ok(response instanceof Response);
    assert.equal(response.status, 307);
    const location = response.headers.get("location");
    assert.ok(location);
    const signIn = new URL(location);
    assert.equal(signIn.origin, "https://dashboard.example");
    assert.equal(signIn.pathname, "/signin");
    assert.deepEqual([...signIn.searchParams.keys()], ["callbackUrl"]);
    assert.equal(
      signIn.searchParams.get("callbackUrl"),
      "https://dashboard.example/runs?status=open",
    );
  });
});

test("AUTH_URL ignores hostile forwarded hosts in the sign-in callback", async () => {
  await withAuthUrl("https://dashboard.example", async () => {
    const response = await authorized({
      auth: null,
      request: new NextRequest("http://localhost:3000/shipments/new?draft=1", {
        headers: {
          "x-forwarded-proto": "https",
          "x-forwarded-host": "evil.example",
        },
      }),
    });

    assert.ok(response instanceof Response);
    const location = response.headers.get("location");
    assert.ok(location);
    const signIn = new URL(location);
    assert.equal(signIn.origin, "https://dashboard.example");
    assert.equal(
      signIn.searchParams.get("callbackUrl"),
      "https://dashboard.example/shipments/new?draft=1",
    );
  });
});

test("the callback stays on the public origin even for a scheme-relative path", async () => {
  await withAuthUrl("https://dashboard.example", async () => {
    const response = await authorized({
      auth: null,
      request: new NextRequest("http://localhost:3000//evil.example/phish"),
    });

    assert.ok(response instanceof Response);
    const location = response.headers.get("location");
    assert.ok(location);
    const callback = new URL(new URL(location).searchParams.get("callbackUrl")!);
    assert.equal(callback.origin, "https://dashboard.example");
    assert.equal(callback.pathname, "//evil.example/phish");
  });
});

test("forwarded headers provide the origin fallback and API routes stay JSON 401", async () => {
  await withAuthUrl(undefined, async () => {
    const page = await authorized({
      auth: null,
      request: new NextRequest("http://localhost:3000/runs", {
        headers: {
          "x-forwarded-proto": "https",
          "x-forwarded-host": "forwarded.example",
        },
      }),
    });
    assert.ok(page instanceof Response);
    const location = page.headers.get("location");
    assert.ok(location);
    assert.equal(new URL(location).origin, "https://forwarded.example");

    const api = await authorized({
      auth: null,
      request: new NextRequest("http://localhost:3000/api/runs?status=open"),
    });
    assert.ok(api instanceof Response);
    assert.equal(api.status, 401);
    assert.deepEqual(await api.json(), { error: "unauthorized" });
    assert.equal(api.headers.get("location"), null);
  });
});

test("authenticated pages and Auth.js endpoints remain authorized", async () => {
  const page = await authorized({
    auth: { user: { name: "Ana" }, expires: "2026-02-01T00:00:00.000Z" },
    request: new NextRequest("http://localhost:3000/runs"),
  });
  assert.equal(page, true);

  const authEndpoint = await authorized({
    auth: null,
    request: new NextRequest("http://localhost:3000/api/auth/session"),
  });
  assert.equal(authEndpoint, true);
});

test("the catch-all returns 401 before app.fetch for unauthenticated API routes", async () => {
  let fetches = 0;
  const deps = {
    auth: async () => null,
    fetchApi: () => {
      fetches += 1;
      return new Response("should not be reached");
    },
  };

  const runs = await handleApiRequest(new Request("http://dashboard.local/api/runs"), deps);
  assert.equal(runs.status, 401);
  assert.deepEqual(await runs.json(), { error: "unauthorized" });

  const shipments = await handleApiRequest(
    new Request("http://dashboard.local/api/shipments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: MESSAGE }),
    }),
    deps,
  );
  assert.equal(shipments.status, 401);
  assert.deepEqual(await shipments.json(), { error: "unauthorized" });
  assert.equal(fetches, 0, "app.fetch must not run without a session");
});

test("Auth.js routes stay public while the guard fails closed on auth errors", async () => {
  assert.equal(isAuthApiPath("/api/auth"), true);
  assert.equal(isAuthApiPath("/api/auth/session"), true);
  assert.equal(isAuthApiPath("/api/auth/callback/cognito"), true);
  assert.equal(isAuthApiPath("/api/auth-extra"), false);

  const publicAuth = await handleApiRequest(
    new Request("http://dashboard.local/api/auth/session"),
    {
      auth: async () => null,
      fetchApi: () => Response.json({ ok: true }),
    },
  );
  assert.equal(publicAuth.status, 200);
  assert.deepEqual(await publicAuth.json(), { ok: true });

  const failedAuth = await handleApiRequest(
    new Request("http://dashboard.local/api/runs"),
    {
      auth: async () => {
        throw new Error("auth configuration missing");
      },
      fetchApi: () => new Response("should not be reached"),
    },
  );
  assert.equal(failedAuth.status, 401);
});

const WARNING_SAMPLE = [
  "MDL - Datos de envío",
  "",
  "Destino",
  "Provincia: Ciudad Autónoma de Buenos Aires (CABA)",
  "Código postal: 1901",
  "Ciudad: Villa Ejemplo",
  "Calle: Calle Falsa",
  "Número: 742",
  "Barrio: Centro",
  "",
  "Datos del destinatario",
  "Nombre completo: juan perez",
].join("\n");

test("every warning code the parser can emit has a Spanish message", () => {
  const parsed = parseMessage(WARNING_SAMPLE);
  assert.ok(parsed.ok);
  assert.ok(parsed.warnings.length > 0);
  for (const warning of parsed.warnings) {
    assert.ok(warning.code in WARNING_MESSAGES_ES, warning.code);
    assert.doesNotMatch(warningMessageEs(warning), /Hay un dato para revisar/);
  }
  for (const code of Object.keys(WARNING_MESSAGES_ES)) {
    const text = warningMessageEs({ code, message: "x" });
    assert.doesNotMatch(text, /Hay un dato para revisar/, code);
  }
});

test("neighborhood differing from city is explained in Spanish", () => {
  const parsed = parseMessage(WARNING_SAMPLE);
  assert.ok(parsed.ok);
  assert.equal(
    warningMessageEs(parsed.warnings[0]!),
    "El barrio («Centro») es distinto de la ciudad («Villa Ejemplo»). Se usó el barrio que escribió la clienta: revisá que los dos datos estén bien.",
  );
});

test("an unknown warning code falls back to a generic Spanish sentence", () => {
  assert.equal(
    warningMessageEs({ code: "future-code", message: "Something odd" }),
    "Hay un dato para revisar: Something odd",
  );
});
