/**
 * The server logic behind the one page: analyze, then run.
 *
 * Creating a shipment in Envío Nube costs nothing, so it needs no ceremony
 * (R10 as amended): the operator pastes, reviews, edits and clicks `Crear envío`.
 * There is no approval hash to re-post and no typed token anywhere in this path.
 * Buying the label does cost money, it stays forbidden, and nothing in this
 * module can reach it: the executor's create journey stops on the detail page.
 *
 * What this path *does* keep is everything that prevents a duplicate shipment,
 * and all of it is reused from `src/cli/` instead of reimplemented:
 *
 * - the prior-attempt check is `assertNoBlockingPriorAttempt` over
 *   `loadRunRecords`, so an unresolved record for the same message — and a record
 *   that already created one, inside the duplicate window the agent's settings
 *   configure — blocks the creation exactly as it does from the CLI. The window is
 *   read per run and is disabled by default (S2): it time-bounds the created
 *   duplicate only, while a run left unreconciled keeps blocking whatever the
 *   window says (S2b). It is evidence of time, not a bypass: nothing here can skip
 *   a gate;
 * - the durable record is `writeAttemptRecord` / `writeOutcomeRecord`, written
 *   before and after the click, so an interrupted run is visible instead of
 *   silent;
 * - the payload hash is still computed here from the values that were on screen
 *   and handed to the executor, which recomputes it from the panel readback. That
 *   is an integrity check between the page and the panel, not a human gate.
 *
 * The CLI keeps its own two gates (`assertApprovalHash`,
 * `assertConfirmationToken`): `npm run ship` is a different surface and nothing
 * here weakens it.
 *
 * The executor is injected so this module can be tested without a browser: the
 * page never imports Playwright itself.
 */
import {
  computeAnyApprovalHash,
  GateRefused,
  assertNoBlockingPriorAttempt,
  messageFingerprint,
  type ExistingRun,
} from '../cli/gates';
import {
  attemptRecordPath,
  loadRunRecords,
  outcomeRecordPath,
  writeAttemptRecord,
  writeOutcomeRecord,
  type ApprovalRunRecord,
  type RunOutcomeRecord,
} from '../cli/runRecord';
import type { RunStore } from '../cli/runStore';
import { CARRIER_NAME } from '../core/carrier';
import { DEFAULT_CONFIG } from '../core/config';
import { parseMessage } from '../core/parse-message';
import { PROVINCE_OPTIONS } from '../core/provinces';
import type { AnyShipmentRequest, MessageModality, ParseWarning } from '../core/types';
import { approvalPayloadFromRequest, sucursalApprovalPayloadFromRequest } from '../executor/approval';
import { labelUnpaidProblem, SUCURSAL_CARRIER_NAME, type CardReadback } from '../executor/envioNube';
import { ExecutorError, PreClickAbortError, UnknownOutcomeError, detailsOf, messageOf } from '../executor/errors';
import type { CreateRunResult, DryRunResult, RunOptions } from '../executor/run';
import type { ConsoleOverrides } from './console';
import { loadSettingsAt } from './settings';
import {
  formFieldsForBothModalities,
  requestFromForm,
  type FormField,
  type FormIssue,
  type FormValues,
} from './form';

/** The executor surface the page needs. Injected, so tests never open a browser. */
export interface UiExecutor {
  runDryRun(input: RunOptions): Promise<DryRunResult>;
  runCreate(input: RunOptions): Promise<CreateRunResult>;
}

export interface ActionDeps {
  executor: UiExecutor;
  /** Where the durable run records live (`artifacts/run-records` in production). */
  recordDir: string;
  /**
   * The storage backend in force. Absent or `null` means the legacy file
   * functions over `recordDir`, which is exactly the pre-DynamoDB behavior.
   * `src/ui/main.ts` resolves this once from `MDL_RUN_STORE`; tests may inject a
   * store, and every read/write of the run evidence goes through it.
   */
  runStore?: RunStore | null;
  /**
   * Where the agent's settings live (`artifacts/settings.json` in production,
   * wired in `src/ui/main.ts` the same way as `recordDir`). Absent means the
   * in-code defaults — the disabled window — and reads no file at all, so a test
   * that injects nothing cannot pick up settings from the working directory.
   */
  settingsPath?: string;
  /**
   * Overrides for the maintenance console's reads (artifacts root, session-check
   * history, the injected check runner). Every field has the repository's own
   * default, so a caller that only runs the create path keeps working unchanged.
   */
  console?: ConsoleOverrides;
}

/** The active backend, or `null` when the caller is on the legacy file path. */
function storeOf(deps: ActionDeps): RunStore | null {
  return deps.runStore ?? null;
}

/** The human-readable labels for one run's two documents, wherever they live. */
function pathsFor(deps: ActionDeps, runId: string): { record: string; outcome: string } {
  const store = storeOf(deps);
  if (store !== null) return store.describe(runId);
  return {
    record: attemptRecordPath(deps.recordDir, runId),
    outcome: outcomeRecordPath(deps.recordDir, runId),
  };
}

/** The gate's fail-closed read, through the active store or the legacy files. */
async function loadRecords(deps: ActionDeps): Promise<ExistingRun[]> {
  const store = storeOf(deps);
  return store === null ? await loadRunRecords(deps.recordDir) : await store.loadAll();
}

/** The pre-click write, through the active store or the legacy file function. */
async function writeAttempt(deps: ActionDeps, record: ApprovalRunRecord): Promise<void> {
  const store = storeOf(deps);
  if (store === null) await writeAttemptRecord(deps.recordDir, record);
  else await store.writeAttempt(record);
}

function refusalOf(stage: RefusalStage, error: unknown): RunResponse {
  if (error instanceof GateRefused) {
    return { status: 'refused', stage, reason: error.message, details: [...error.details] };
  }
  return {
    status: 'failed',
    reason: reasonOf(error),
    details: detailsOf(error),
    recordPath: null,
    note: 'the run stopped before anything was written',
    durationMs: null,
  };
}

function reasonOf(error: unknown): string {
  if (error instanceof ExecutorError) return `${error.name}: ${error.message}`;
  return `unexpected error: ${messageOf(error)}`;
}

/**
 * Open attempts for the same message, as a heads-up shown next to the run. The
 * refusal itself is the gate's job; this is the sentence that explains what the
 * gate just did, before the operator clicks. `windowHours` is the resolved
 * duplicate window, so the sentence never promises a refusal the gate would not
 * make — and never hides the one it always makes (S2, S2b).
 */
function openPriorAttemptNote(
  records: readonly ExistingRun[],
  messageHash: string,
  windowHours: number,
): string | null {
  const open = records.filter(
    (record) => record.messageHash === messageHash && (record.outcome === null || record.outcome.status !== 'not-created'),
  );
  if (open.length === 0) return null;

  const names = open.map((record) => `${record.runId} (${record.outcome?.status ?? 'attempted-unresolved'})`).join(', ');
  const duplicateRule =
    windowHours > 0
      ? `A shipment created inside the ${windowHours} h duplicate window would also refuse this message.`
      : 'The duplicate window is disabled, so a shipment that was already created does not refuse this message.';
  return `${open.length} earlier run(s) for this exact message are still open: ${names}. A run left unreconciled stops this message until a human resolves it. ${duplicateRule}`;
}

// ------------------------------------------------------------------- analyze

export interface MissingItem {
  field: string;
  label: string;
  reason: string;
}

export interface InvalidItem {
  field: string;
  label: string;
  value: string;
  reason: string;
}

export interface WarningItem {
  code: string;
  anchor: string | null;
  message: string;
}

/** A rejection: every category is shown with its reason, and nothing is actionable. */
export interface AnalyzeRejected {
  status: 'rejected';
  missing: MissingItem[];
  invalid: InvalidItem[];
  unknownLabels: string[];
}

/** A parsed message: the prefilled, editable preview. */
export interface AnalyzeParsed {
  status: 'parsed';
  /** The modality the message declared (absence of the line = domicilio). */
  modalidad: MessageModality;
  /** The field list of the parsed modality, prefilled and editable. */
  fields: FormField[];
  /**
   * Both modality field lists, so the page's Modalidad control re-derives the
   * visible field set without a new parse. Only data that genuinely exists is
   * prefilled in the non-parsed list; the rest stays empty for the operator.
   */
  fieldsByModalidad: Record<MessageModality, FormField[]>;
  /** The panel's own province options, so the select can never offer a wrong one. */
  provinces: { code: string; name: string }[];
  warnings: WarningItem[];
  carrier: string;
}

export type AnalyzeResponse = AnalyzeRejected | AnalyzeParsed;

function messageOfMissing(label: string, anchor: string | undefined): string {
  const where = anchor === undefined ? '' : ` (campo del panel: ${anchor})`;
  return `el mensaje no trae la línea «${label}»${where}`;
}

function warningItem(warning: ParseWarning): WarningItem {
  return {
    code: warning.code,
    anchor: warning.anchor === undefined ? null : warning.anchor,
    message: warning.message,
  };
}

/**
 * Parses one pasted message (S1, S2).
 *
 * A rejection carries the parser's own reasons verbatim: the operator has to see
 * *why* the message was refused, not a generic failure.
 */
export function analyzeMessage(message: string): AnalyzeResponse {
  const parsed = parseMessage(message);
  if (!parsed.ok) {
    return {
      status: 'rejected',
      missing: parsed.missing.map((item) => ({
        field: item.field,
        label: item.label,
        reason: messageOfMissing(item.label, item.anchor),
      })),
      invalid: parsed.invalid.map((item) => ({
        field: item.field,
        label: item.label,
        value: item.value,
        reason: item.reason,
      })),
      unknownLabels: [...parsed.unknownLabels],
    };
  }

  const fieldsByModalidad = formFieldsForBothModalities(parsed.value, DEFAULT_CONFIG);

  return {
    status: 'parsed',
    modalidad: parsed.value.modality,
    fields: fieldsByModalidad[parsed.value.modality],
    fieldsByModalidad,
    provinces: PROVINCE_OPTIONS.map((option) => ({ code: option.code, name: option.name })),
    warnings: parsed.warnings.map(warningItem),
    carrier: CARRIER_NAME,
  };
}

// ----------------------------------------------------------------------- run

export type RunMode = 'create';

/**
 * What the page posts to `/api/run`.
 *
 * Just the message, the values on screen and the mode — `create`, the only run
 * path in the UI (`Probar en seco` was removed: the executor's dry run remains
 * a dev-tool/harness capability, never a page action). No hash to echo back, no
 * token to type: those were the creation ceremony, and creation costs nothing.
 */
export interface RunInput {
  message: string;
  form: FormValues;
  mode: RunMode;
}

/** A refusal raised by a gate that prevents a duplicate shipment. */
export type RefusalStage = 'prior-attempt';

export interface RefusedResponse {
  status: 'refused';
  stage: RefusalStage;
  reason: string;
  details: string[];
}

export interface CreatedResponse {
  status: 'created';
  shipmentId: string;
  statusBadges: string[];
  cost: { summary: string | null; detail: string | null };
  labelUnpaid: {
    /** True when all three structural checks hold (id, badge, label control). */
    proven: boolean;
    /** `null` when proven; otherwise the reason the proof does not hold. */
    problem: string | null;
    details: string[];
  };
  reportPath: string;
  detailScreenshot: string | null;
  recordPath: string;
  outcomePath: string;
  /** Wall-clock duration of the run in ms, from the journey's own start to finish. */
  durationMs: number | null;
}

export interface UnknownResponse {
  status: 'unknown';
  reason: string;
  details: string[];
  matches: string[];
  interpretation: string;
  recordPath: string;
  outcomePath: string;
  note: string;
  /** Wall-clock duration of the run in ms, from the journey's own start to finish. */
  durationMs: number | null;
}

/**
 * A pre-click abort (R10 as amended): the run stopped before `Crear envío`, so
 * nothing was created, the record was resolved automatically as `not-created`,
 * and the message can run again without any human reconciliation.
 */
export interface NotCreatedResponse {
  status: 'not-created';
  /** The pre-click stage the run reached, as the executor named it. */
  stage: string;
  reason: string;
  details: string[];
  recordPath: string;
  outcomePath: string;
  note: string;
  /** Wall-clock duration of the run in ms, up to and including the abort. */
  durationMs: number | null;
}

export interface FailedResponse {
  status: 'failed';
  reason: string;
  /** The executor's own details, verbatim, so the real cause is never summarized away. */
  details: string[];
  /** The record file to inspect, when one was already written. */
  recordPath: string | null;
  note: string;
  /** Wall-clock duration of the run in ms, or `null` when nothing ran to time. */
  durationMs: number | null;
}

export type RunResponse =
  | { status: 'invalid-form'; errors: FormIssue[] }
  | RefusedResponse
  | CreatedResponse
  | UnknownResponse
  | NotCreatedResponse
  | FailedResponse;

const SUMMARY_MODALITY_CARD = 'Modalidad de envío';
const DETAIL_SHIPMENT_CARD = 'Datos del envío';

function cardText(cards: readonly CardReadback[], title: string): string | null {
  return cards.find((card) => card.title === title)?.text ?? null;
}

/**
 * The run's own wall-clock duration, in milliseconds, measured where the journey
 * begins and ends: the executor reports it, so it includes the real panel time.
 * A fallback derives it from the executor's own timestamps; when neither exists
 * (a fixture, or an executor that never returned), `null`.
 */
function executorDurationMs(result: CreateRunResult): number | null {
  if (typeof result.durationMs === 'number' && Number.isFinite(result.durationMs) && result.durationMs >= 0) {
    return result.durationMs;
  }
  const ms = Date.parse(result.finishedAt) - Date.parse(result.startedAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/** Elapsed since `runAttempt` began — the honest number when the executor threw. */
function elapsedMs(startedAtMs: number): number | null {
  const ms = Date.now() - startedAtMs;
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function recordNote(recordPath: string): string {
  return `el registro ${recordPath} queda attempted-unresolved a propósito: revisá la lista de envíos antes de repetir este mensaje`;
}

/**
 * Runs one attempt.
 *
 * Order matters and mirrors the CLI minus its two human gates: rebuild the
 * payload from the values on screen, fingerprint the message, read the records,
 * refuse an unresolved or already-created attempt for that message, then write
 * the pre-click record and touch the panel. Create is the only run path in the
 * UI: the executor's dry run serves the dev tools and the harness, never this
 * route.
 */
export async function runAttempt(input: RunInput, deps: ActionDeps): Promise<RunResponse> {
  // The wall clock for the whole attempt starts before anything is dispatched,
  // so even a run that never reaches the executor reports how long it took.
  const startedAtMs = Date.now();
  const built = requestFromForm(input.form);
  if (!built.ok) return { status: 'invalid-form', errors: built.errors };

  const request: AnyShipmentRequest = built.value;
  // Integrity only: the executor recomputes this from the panel readback, so a
  // page that shows one payload and a panel that receives another is caught.
  // Sucursal runs the exact same gates as domicilio: the refusal is gone.
  const payloadHash = computeAnyApprovalHash(request);
  const messageHash = messageFingerprint(input.message);

  let records: ExistingRun[];
  try {
    records = await loadRecords(deps);
  } catch (error) {
    return refusalOf('prior-attempt', error);
  }

  // The window is read on every attempt and never cached, so a change on disk
  // applies to the next run (S4). With no injected path the store returns its
  // in-code defaults and reads nothing, so a test cannot pick up a file from the
  // working directory; every unreadable shape also resolves to the disabled
  // window (S2). Either way this read cannot refuse a run by itself.
  let windowHours: number;
  try {
    const settings = await loadSettingsAt(deps.settingsPath);
    windowHours = settings.duplicateWindowHours;
    assertNoBlockingPriorAttempt(records, messageHash, windowHours);
  } catch (error) {
    return refusalOf('prior-attempt', error);
  }
  const note = openPriorAttemptNote(records, messageHash, windowHours);

  return await create(request, messageHash, payloadHash, deps, startedAtMs);
}

async function create(
  request: AnyShipmentRequest,
  messageHash: string,
  payloadHash: string,
  deps: ActionDeps,
  startedAtMs: number,
): Promise<RunResponse> {
  const runId = `${stamp()}-${messageHash.slice(0, 12)}`;
  const paths = pathsFor(deps, runId);
  const recordPath = paths.record;
  const outcomePath = paths.outcome;
  const store = storeOf(deps);

  try {
    await writeAttempt(deps, {
      runId,
      recordedAt: new Date().toISOString(),
      messageFile: '(pasted in the UI)',
      messageHash,
      approvalHash: payloadHash,
      payload:
        request.modality === 'sucursal'
          ? sucursalApprovalPayloadFromRequest(request, SUCURSAL_CARRIER_NAME)
          : approvalPayloadFromRequest(request, CARRIER_NAME),
      // No confirmation: this surface has no typed token, by design (R10 as
      // amended). The CLI still records the one it asks for.
      status: 'attempted-unresolved',
      note: 'written before the click; whether the button was clicked is only known to the process that died',
    });
  } catch (error) {
    return {
      status: 'failed',
      reason: `the run record could not be written, so the click was not attempted: ${messageOf(error)}`,
      details: [],
      recordPath: null,
      note:
        store === null
          ? `revisá los permisos de ${deps.recordDir}`
          : `revisá el almacén de registros: ${recordPath}`,
      durationMs: null,
    };
  }

  let result: CreateRunResult;
  try {
    result = await deps.executor.runCreate({ request, approvedPayloadHash: payloadHash });
  } catch (error) {
    if (error instanceof UnknownOutcomeError) {
      const durationMs = elapsedMs(startedAtMs);
      await writeOutcome(deps, {
        runId,
        finishedAt: new Date().toISOString(),
        status: 'unknown',
        shipmentId: null,
        costShown: { summaryModality: null, detailShipmentData: null },
        buyButtonVisible: false,
        buyCardText: null,
        reconciliation: null,
        reportPath: '',
        recordedBy: 'executor',
        durationMs,
      });
      return {
        status: 'unknown',
        reason: reasonOf(error),
        details: detailsOf(error),
        matches: [],
        interpretation: 'the run stopped before any reconciliation could be read',
        recordPath,
        outcomePath,
        note: `compará a mano la lista de envíos con el registro ${recordPath}. No se reintenta nada.`,
        durationMs,
      };
    }

    if (error instanceof PreClickAbortError) {
      // R10 as amended: the click is the only action that can create a
      // shipment, so an abort before it resolves itself as `not-created`. The
      // pre-click record stays on disk (crash visibility); only the resolution
      // is automatic, and the message can run again with no human step.
      const durationMs = elapsedMs(startedAtMs);
      await writeOutcome(deps, {
        runId,
        finishedAt: new Date().toISOString(),
        status: 'not-created',
        shipmentId: null,
        costShown: { summaryModality: null, detailShipmentData: null },
        buyButtonVisible: false,
        buyCardText: null,
        reconciliation: null,
        reportPath: '',
        recordedBy: 'executor',
        reason: `aborted before the create click, at: ${error.stage}`,
        durationMs,
      });
      return {
        status: 'not-created',
        stage: error.stage,
        reason: reasonOf(error),
        details: detailsOf(error),
        recordPath,
        outcomePath,
        note: 'no se hizo ningún click: nada se creó. La corrida quedó resuelta como «sin crear» y este mensaje se puede repetir.',
        durationMs,
      };
    }

    return {
      status: 'failed',
      reason: reasonOf(error),
      details: detailsOf(error),
      recordPath,
      note: recordNote(recordPath),
      durationMs: elapsedMs(startedAtMs),
    };
  }

  if (result.outcome === 'unknown') {
    const reconciliation = result.reconciliation;
    const durationMs = executorDurationMs(result);
    await writeOutcome(deps, {
      runId,
      finishedAt: result.finishedAt,
      status: 'unknown',
      shipmentId: null,
      costShown: { summaryModality: null, detailShipmentData: null },
      buyButtonVisible: false,
      buyCardText: null,
      reconciliation,
      reportPath: result.reportPath,
      recordedBy: 'executor',
      durationMs,
    });
    return {
      status: 'unknown',
      reason: 'the create button was clicked once and the shipment detail page was never reached',
      details: [`report: ${result.reportPath}`],
      matches: [...reconciliation.matches],
      interpretation: reconciliation.interpretation,
      recordPath,
      outcomePath,
      note: `una sola lectura de conciliación es evidencia, no un veredicto. Revisá la lista de envíos y resolvé ${outcomePath} a mano.`,
      durationMs,
    };
  }

  const shipment = result.shipment;
  const durationMs = executorDurationMs(result);
  // Only the domicilio journey has a summary screen; sucursal goes from screen
  // Q straight to the detail page, so its summary cost card does not exist.
  const cost = {
    summaryModality: 'summary' in result.journey ? cardText(result.journey.summary.cards, SUMMARY_MODALITY_CARD) : null,
    detailShipmentData: cardText(shipment.cards, DETAIL_SHIPMENT_CARD),
  };

  await writeOutcome(deps, {
    runId,
    finishedAt: result.finishedAt,
    status: 'created',
    shipmentId: shipment.shipmentId,
    costShown: cost,
    buyButtonVisible: shipment.buyButtonVisible,
    buyCardText: shipment.buyCardText,
    reconciliation: null,
    reportPath: result.reportPath,
    recordedBy: 'executor',
    durationMs,
  });

  const problem = labelUnpaidProblem(shipment);

  return {
    status: 'created',
    shipmentId: shipment.shipmentId,
    statusBadges: [...shipment.statusBadges],
    cost: { summary: cost.summaryModality, detail: cost.detailShipmentData },
    labelUnpaid: {
      proven: problem === null,
      problem: problem === null ? null : problem.message,
      details: problem === null ? [] : problem.details,
    },
    reportPath: result.reportPath,
    detailScreenshot: result.detailScreenshot,
    recordPath,
    outcomePath,
    durationMs,
  };
}

async function writeOutcome(deps: ActionDeps, outcome: RunOutcomeRecord): Promise<void> {
  try {
    const store = storeOf(deps);
    if (store === null) await writeOutcomeRecord(deps.recordDir, outcome);
    else await store.writeOutcome(outcome);
  } catch {
    // The attempt record is the one that matters for the gate; a missing outcome
    // keeps the run fail-closed, which is the safe direction.
  }
}

// ---------------------------------------------------------- human resolution

export type HumanResolutionStatus = 'not-created' | 'created';

export type ResolveRunRefusal = 'invalid' | 'not-found' | 'already-resolved' | 'failed';

export type ResolveRunResult =
  | {
      ok: true;
      /** The action's own word, symmetric with `RunResponse.status`. */
      status: 'resolved';
      outcome: RunOutcomeRecord;
      recordPath: string;
      outcomePath: string;
    }
  | {
      ok: false;
      /** The refusal kind, also available as `kind` for the route's status map. */
      status: ResolveRunRefusal;
      kind: ResolveRunRefusal;
      reason: string;
    };

/** A file-name-safe run id: the two stores use it as a key/path component. */
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function usableRunId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    RUN_ID_PATTERN.test(value) &&
    !value.includes('..')
  );
}

function refusal(kind: ResolveRunRefusal, reason: string): ResolveRunResult {
  return { ok: false, status: kind, kind, reason };
}

/**
 * The operator's own reconciliation of an open run (S7).
 *
 * This is the human resolution the gate has always demanded, not a bypass: it
 * writes exactly one outcome onto an existing attempt, through the store in
 * force, with `recordedBy: 'human'`. A run that already has a `created` or
 * `not-created` outcome refuses a second resolution; an `unknown` outcome is
 * still open, so it can be resolved. `created` needs the shipment id the
 * operator read in the panel.
 */
export async function resolveRun(input: unknown, deps: ActionDeps): Promise<ResolveRunResult> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return refusal('invalid', 'the body must be a JSON object');
  }
  const body = input as Record<string, unknown>;

  const runId = body['runId'];
  if (!usableRunId(runId)) {
    return refusal(
      'invalid',
      'runId must be a non-empty string of at most 128 letters, digits, dots, dashes or underscores, with no path traversal',
    );
  }

  const status = body['status'];
  if (status !== 'created' && status !== 'not-created') {
    return refusal('invalid', 'status must be "created" or "not-created"');
  }

  const rawShipmentId = body['shipmentId'];
  let shipmentId: string | null = null;
  if (status === 'created') {
    if (typeof rawShipmentId !== 'string' || rawShipmentId.trim() === '') {
      return refusal('invalid', 'a created resolution needs the non-empty shipmentId that exists in the panel');
    }
    shipmentId = rawShipmentId.trim();
  } else if (rawShipmentId !== undefined && rawShipmentId !== null && rawShipmentId !== '') {
    return refusal('invalid', 'a not-created resolution takes no shipmentId');
  }

  let records: ExistingRun[];
  try {
    records = await loadRecords(deps);
  } catch (error) {
    return refusal('failed', `the run records could not be read: ${messageOf(error)}`);
  }

  const record = records.find((candidate) => candidate.runId === runId);
  if (record === undefined) {
    return refusal('not-found', `no run ${runId} exists`);
  }
  if (
    record.outcome !== null &&
    (record.outcome.status === 'created' || record.outcome.status === 'not-created')
  ) {
    return refusal(
      'already-resolved',
      `run ${runId} is already resolved as ${record.outcome.status}; a second resolution is refused`,
    );
  }

  const outcome: RunOutcomeRecord = {
    runId,
    finishedAt: new Date().toISOString(),
    status,
    shipmentId,
    costShown: { summaryModality: null, detailShipmentData: null },
    buyButtonVisible: false,
    buyCardText: null,
    reconciliation: null,
    reportPath: '',
    recordedBy: 'human',
  };

  const paths = pathsFor(deps, runId);
  try {
    const store = storeOf(deps);
    if (store === null) await writeOutcomeRecord(deps.recordDir, outcome);
    else await store.writeOutcome(outcome);
  } catch (error) {
    return refusal('failed', `the human outcome could not be written: ${messageOf(error)}`);
  }

  return {
    ok: true,
    status: 'resolved',
    outcome,
    recordPath: paths.record,
    outcomePath: paths.outcome,
  };
}
