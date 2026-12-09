import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { randomUUID } from "node:crypto";

import { Hono, type Context } from "hono";

import {
  DUPLICATE_WINDOW_DISABLED,
  GateRefused,
  assertNoBlockingPriorAttempt,
  computeAnyApprovalHash,
  messageFingerprint,
} from "../../../src/cli/gates";
import { dynamoRunStore } from "../../../src/cli/dynamoRunStore";
import {
  createQueueStore,
  QUEUE_LIST_MAX,
  type QueueEntryPatch,
  type QueueStore,
} from "../../../src/cli/queueStore";
import { QUEUE_STATUS, type QueueEntry } from "../../../src/core/queue";
import type { RunOutcomeRecord } from "../../../src/cli/runRecord";
import type { RunRecordDocument, RunStore } from "../../../src/cli/runStore";
import { requestFromForm } from "../../../src/ui/form";
import type { RunRow, RunsResponse } from "../types";
import {
  createSessionLogin,
  SessionLoginError,
  type SessionLogin,
} from "./session-login";

/** The small structural surface of an AWS client the handlers need. */
export interface AwsSender {
  send(command: unknown): Promise<unknown>;
}

export interface ApiDependencies {
  /** Injectable for offline tests; defaults to the DynamoDB-backed store. */
  runStore?: RunStore;
  /** Injectable fake AWS clients. The `*Client` aliases keep the seam readable. */
  sqs?: AwsSender;
  s3?: AwsSender;
  dynamo?: DynamoDBDocumentClient;
  sqsClient?: AwsSender;
  s3Client?: AwsSender;
  dynamoClient?: DynamoDBDocumentClient;
  region?: string;
  tableName?: string;
  queueUrl?: string;
  sessionBucket?: string;
  sessionKey?: string;
  /** Injectable session-renewal service; defaults to the AgentCore live view. */
  sessionLogin?: SessionLogin;
  /**
   * Dashboard queue-status read model. Defaults to MDL_QUEUE_TABLE when set
   * and to the production table otherwise; an injected store wins and an
   * explicit null disables it.
   */
  queueStore?: QueueStore | null;
  now?: () => number;
  createRunId?: () => string;
}

type ResolveKind = "invalid" | "not-found" | "already-resolved" | "failed";

type ResolveResult =
  | { ok: true; outcome: RunOutcomeRecord }
  | { ok: false; kind: ResolveKind; reason: string };

const DEFAULT_REGION = "us-east-2";
const DEFAULT_TABLE = "mdl-shipment-attempts";
const DEFAULT_SESSION_KEY = "storage-state.json";
const SESSION_COOKIE_NAME = "admn_session";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(source: Record<string, unknown> | null, key: string): string | null {
  if (source === null) return null;
  const value = source[key];
  return typeof value === "string" ? value : null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Queue failures are observability only: log no payload or recipient data. */
function safeErrorName(error: unknown): string {
  if (error instanceof Error && error.name !== "") return error.name;
  if (isRecord(error) && typeof error["name"] === "string" && error["name"] !== "") {
    return error["name"];
  }
  return "Error";
}

async function queueWriteBestEffort(
  scope: string,
  runId: string,
  write: () => Promise<void>,
): Promise<void> {
  try {
    await write();
  } catch (error) {
    console.error(scope, { runId, error: safeErrorName(error) });
  }
}

/**
 * The diagnostic shape for a caught error: its message and, when the error
 * carries one, its `details` array. Only these fields are logged; request
 * bodies, storageState and record contents must stay out of the logs.
 */
function logCaughtError(scope: string, error: unknown): void {
  let message: string;
  if (error instanceof Error) {
    message = error.message;
  } else if (isRecord(error) && typeof error["message"] === "string") {
    message = error["message"];
  } else {
    message = String(error);
  }

  const details = isRecord(error) ? error["details"] : undefined;
  console.error(scope, {
    message,
    ...(Array.isArray(details) ? { details: [...details] } : {}),
  });
}

function safeDuration(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * The price/quote text is the only part of the outcome the table needs. Raw
 * payloads, recipient fields, session material and report bodies stay server-side.
 */
function quoteOf(outcome: Record<string, unknown> | null): string | null {
  if (outcome === null) return null;

  const direct = outcome["quote"];
  if (typeof direct === "string" && direct.trim() !== "") return direct;
  if (typeof direct === "number" && Number.isFinite(direct)) return String(direct);

  const cost = outcome["costShown"];
  if (!isRecord(cost)) return null;
  for (const key of ["detailShipmentData", "summaryModality"] as const) {
    const value = cost[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return null;
}

/** Projects one raw store document into the closed, non-PII row shape. */
function rowOf(document: RunRecordDocument): RunRow {
  const attempt = document.attempt;
  const outcome = document.outcome;
  const outcomeStatus = textOf(outcome, "status");
  const state =
    outcomeStatus ??
    textOf(attempt, "status") ??
    (attempt === null ? "unknown" : "attempted-unresolved");
  const unresolved =
    outcome === null || outcomeStatus === null || outcomeStatus === "unknown";

  return {
    runId: document.runId,
    recordedAt: textOf(attempt, "recordedAt"),
    state,
    shipmentId: textOf(outcome, "shipmentId"),
    durationMs: safeDuration(outcome?.["durationMs"]),
    quote: quoteOf(outcome),
    unresolved,
    problems: [...document.problems],
  };
}

function compareRows(left: RunRow, right: RunRow): number {
  const leftKey = left.recordedAt ?? left.runId;
  const rightKey = right.recordedAt ?? right.runId;
  return rightKey.localeCompare(leftKey);
}

function runsResponse(documents: readonly RunRecordDocument[]): RunsResponse {
  const rows = documents.map(rowOf).sort(compareRows);
  return {
    rows,
    counts: {
      total: rows.length,
      unresolved: rows.filter((row) => row.unresolved).length,
      created: rows.filter((row) => row.state === "created").length,
      unknown: rows.filter((row) => row.state === "unknown").length,
      notCreated: rows.filter((row) => row.state === "not-created").length,
    },
  };
}

function expiryOfStorageState(value: unknown): number | null {
  if (!isRecord(value) || !Array.isArray(value["cookies"])) return null;
  for (const cookie of value["cookies"]) {
    if (!isRecord(cookie) || cookie["name"] !== SESSION_COOKIE_NAME) continue;
    const expires = cookie["expires"];
    if (typeof expires !== "number" || !Number.isFinite(expires) || expires <= 0) {
      return null;
    }
    return expires;
  }
  return null;
}

async function readJsonBody(c: Context): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    return { ok: true, value: await c.req.json() };
  } catch {
    return { ok: false };
  }
}

function formObject(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

// -------------------------------------------------------------------------
// Human resolution
//
// These are the same refusal rules and messages as `resolveRun` in
// src/ui/actions.ts. They live here because importing that module would pull the
// Playwright executor into the dashboard's server bundle. The durable outcome
// still goes through the shared RunStore.
// -------------------------------------------------------------------------

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function usableRunId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    RUN_ID_PATTERN.test(value) &&
    !value.includes("..")
  );
}

function resolveRefusal(kind: ResolveKind, reason: string): ResolveResult {
  return { ok: false, kind, reason };
}

async function resolveHumanRun(
  input: unknown,
  store: RunStore,
  now: () => number,
): Promise<ResolveResult> {
  if (!isRecord(input)) {
    return resolveRefusal("invalid", "the body must be a JSON object");
  }

  const runId = input["runId"];
  if (!usableRunId(runId)) {
    return resolveRefusal(
      "invalid",
      "runId must be a non-empty string of at most 128 letters, digits, dots, dashes or underscores, with no path traversal",
    );
  }

  const status = input["status"];
  if (status !== "created" && status !== "not-created") {
    return resolveRefusal("invalid", 'status must be "created" or "not-created"');
  }

  const rawShipmentId = input["shipmentId"];
  let shipmentId: string | null = null;
  if (status === "created") {
    if (typeof rawShipmentId !== "string" || rawShipmentId.trim() === "") {
      return resolveRefusal(
        "invalid",
        "a created resolution needs the non-empty shipmentId that exists in the panel",
      );
    }
    shipmentId = rawShipmentId.trim();
  } else if (rawShipmentId !== undefined && rawShipmentId !== null && rawShipmentId !== "") {
    return resolveRefusal("invalid", "a not-created resolution takes no shipmentId");
  }

  let records;
  try {
    records = await store.loadAll();
  } catch (error) {
    return resolveRefusal("failed", `the run records could not be read: ${messageOf(error)}`);
  }

  const record = records.find((candidate) => candidate.runId === runId);
  if (record === undefined) {
    return resolveRefusal("not-found", `no run ${runId} exists`);
  }
  if (
    record.outcome !== null &&
    (record.outcome.status === "created" || record.outcome.status === "not-created")
  ) {
    return resolveRefusal(
      "already-resolved",
      `run ${runId} is already resolved as ${record.outcome.status}; a second resolution is refused`,
    );
  }

  const outcome: RunOutcomeRecord = {
    runId,
    finishedAt: new Date(now()).toISOString(),
    status,
    shipmentId,
    costShown: { summaryModality: null, detailShipmentData: null },
    buyButtonVisible: false,
    buyCardText: null,
    reconciliation: null,
    reportPath: "",
    recordedBy: "human",
  };

  try {
    await store.writeOutcome(outcome);
  } catch (error) {
    return resolveRefusal(
      "failed",
      `the human outcome could not be written: ${messageOf(error)}`,
    );
  }

  return { ok: true, outcome };
}

// -------------------------------------------------------------------------
// Hono app
// -------------------------------------------------------------------------

export function createApi(deps: ApiDependencies = {}): Hono {
  const region = deps.region ?? process.env.AWS_REGION ?? DEFAULT_REGION;
  const tableName = deps.tableName ?? process.env.MDL_RUN_STORE_TABLE ?? DEFAULT_TABLE;
  const queueUrl = deps.queueUrl ?? process.env.MDL_SHIPMENT_QUEUE_URL ?? "";
  const sessionBucket = deps.sessionBucket ?? process.env.MDL_SESSION_BUCKET ?? "";
  const sessionKey =
    deps.sessionKey ?? process.env.MDL_SESSION_KEY ?? DEFAULT_SESSION_KEY;
  const now = deps.now ?? Date.now;

  const injectedDynamo = deps.dynamo ?? deps.dynamoClient;
  const runStore =
    deps.runStore ??
    dynamoRunStore({
      tableName,
      region,
      ...(injectedDynamo === undefined ? {} : { client: injectedDynamo }),
    });

  const sqs: AwsSender =
    deps.sqs ?? deps.sqsClient ?? (new SQSClient({ region }) as unknown as AwsSender);
  const s3: AwsSender =
    deps.s3 ?? deps.s3Client ?? (new S3Client({ region }) as unknown as AwsSender);

  const configuredQueueTable = process.env.MDL_QUEUE_TABLE?.trim();
  const queueTableName =
    configuredQueueTable === undefined || configuredQueueTable === ""
      ? "mdl-dashboard-queue"
      : configuredQueueTable;
  let queueStore: QueueStore | null;
  if (deps.queueStore !== undefined) {
    // An injected store wins; an explicit null keeps the read model disabled.
    queueStore = deps.queueStore;
  } else {
    try {
      queueStore = createQueueStore({
        tableName: queueTableName,
        region,
        ...(injectedDynamo === undefined ? {} : { client: injectedDynamo }),
      });
    } catch (error) {
      // Constructing the optional read model must never take down the API.
      console.error("queue store init", { error: safeErrorName(error) });
      queueStore = null;
    }
  }

  const sessionLogin =
    deps.sessionLogin ??
    createSessionLogin({ s3, region, bucket: sessionBucket, sessionKey, now });

  const app = new Hono().basePath("/api");

  app.get("/queue", async (c) => {
    if (queueStore === null) return c.json({ entries: [] });

    let entries: QueueEntry[];
    try {
      const listed = await queueStore.list(QUEUE_LIST_MAX);
      entries = [...listed]
        .sort((left, right) => {
          const byCreatedAt = right.createdAt.localeCompare(left.createdAt);
          return byCreatedAt !== 0 ? byCreatedAt : right.runId.localeCompare(left.runId);
        })
        .slice(0, QUEUE_LIST_MAX);
    } catch (error) {
      // A missing/unreadable status table must not take down the dashboard.
      console.error("GET /api/queue", { error: safeErrorName(error) });
      return c.json({ entries: [] });
    }
    return c.json({ entries });
  });

  app.post("/shipments", async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) {
      return c.json({ status: "bad-request", reason: "the body must be valid JSON" }, 400);
    }
    if (!isRecord(parsed.value)) {
      return c.json({ status: "bad-request", reason: "the body must be a JSON object" }, 400);
    }

    const message = parsed.value["message"];
    if (typeof message !== "string" || message.trim() === "") {
      return c.json(
        { status: "invalid-form", error: "Missing message or form", errors: [] },
        400,
      );
    }

    const rawForm = formObject(parsed.value["form"]);
    if (rawForm === null) {
      return c.json(
        { status: "invalid-form", error: "Missing message or form", errors: [] },
        400,
      );
    }

    const rawModality = parsed.value["modality"];
    if (
      rawModality !== undefined &&
      rawModality !== "domicilio" &&
      rawModality !== "sucursal"
    ) {
      return c.json(
        {
          status: "invalid-form",
          error: "Invalid shipment form",
          errors: [
            {
              field: "modalidad",
              message: '"Modalidad" debe ser "domicilio" o "sucursal"',
            },
          ],
        },
        400,
      );
    }

    // The top-level modality mirrors the request contract. Writing it into the
    // form makes validation and the queued form the same payload.
    const form: Record<string, unknown> = {
      ...rawForm,
      ...(rawModality === undefined ? {} : { modalidad: rawModality }),
    };

    const built = requestFromForm(form);
    if (!built.ok) {
      return c.json(
        { status: "invalid-form", error: "Invalid shipment form", errors: built.errors },
        400,
      );
    }

    const request = built.value;
    const approvalHash = computeAnyApprovalHash(request);
    const messageHash = messageFingerprint(message);

    try {
      const records = await runStore.loadAll();
      assertNoBlockingPriorAttempt(records, messageHash, DUPLICATE_WINDOW_DISABLED);
    } catch (error) {
      logCaughtError("POST /api/shipments", error);
      if (error instanceof GateRefused) {
        return c.json(
          {
            status: "refused",
            reason: error.message,
            details: [...error.details],
          },
          409,
        );
      }
      return c.json(
        { status: "failed", reason: `the run records could not be read: ${messageOf(error)}` },
        500,
      );
    }

    if (queueUrl === "") {
      return c.json(
        { status: "failed", reason: "MDL_SHIPMENT_QUEUE_URL is not configured" },
        500,
      );
    }

    const generatedAt = now();
    const runId = deps.createRunId?.() ?? `${new Date(generatedAt).toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 12)}`;
    const queuedForm = { ...form, modalidad: request.modality };
    const queuedAt = new Date(generatedAt).toISOString();

    // The queue is a best-effort read model: this write must never prevent the
    // SQS send, and its failure is logged without the message or recipient.
    if (queueStore !== null) {
      const entry: QueueEntry = {
        runId,
        status: QUEUE_STATUS.ENQUEUED,
        modality: request.modality,
        createdAt: queuedAt,
        updatedAt: queuedAt,
        shipmentId: null,
        detail: null,
      };
      await queueWriteBestEffort("POST /api/shipments queue", runId, () =>
        queueStore.put(entry),
      );
    }

    try {
      await sqs.send(
        new SendMessageCommand({
          QueueUrl: queueUrl,
          MessageBody: JSON.stringify({
            runId,
            messageHash,
            message,
            form: queuedForm,
            modality: request.modality,
            approvalHash,
          }),
        }),
      );
    } catch (error) {
      if (queueStore !== null) {
        const patch: QueueEntryPatch = {
          status: QUEUE_STATUS.ERROR,
          detail: "SQS send failed",
        };
        await queueWriteBestEffort("POST /api/shipments queue", runId, () =>
          queueStore.update(runId, patch),
        );
      }
      logCaughtError("POST /api/shipments enqueue", error);
      return c.json(
        { status: "failed", reason: `the shipment could not be enqueued: ${messageOf(error)}` },
        500,
      );
    }

    // Deliberately no writeAttempt: the worker writes the pre-click record.
    return c.json({ status: "enqueued", state: "enqueued", runId }, 202);
  });

  app.get("/runs", async (c) => {
    let documents: RunRecordDocument[];
    try {
      documents = await runStore.listDocuments();
    } catch (error) {
      logCaughtError("GET /api/runs", error);
      return c.json(
        { status: "failed", reason: `the run records could not be read: ${messageOf(error)}` },
        500,
      );
    }
    return c.json(runsResponse(documents));
  });

  app.post("/runs/resolve", async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) {
      return c.json(
        { status: "invalid", reason: "the body must be a JSON object" },
        400,
      );
    }

    const result = await resolveHumanRun(parsed.value, runStore, now);
    if (result.ok) {
      return c.json({ status: "resolved", runId: result.outcome.runId, outcome: result.outcome });
    }

    const status =
      result.kind === "invalid"
        ? 400
        : result.kind === "not-found"
          ? 404
          : result.kind === "already-resolved"
            ? 409
            : 500;
    return c.json({ status: result.kind, reason: result.reason }, status);
  });

  // ------------------------------------------------------------------ login
  //
  // The renewal is an interactive AgentCore Browser live view. These routes
  // only carry short-lived URLs and closed status values; cookie material and
  // storageState stay server-side. The catch-all auth guard protects them like
  // every other `/api/*` route.

  function sessionLoginError(c: Context, scope: string, error: unknown) {
    if (error instanceof SessionLoginError) {
      // SessionLoginError messages are fixed text chosen by the module; they
      // never contain signed URLs, cookies or storageState.
      console.error(scope, { message: error.message });
      return c.json({ error: error.message }, 500);
    }
    // An unexpected error may carry a URL or a response body. Log only its
    // name and answer with a fixed message.
    console.error(scope, {
      name: error instanceof Error ? error.name : "Error",
    });
    return c.json({ error: "the session renewal failed" }, 500);
  }

  app.post("/session/login", async (c) => {
    try {
      return c.json(await sessionLogin.start());
    } catch (error) {
      return sessionLoginError(c, "POST /api/session/login", error);
    }
  });

  app.get("/session/login", async (c) => {
    try {
      return c.json(await sessionLogin.status());
    } catch (error) {
      return sessionLoginError(c, "GET /api/session/login", error);
    }
  });

  app.delete("/session/login", async (c) => {
    try {
      return c.json(await sessionLogin.cancel());
    } catch (error) {
      return sessionLoginError(c, "DELETE /api/session/login", error);
    }
  });

  app.get("/session", async (c) => {
    if (sessionBucket === "") {
      return c.json({ error: "MDL_SESSION_BUCKET is not configured" }, 500);
    }

    let response: unknown;
    try {
      response = await s3.send(
        new GetObjectCommand({ Bucket: sessionBucket, Key: sessionKey }),
      );
    } catch (error) {
      logCaughtError("GET /api/session", error);
      const name = isRecord(error) ? error["name"] : null;
      if (name === "NoSuchKey" || name === "NotFound") {
        return c.json({ error: "the session file does not exist" }, 404);
      }
      return c.json({ error: "the session file could not be read" }, 500);
    }

    const body = isRecord(response) ? response["Body"] : undefined;
    const transform = isRecord(body) ? body["transformToString"] : undefined;
    if (typeof transform !== "function") {
      return c.json({ error: "the session file does not exist" }, 404);
    }

    let text: string;
    try {
      text = await (transform as () => Promise<string>).call(body);
    } catch (error) {
      logCaughtError("GET /api/session body", error);
      return c.json({ error: "the session file could not be read" }, 500);
    }

    let storageState: unknown;
    try {
      storageState = JSON.parse(text);
    } catch (error) {
      logCaughtError("GET /api/session parse", error);
      return c.json({ error: "the session file is not valid JSON" }, 500);
    }

    // Only the expiry and the location. Never the cookie value, other cookies,
    // origins, or any other byte of the storageState document.
    return c.json({
      bucket: sessionBucket,
      key: sessionKey,
      expiresAt: expiryOfStorageState(storageState),
    });
  });

  app.put("/session", async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok || !isRecord(parsed.value) || !Array.isArray(parsed.value["cookies"])) {
      return c.json({ error: "storageState must be a JSON object with a cookies array" }, 400);
    }
    if (sessionBucket === "") {
      return c.json({ error: "MDL_SESSION_BUCKET is not configured" }, 500);
    }

    try {
      await s3.send(
        new PutObjectCommand({
          Bucket: sessionBucket,
          Key: sessionKey,
          Body: JSON.stringify(parsed.value),
          ContentType: "application/json",
          ServerSideEncryption: "AES256",
        }),
      );
    } catch (error) {
      logCaughtError("PUT /api/session", error);
      return c.json({ error: "the session file could not be written" }, 500);
    }

    // Do not echo the uploaded document or log it.
    return c.json({ ok: true });
  });

  return app;
}

const app = createApi();

export { app };
export default app;