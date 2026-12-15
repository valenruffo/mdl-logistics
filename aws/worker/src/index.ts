/**
 * MDL Logistics — AWS Lambda Worker
 * Creates shipments in Tiendanube using Playwright + AgentCore Browser.
 * The core deterministic logic lives in src/executor (shared with the VPS version).
 */
type SQSEvent = { Records: SQSRecord[] };
type SQSRecord = { body: string };

import { chromium, type Browser as PlaywrightBrowser, type Page } from 'playwright';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';

import {
  assertNoBlockingPriorAttempt,
  computeAnyApprovalHash,
  GateRefused,
  type ExistingRun,
} from '../../../src/cli/gates';
import { dynamoRunStore } from '../../../src/cli/dynamoRunStore';
import {
  createQueueStore,
  type QueueEntryPatch,
  type QueueStore,
} from '../../../src/cli/queueStore';
import { QUEUE_STATUS, shortQueueDetail } from '../../../src/core/queue';
import type { ApprovalRunRecord, RunOutcomeRecord } from '../../../src/cli/runRecord';
import { CARRIER_NAME } from '../../../src/core/carrier';
import type { AnyShipmentRequest } from '../../../src/core/types';
import { approvalPayloadFromRequest, sucursalApprovalPayloadFromRequest } from '../../../src/executor/approval';
import { SUCURSAL_CARRIER_NAME } from '../../../src/executor/envioNube';
import { ExecutorError, PreClickAbortError, UnknownOutcomeError, detailsOf, messageOf } from '../../../src/executor/errors';
import { requestFromForm } from '../../../src/ui/form';
import { runCreate, runDryRun, type CreateRunResult, type DryRunResult } from '../../../src/executor/run';

// Environment
const STORE_ORIGIN = process.env.MDL_STORE_ORIGIN;
const SESSION_BUCKET = process.env.MDL_SESSION_BUCKET!;
const TABLE_NAME = process.env.MDL_RUN_STORE_TABLE!;
const QUEUE_TABLE_NAME = (process.env.MDL_QUEUE_TABLE ?? '').trim();
const REGION = process.env.AWS_REGION || 'us-east-2';
const BROWSER_ID = process.env.MDL_BROWSER_ID || 'mdl_worker-M6VPsSrYYS';

// Clients
const s3 = new S3Client({ region: REGION });
// The store's open-attempt reservation is the authority that stops two
// concurrent submissions of one message from both reaching the create click.
const runStore = dynamoRunStore({ tableName: TABLE_NAME });
// Queue status is a best-effort read model. No table configured means every
// queue write is a no-op; it can never gate or alter a shipment.
let queueStore: QueueStore | null = null;
if (QUEUE_TABLE_NAME !== '') {
  try {
    queueStore = createQueueStore({ tableName: QUEUE_TABLE_NAME, region: REGION });
  } catch (error) {
    // The optional read model cannot be allowed to stop the shipment handler.
    console.error('Queue store initialization failed', {
      error: error instanceof Error ? error.name : 'Error',
    });
  }
}

interface ShipmentMessage {
  runId: string;
  messageHash: string;
  message: string;
  form: Record<string, string>;
  modality: 'domicilio' | 'sucursal';
  approvalHash?: string;
}

interface SessionCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

type WorkerMode = 'create' | 'dry-run';
type OutcomeStatus = 'created' | 'unknown' | 'not-created';

interface OutcomeDocument {
  status: OutcomeStatus;
  finishedAt: string;
  shipmentId: string | null;
  durationMs: number | null;
  reportPath: string;
  recordedBy: 'executor';
  reason?: string;
  reconciliation?: unknown;
  costShown?: { summaryModality: string | null; detailShipmentData: string | null };
  buyButtonVisible?: boolean;
  buyCardText?: string | null;
}

interface Executor {
  runCreate: typeof runCreate;
  runDryRun: typeof runDryRun;
}

interface PreparedShipment {
  request: AnyShipmentRequest;
  approvalHash: string;
}

type JourneyResult =
  | {
      kind: 'dry-run';
      mode: 'dry-run';
      stoppedAt: 'summary' | 'agency-quotation' | null;
      reportPath: string;
      createButtonPresent: boolean;
      formMatchesApproval: boolean;
      mismatches: string[];
      outcome: null;
    }
  | { kind: 'created'; mode: 'create'; outcome: OutcomeDocument; result: CreateRunResult }
  | {
      kind: 'unknown';
      mode: 'create';
      outcome: OutcomeDocument;
      result: CreateRunResult | null;
      error: unknown;
    }
  | {
      kind: 'not-created';
      mode: 'create';
      outcome: OutcomeDocument;
      error: PreClickAbortError;
    }
  | {
      kind: 'session-expired';
      mode: 'create';
      outcome: OutcomeDocument;
      error: unknown;
    };

interface OutcomeWriteOptions {
  /** Marks the attempt as having ended at the login redirect. */
  sessionExpired?: boolean;
}

interface WorkerRunOptions {
  executor?: Executor;
  mode?: WorkerMode;
  artifactsDir?: string;
  logger?: Pick<Console, 'log' | 'error'>;
  writeAttempt?: (message: ShipmentMessage, prepared: PreparedShipment) => Promise<void>;
  writeOutcome?: (
    message: ShipmentMessage,
    outcome: OutcomeDocument,
    options?: OutcomeWriteOptions,
  ) => Promise<void>;
  /** Prior records for the duplicate gate; defaults to the run store. */
  loadRecords?: () => Promise<ExistingRun[]>;
  /** The configured duplicate window; defaults to `MDL_DUPLICATE_WINDOW_HOURS`. */
  windowHours?: 0 | 24 | 48;
  now?: () => number;
  /** Queue-status read model. `null` disables it; absent uses the env table. */
  queueStore?: QueueStore | null;
  /** Test seam for the AgentCore/Playwright session owner. */
  openPage?: <T>(job: (page: Page) => Promise<T>) => Promise<T>;
}

const defaultExecutor: Executor = { runCreate, runDryRun };

function modeFromEnv(): WorkerMode {
  return process.env.MDL_WORKER_MODE === 'dry-run' ? 'dry-run' : 'create';
}

type WorkerLogger = Pick<Console, 'log' | 'error'>;

function queueStoreFor(options: WorkerRunOptions): QueueStore | null {
  return options.queueStore === undefined ? queueStore : options.queueStore;
}

/** Queue logs carry only the run id and the error's safe name. */
function safeQueueErrorName(error: unknown): string {
  if (error instanceof Error && error.name !== '') return error.name;
  if (typeof error === 'object' && error !== null && 'name' in error) {
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string' && name !== '') return name;
  }
  return 'Error';
}

/** A queue write is never allowed to alter the shipment path. */
async function markQueueStatus(
  store: QueueStore | null,
  runId: string,
  patch: QueueEntryPatch,
  logger: WorkerLogger,
): Promise<void> {
  if (store === null) return;
  try {
    await store.update(runId, patch);
  } catch (error) {
    logger.error(`Queue status update failed (run ${runId})`, {
      runId,
      error: safeQueueErrorName(error),
    });
  }
}

// processPreparedMessage marks an error before rethrowing, and the handler
// sees the same error. Mark once per (error, run) so both paths are safe.
const queueErrorMarks = new WeakMap<object, Set<string>>();

async function markQueueErrorOnce(
  store: QueueStore | null,
  runId: string,
  detail: string,
  error: unknown,
  logger: WorkerLogger,
): Promise<void> {
  if ((typeof error === 'object' && error !== null) || typeof error === 'function') {
    const key = error as object;
    const runs = queueErrorMarks.get(key);
    if (runs?.has(runId) === true) return;
    if (runs === undefined) queueErrorMarks.set(key, new Set([runId]));
    else runs.add(runId);
  }

  await markQueueStatus(
    store,
    runId,
    { status: QUEUE_STATUS.ERROR, detail: shortQueueDetail(detail) },
    logger,
  );
}

/** Projects a completed journey onto the dashboard's closed read model. */
async function markQueueJourney(
  store: QueueStore | null,
  runId: string,
  result: JourneyResult,
  logger: WorkerLogger,
): Promise<void> {
  let patch: QueueEntryPatch;
  switch (result.kind) {
    case 'created':
      patch = {
        status: QUEUE_STATUS.CREATED,
        shipmentId: result.outcome.shipmentId,
      };
      break;
    case 'unknown':
      patch = { status: QUEUE_STATUS.UNKNOWN };
      break;
    case 'not-created':
      patch = {
        status: QUEUE_STATUS.NOT_CREATED,
        detail: shortQueueDetail(result.outcome.reason) ?? 'not created before the click',
      };
      break;
    case 'session-expired':
      patch = {
        status: QUEUE_STATUS.SESSION_EXPIRED,
        detail: shortQueueDetail(result.outcome.reason) ?? 'store session redirected to login',
      };
      break;
    case 'dry-run':
      patch = { status: QUEUE_STATUS.DRY_RUN };
      break;
  }
  await markQueueStatus(store, runId, patch, logger);
}

function safeRunId(runId: string): string {
  return runId.replace(/[^A-Za-z0-9_-]/g, '-');
}

function storeOrigin(): string {
  const origin = process.env.MDL_STORE_ORIGIN ?? STORE_ORIGIN;
  if (origin === undefined || origin.trim() === '') {
    throw new ExecutorError('MDL_STORE_ORIGIN is not set', [
      'the worker needs the store admin origin to open the panel',
    ]);
  }
  return origin.trim().replace(/\/+$/, '');
}

function isLoginUrl(url: string): boolean {
  let pathname = url;
  try {
    pathname = new URL(url).pathname;
  } catch {
    // Keep the raw value for non-URL pages (about:blank, chrome://).
  }
  return /\/auth(\/|$)/.test(pathname) || /\/(login|recovery-code|signin|sign-in)(\/|$)/.test(pathname);
}

class SessionExpiredError extends ExecutorError {
  constructor(url: string) {
    super('SESSION_EXPIRED: redirected to login', [`url: ${url}`]);
    this.name = 'SessionExpiredError';
  }
}

function sessionExpired(error: unknown, page: Page): boolean {
  if (error instanceof SessionExpiredError) return true;
  if (messageOf(error).includes('SESSION_EXPIRED')) return true;
  try {
    return isLoginUrl(page.url());
  } catch {
    return false;
  }
}

/** Builds the request with the page's own form parser and checks the approval hash. */
function prepareShipment(message: ShipmentMessage): PreparedShipment {
  const built = requestFromForm(message.form ?? {});
  if (!built.ok) {
    throw new ExecutorError(
      'the shipment form is not valid',
      built.errors.map((issue) => `${issue.field}: ${issue.message}`),
    );
  }

  const request = built.value;
  const approvalHash = computeAnyApprovalHash(request);
  if (
    message.approvalHash === undefined ||
    message.approvalHash === null ||
    String(message.approvalHash).trim() === ''
  ) {
    throw new ExecutorError('refusing to run: the message approval hash is required', [
      'the message carries no approval hash',
      'only the ingest may enqueue a shipment, and it computes the hash from the approved form',
      'nothing was opened and no shipment was created',
    ]);
  }

  const supplied = String(message.approvalHash).trim().toLowerCase();
  if (supplied !== approvalHash) {
    throw new ExecutorError('refusing to run: the message approval hash does not match the form payload', [
      `message approvalHash: ${supplied}`,
      `computed approval hash: ${approvalHash}`,
      'the form may have been edited after approval; nothing was opened and no shipment was created',
    ]);
  }

  return { request, approvalHash };
}

async function loadSession(): Promise<{ cookies: SessionCookie[]; origins: unknown[] }> {
  const response = await s3.send(new GetObjectCommand({
    Bucket: SESSION_BUCKET,
    Key: 'storage-state.json',
  }));
  const body = await response.Body?.transformToString();
  if (!body) throw new Error('Session file not found in S3');
  return JSON.parse(body);
}

/**
 * Reads `MDL_DUPLICATE_WINDOW_HOURS`. Missing/empty means the operator's
 * default (`0`, duplicate rule disabled); only 0, 24 and 48 are accepted.
 * Anything else is a configuration error and must be loud, never guessed.
 */
function readDuplicateWindowHours(
  raw: string | undefined = process.env.MDL_DUPLICATE_WINDOW_HOURS,
): 0 | 24 | 48 {
  if (raw === undefined || raw.trim() === '') return 0;
  const text = raw.trim();
  if (text === '0' || text === '24' || text === '48') return Number(text) as 0 | 24 | 48;
  throw new Error(
    `MDL_DUPLICATE_WINDOW_HOURS must be one of 0, 24, 48 (received ${JSON.stringify(raw)})`,
  );
}

/**
 * True when the attempt transaction lost a duplicate/in-flight reservation.
 * Such a run must be consumed: retrying it after the winner finishes would
 * reach the create click for the same message.
 */
function isDuplicateReservation(error: unknown): boolean {
  return error instanceof GateRefused && /already exists$/.test(error.message);
}

/**
 * True when the execution-time duplicate gate refused the run. This is a
 * deliberate no-click decision, so the message is consumed, not retried.
 */
function isDuplicateWindowRefusal(error: unknown): boolean {
  return error instanceof GateRefused && error.message.startsWith('refused:');
}

/** The approved request in the store's canonical payload shape. */
function approvedPayload(request: AnyShipmentRequest): ApprovalRunRecord['payload'] {
  return request.modality === 'sucursal'
    ? sucursalApprovalPayloadFromRequest(request, SUCURSAL_CARRIER_NAME)
    : approvalPayloadFromRequest(request, CARRIER_NAME);
}

/** The pre-click record. It is written once, before the panel is touched. */
async function writeAttempt(message: ShipmentMessage, prepared: PreparedShipment): Promise<void> {
  const record: ApprovalRunRecord = {
    runId: message.runId,
    recordedAt: new Date().toISOString(),
    messageFile: '(aws worker)',
    messageHash: message.messageHash,
    approvalHash: prepared.approvalHash,
    // The canonical approved payload, not the raw form JSON: the gate reads
    // the same shape the executor compares against the panel.
    payload: approvedPayload(prepared.request),
    status: 'attempted-unresolved',
    note: 'AWS Lambda worker',
  };
  await runStore.writeAttempt(record);
}

function outcomeRecord(message: ShipmentMessage, outcome: OutcomeDocument): RunOutcomeRecord {
  return {
    runId: message.runId,
    finishedAt: outcome.finishedAt,
    status: outcome.status,
    shipmentId: outcome.shipmentId,
    costShown: outcome.costShown ?? { summaryModality: null, detailShipmentData: null },
    buyButtonVisible: outcome.buyButtonVisible ?? false,
    buyCardText: outcome.buyCardText ?? null,
    reconciliation: outcome.reconciliation ?? null,
    reportPath: outcome.reportPath,
    recordedBy: 'executor',
    reason: outcome.reason ?? null,
    durationMs: outcome.durationMs,
  };
}

/**
 * Writes the outcome through the run store. A session expiry also marks the
 * attempt with a top-level `sessionExpired` attribute; it is deliberately not
 * an outcome status, because the gate accepts only
 * created/unknown/not-created.
 */
async function writeOutcome(
  message: ShipmentMessage,
  outcome: OutcomeDocument,
  options: OutcomeWriteOptions = {},
): Promise<void> {
  await runStore.writeOutcome(outcomeRecord(message, outcome), {
    sessionExpired: options.sessionExpired === true,
  });
}

function cardText(cards: readonly { title: string; present: boolean; text: string | null }[], title: string): string | null {
  const card = cards.find((candidate) => candidate.title === title && candidate.present);
  return card?.text ?? null;
}

function createdOutcome(result: CreateRunResult): OutcomeDocument {
  const shipment = result.shipment;
  if (shipment === null) {
    // The created branch is the only one with a shipment; keep the type honest.
    throw new Error('created result has no shipment');
  }
  return {
    status: 'created',
    finishedAt: result.finishedAt,
    shipmentId: shipment.shipmentId,
    durationMs: result.durationMs,
    reportPath: result.reportPath,
    recordedBy: 'executor',
    costShown: {
      summaryModality: 'summary' in result.journey
        ? cardText(result.journey.summary.cards, 'Modalidad de envío')
        : null,
      detailShipmentData: cardText(shipment.cards, 'Datos del envío'),
    },
    buyButtonVisible: shipment.buyButtonVisible,
    buyCardText: shipment.buyCardText,
    reconciliation: null,
  };
}

function unknownOutcome(
  result: CreateRunResult | null,
  reason: string,
  finishedAt: string,
  durationMs: number | null,
): OutcomeDocument {
  return {
    status: 'unknown',
    finishedAt,
    shipmentId: null,
    durationMs: result === null ? durationMs : result.durationMs,
    reportPath: result?.reportPath ?? '',
    recordedBy: 'executor',
    reason,
    reconciliation: result?.outcome === 'unknown' ? result.reconciliation : null,
  };
}

function notCreatedOutcome(
  stage: string,
  finishedAt: string,
  durationMs: number,
): OutcomeDocument {
  return {
    status: 'not-created',
    finishedAt,
    shipmentId: null,
    durationMs,
    reportPath: '',
    recordedBy: 'executor',
    reason: `aborted before the create click, at: ${stage}`,
    reconciliation: null,
  };
}

function sessionExpiredOutcome(finishedAt: string, durationMs: number): OutcomeDocument {
  return {
    // The gate's vocabulary is created/unknown/not-created. Session expiry is
    // a pre-click resolution with a separate top-level marker on the attempt.
    status: 'not-created',
    finishedAt,
    shipmentId: null,
    durationMs,
    reportPath: '',
    recordedBy: 'executor',
    reason: 'the store session redirected to login',
    reconciliation: null,
  };
}

/**
 * Opens the AgentCore session, connects Playwright and runs the job on its page.
 * Both the Playwright connection and the AgentCore session are closed on every
 * path, including connection failures and journeys that return an outcome.
 */
async function withAgentCorePage<T>(job: (page: Page) => Promise<T>): Promise<T> {
  console.log('Loading session from S3...');
  const storageState = await loadSession();
  console.log(`Loaded ${storageState.cookies.length} cookies`);

  console.log('Starting AgentCore Browser...');
  // Loaded at runtime: bedrock-agentcore is an ESM-only package. The Lambda
  // bundle is CommonJS, and the bundled dependency is available here.
  const { Browser } = await import('bedrock-agentcore/browser');
  const client = new Browser({ region: REGION, identifier: BROWSER_ID });
  let browser: PlaywrightBrowser | null = null;
  try {
    await client.startSession();
    console.log('Browser session started');

    const { url, headers } = await client.generateWebSocketUrl();
    browser = await chromium.connectOverCDP(url, { headers, timeout: 30_000 });

    const context = await browser.newContext({ storageState });
    const page = await context.newPage();
    return await job(page);
  } finally {
    if (browser !== null) {
      await browser.close().catch((error: unknown) => {
        console.error('Could not close Playwright:', messageOf(error));
      });
    }
    await client.stopSession().catch((error: unknown) => {
      console.error('Could not stop the AgentCore session:', messageOf(error));
    });
  }
}

/**
 * Navigates to the journey entry point and rejects an expired session. The
 * executor's sucursal walk performs its own two-hop agency navigation, so the
 * worker only needs the dashboard for that modality.
 */
async function openPanel(page: Page, request: AnyShipmentRequest): Promise<void> {
  const entry = request.modality === 'domicilio'
    ? `${storeOrigin()}/admin/apps/envionube/ar#/create-single-shipment`
    : `${storeOrigin()}/admin/apps/envionube/ar#/dashboard`;
  await page.goto(entry, { timeout: 45_000, waitUntil: 'domcontentloaded' });
  if (isLoginUrl(page.url())) throw new SessionExpiredError(page.url());
}

/**
 * Runs one prepared journey against an injected page. All failures that can
 * happen before the create click are resolved here; a post-click unknown is
 * returned, never thrown, so SQS consumes the message.
 */
async function executePreparedJourney(
  prepared: PreparedShipment,
  message: ShipmentMessage,
  page: Page,
  options: WorkerRunOptions = {},
): Promise<JourneyResult> {
  const now = options.now ?? Date.now;
  const startedAtMs = now();
  const logger = options.logger ?? console;
  const executor = options.executor ?? defaultExecutor;
  const mode = options.mode ?? modeFromEnv();
  const artifactsDir = options.artifactsDir ?? `/tmp/mdl-executor-${safeRunId(message.runId)}`;
  const { request, approvalHash } = prepared;
  const runOptions = { request, approvedPayloadHash: approvalHash, page, trace: false, artifactsDir };

  if (mode === 'dry-run') {
    try {
      await openPanel(page, request);
      const result = await executor.runDryRun(runOptions);
      logger.log(
        `Dry run stopped at ${result.stoppedAt} (run ${message.runId}); report: ${result.reportPath}; ` +
          `create button present: ${String(result.createButtonPresent)}`,
      );
      return {
        kind: 'dry-run',
        mode: 'dry-run',
        stoppedAt: result.stoppedAt,
        reportPath: result.reportPath,
        createButtonPresent: result.createButtonPresent,
        formMatchesApproval: result.formMatchesApproval,
        mismatches: result.mismatches,
        outcome: null,
      };
    } catch (error) {
      logger.error(`Dry run failed before the create click (run ${message.runId}): ${messageOf(error)}`);
      return {
        kind: 'dry-run',
        mode: 'dry-run',
        stoppedAt: null,
        reportPath: '',
        createButtonPresent: false,
        formMatchesApproval: false,
        mismatches: [messageOf(error)],
        outcome: null,
      };
    }
  }

  // Opening the panel is pre-click: a failure here cannot have created a
  // shipment. Session expiry is a special case of the same boundary.
  try {
    await openPanel(page, request);
  } catch (error) {
    const finishedAt = new Date(now()).toISOString();
    const durationMs = now() - startedAtMs;
    if (sessionExpired(error, page)) {
      logger.error(`Session expired before the journey (run ${message.runId})`);
      return {
        kind: 'session-expired',
        mode: 'create',
        outcome: sessionExpiredOutcome(finishedAt, durationMs),
        error,
      };
    }
    const abort = error instanceof PreClickAbortError ? error : new PreClickAbortError('open admin panel', messageOf(error));
    logger.error(`Pre-click abort at open admin panel (run ${message.runId}): ${messageOf(error)}`);
    return {
      kind: 'not-created',
      mode: 'create',
      outcome: notCreatedOutcome(abort.stage, finishedAt, durationMs),
      error: abort,
    };
  }

  try {
    const result = await executor.runCreate(runOptions);
    if (result.outcome === 'unknown') {
      logger.error(`Unknown outcome after the create click (run ${message.runId}); consumed without retry`);
      return {
        kind: 'unknown',
        mode: 'create',
        outcome: unknownOutcome(
          result,
          'the create button was clicked once and the shipment detail page was never reached',
          result.finishedAt,
          result.durationMs,
        ),
        result,
        error: null,
      };
    }

    logger.log(`Created shipment ${result.shipment.shipmentId} (run ${message.runId}) in ${result.durationMs ?? 'unknown'} ms`);
    return { kind: 'created', mode: 'create', outcome: createdOutcome(result), result };
  } catch (error) {
    const finishedAt = new Date(now()).toISOString();
    const durationMs = now() - startedAtMs;

    if (error instanceof PreClickAbortError) {
      logger.error(`Pre-click abort at ${error.stage} (run ${message.runId}): ${messageOf(error)}`);
      return {
        kind: 'not-created',
        mode: 'create',
        outcome: notCreatedOutcome(error.stage, finishedAt, durationMs),
        error,
      };
    }

    if (error instanceof UnknownOutcomeError) {
      logger.error(`Unknown outcome after the create click (run ${message.runId}); consumed without retry`);
      return {
        kind: 'unknown',
        mode: 'create',
        outcome: unknownOutcome(null, messageOf(error), finishedAt, durationMs),
        result: null,
        error,
      };
    }

    // A failure after the click is not necessarily a failure before it: the
    // executor's pre-click failures are classified above. Anything else may
    // have clicked, so it is unknown and consumed.
    logger.error(`Unknown outcome after the create click (run ${message.runId}): ${messageOf(error)}`);
    return {
      kind: 'unknown',
      mode: 'create',
      outcome: unknownOutcome(null, messageOf(error), finishedAt, durationMs),
      result: null,
      error,
    };
  }
}

/** Convenience entry point for tests: validate, then run on the injected page. */
async function executeJourney(
  message: ShipmentMessage,
  page: Page,
  options: WorkerRunOptions = {},
): Promise<JourneyResult> {
  return executePreparedJourney(prepareShipment(message), message, page, options);
}

/** Executes after `running` was written; the outcome projection is best-effort. */
async function executeAndRecordAfterRunning(
  prepared: PreparedShipment,
  message: ShipmentMessage,
  page: Page,
  options: WorkerRunOptions = {},
): Promise<JourneyResult> {
  const logger = options.logger ?? console;
  const writeOutcomeFn = options.writeOutcome ?? writeOutcome;

  let result: JourneyResult;
  try {
    result = await executePreparedJourney(prepared, message, page, options);
  } catch (error) {
    // This path is retried by SQS only while no outcome exists. Queue status is
    // best-effort and must not turn into a second failure.
    await markQueueErrorOnce(
      queueStoreFor(options),
      message.runId,
      'pre-outcome failure',
      error,
      logger,
    );
    throw error;
  }

  await markQueueJourney(queueStoreFor(options), message.runId, result, logger);

  if (result.kind !== 'dry-run' && result.outcome !== null) {
    try {
      // The attempt already exists (processPreparedMessage wrote it before the
      // panel), so the outcome can only attach to a real pre-click record.
      const writeOptions = result.kind === 'session-expired' ? { sessionExpired: true } : undefined;
      await writeOutcomeFn(message, result.outcome, writeOptions);
    } catch (error) {
      // Never throw after the click boundary: a missing outcome stays
      // fail-closed in DynamoDB instead of causing an SQS redelivery.
      logger.error(`Could not write the outcome for run ${message.runId}: ${messageOf(error)}`);
    }
  }

  return result;
}

/**
 * Runs one message and persists its outcome. A dry run writes neither an
 * attempt nor a `created` outcome: there is no click to protect, and leaving an
 * unresolved attempt would block the real create that follows it.
 */
async function runPreparedMessage(
  prepared: PreparedShipment,
  message: ShipmentMessage,
  page: Page,
  options: WorkerRunOptions = {},
): Promise<JourneyResult> {
  const logger = options.logger ?? console;
  await markQueueStatus(
    queueStoreFor(options),
    message.runId,
    { status: QUEUE_STATUS.RUNNING },
    logger,
  );
  return executeAndRecordAfterRunning(prepared, message, page, options);
}

/** The gate/attempt section of processPreparedMessage, after `running`. */
async function processPreparedMessageAfterRunning(
  prepared: PreparedShipment,
  message: ShipmentMessage,
  page: Page,
  options: WorkerRunOptions = {},
): Promise<JourneyResult> {
  const logger = options.logger ?? console;
  const queue = queueStoreFor(options);
  const mode = options.mode ?? modeFromEnv();

  try {
    if (mode === 'create') {
      // The open sentinel is a concurrency mutex, not the duplicate rule. Apply
      // the configured window against the durable records before writing the
      // attempt and before the journey can click. A refusal is consumed by the
      // handler; no attempt is written and no click happens.
      const windowHours = options.windowHours ?? readDuplicateWindowHours();
      const loadRecords = options.loadRecords ?? (() => runStore.loadAll());
      const records = await loadRecords();
      assertNoBlockingPriorAttempt(records, message.messageHash, windowHours);

      const writeAttemptFn = options.writeAttempt ?? writeAttempt;
      await writeAttemptFn(message, prepared);
    }
  } catch (error) {
    if (isDuplicateWindowRefusal(error)) {
      await markQueueStatus(
        queue,
        message.runId,
        { status: QUEUE_STATUS.REFUSED, detail: 'duplicate-window refusal' },
        logger,
      );
    } else if (isDuplicateReservation(error)) {
      await markQueueStatus(
        queue,
        message.runId,
        { status: QUEUE_STATUS.REFUSED, detail: 'duplicate reservation' },
        logger,
      );
    } else {
      await markQueueErrorOnce(queue, message.runId, 'pre-outcome failure', error, logger);
    }
    throw error;
  }

  return executeAndRecordAfterRunning(prepared, message, page, { ...options, mode });
}

/**
 * Writes the pre-click attempt before the panel is touched, then runs the
 * journey and records its outcome. Dry-run writes neither an attempt nor an
 * outcome: there is no click to protect, and an unresolved attempt would block
 * the real create that follows it.
 */
async function processPreparedMessage(
  prepared: PreparedShipment,
  message: ShipmentMessage,
  page: Page,
  options: WorkerRunOptions = {},
): Promise<JourneyResult> {
  const logger = options.logger ?? console;
  await markQueueStatus(
    queueStoreFor(options),
    message.runId,
    { status: QUEUE_STATUS.RUNNING },
    logger,
  );
  return processPreparedMessageAfterRunning(prepared, message, page, options);
}

/** Convenience entry point for tests: validate, write the attempt, then run. */
async function processMessage(
  message: ShipmentMessage,
  page: Page,
  options: WorkerRunOptions = {},
): Promise<JourneyResult> {
  return processPreparedMessage(prepareShipment(message), message, page, options);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function handler(event: SQSEvent, options: WorkerRunOptions = {}): Promise<void> {
  const logger = options.logger ?? console;
  const queue = queueStoreFor(options);
  const openPage = options.openPage ?? withAgentCorePage;
  console.log('Received', event.Records.length, 'messages');

  for (const record of event.Records) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(record.body);
    } catch (error) {
      console.error('Discarding an unreadable SQS message:', messageOf(error));
      continue;
    }

    // Without a runId there is nothing the queue read model can identify.
    if (!isRecord(parsed) || typeof parsed['runId'] !== 'string' || parsed['runId'].trim() === '') {
      console.error('Discarding an SQS message without a usable runId');
      continue;
    }
    const message = parsed as unknown as ShipmentMessage;

    console.log('Processing run:', message.runId);
    const mode = options.mode ?? modeFromEnv();

    // Validation and the approval hash are checked before a browser or panel is
    // touched. A mismatch is a permanent refusal, not an SQS retry.
    let prepared: PreparedShipment;
    try {
      prepared = prepareShipment(message);
    } catch (error) {
      console.error(`Refusing run ${message.runId}: ${messageOf(error)}`, JSON.stringify(detailsOf(error)));
      // Best-effort read model: the operator sees the refusal instead of a run
      // stuck on `enqueued`. The detail is the generic reason only, never the
      // message, the form values or the recipient.
      await markQueueStatus(
        queue,
        message.runId,
        { status: QUEUE_STATUS.REFUSED, detail: shortQueueDetail(messageOf(error)) ?? 'invalid shipment form' },
        logger,
      );
      continue;
    }

    // The queue is a best-effort read model. `running` is deliberately written
    // before the AgentCore session exists, and a failure cannot stop the run.
    await markQueueStatus(
      queue,
      message.runId,
      { status: QUEUE_STATUS.RUNNING },
      logger,
    );

    try {
      await openPage(async (page) => {
        const result = await processPreparedMessageAfterRunning(prepared, message, page, {
          ...options,
          mode,
          queueStore: queue,
        });
        if (result.kind === 'unknown') {
          console.log('Marked as unknown (no SQS redelivery)');
        } else if (result.kind === 'not-created') {
          console.log('Marked as not-created (no SQS redelivery)');
        } else if (result.kind === 'session-expired') {
          console.log('Marked as session-expired (no SQS redelivery)');
        }
        return result;
      });
    } catch (error) {
      if (isDuplicateWindowRefusal(error)) {
        // The execution-time duplicate gate refused before the attempt or the
        // click. Retrying would only repeat the refusal.
        console.error(`Run ${message.runId} was refused by the duplicate gate; consuming without retry`);
        continue;
      }
      if (isDuplicateReservation(error)) {
        // Another submission owns the open-attempt reservation. Retrying this
        // message after that run finishes could click a second shipment.
        console.error(`Run ${message.runId} was already reserved; consuming without retry`);
        continue;
      }
      // Only failures before an outcome could exist reach here (session/browser
      // setup or the attempt write). They are safe to retry.
      await markQueueErrorOnce(queue, message.runId, 'pre-outcome failure', error, logger);
      console.error('Shipment failed before an outcome was written:', error);
      throw error;
    }
  }
}

// Test/observability surface. `exports.handler` must remain the final line:
// the SAM template points at dist/index.handler.
exports.prepareShipment = prepareShipment;
exports.modeFromEnv = modeFromEnv;
exports.executeJourney = executeJourney;
exports.executePreparedJourney = executePreparedJourney;
exports.runPreparedMessage = runPreparedMessage;
exports.processPreparedMessage = processPreparedMessage;
exports.processMessage = processMessage;
exports.withAgentCorePage = withAgentCorePage;
exports.isDuplicateReservation = isDuplicateReservation;
exports.isDuplicateWindowRefusal = isDuplicateWindowRefusal;
exports.readDuplicateWindowHours = readDuplicateWindowHours;
exports.handler = handler;