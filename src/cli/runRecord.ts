/**
 * The durable run record (plan §6: the ledger is written *before* the panel is
 * touched, so an interrupted run is visible instead of silent).
 *
 * Two files per run, both plain JSON under `artifacts/run-records/` (git-ignored,
 * like everything else in `artifacts/`):
 *
 * - `<runId>.json` — written **before** the `Crear envío` click. It holds the
 *   timestamp, the message hash, the payload hash, the full payload and — when the
 *   CLI asked for one — the confirmation the operator typed. If the process dies
 *   mid-click, this is the only trace that a shipment may have been created.
 * - `<runId>.outcome.json` — added only once an outcome is known: `created` with
 *   the `#EM<number>`, `unknown` with the single reconciliation report, or —
 *   written by the executor itself (R10 as amended) — `not-created` with a short
 *   reason naming the stage, when the run aborted **before** the create click.
 *   A human adds `not-created` by hand only for the genuinely open records:
 *   clicked-but-unknown ones, after checking the shipment list.
 *
 * A record without an outcome file is `attempted-unresolved` and blocks any new
 * run for the same message hash (`assertNoBlockingPriorAttempt`). Reading is
 * fail-closed: an unparseable record aborts the run instead of quietly
 * disappearing from the gate.
 *
 * This module is the public façade. The storage seam and the default file
 * backend live in `./runStore`; the legacy exports here keep their original
 * signatures so every caller can migrate independently.
 */
import type { ApprovalPayload, SucursalApprovalPayload } from '../executor/approval';
import type { ExistingRun, RunOutcomeStatus } from './gates';
import { fileRunStore } from './runStore';

export { attemptRecordPath, outcomeRecordPath } from './runStore';

/** Where run records live. Fixed: no environment variable, no flag. */
export const RUN_RECORD_DIR = 'artifacts/run-records';

/** The pre-click record. Never rewritten: the outcome goes in its own file. */
export interface ApprovalRunRecord {
  runId: string;
  recordedAt: string;
  messageFile: string;
  /** sha-256 of the message text (line-ending churn normalized away). */
  messageHash: string;
  /** sha-256 of the approved payload — the same value the executor re-checks. */
  approvalHash: string;
  /** The full approved payload, not just its hash. Either modality's shape. */
  payload: ApprovalPayload | SucursalApprovalPayload;
  /**
   * The token the CLI asks the operator to type. **Absent** for the local page,
   * where creating a shipment needs no ceremony (R10 as amended); `loadRunRecords`
   * already tolerates a record without it.
   */
  confirmation?: { expected: string; typed: string };
  status: 'attempted-unresolved';
  note: string;
}

/** What the panel had to say about the run, once it said anything at all. */
export interface RunOutcomeRecord {
  runId: string;
  finishedAt: string;
  status: RunOutcomeStatus;
  shipmentId: string | null;
  costShown: { summaryModality: string | null; detailShipmentData: string | null };
  /** `Comprar` visibility: it is asserted, never clicked. */
  buyButtonVisible: boolean;
  buyCardText: string | null;
  reconciliation: unknown;
  reportPath: string;
  recordedBy: 'executor' | 'human';
  /**
   * For an executor-recorded `not-created`: the pre-click stage the run
   * reached (`aborted before the create click, at: ...`). Absent on records
   * written by humans and on `created`/`unknown` records.
   */
  reason?: string | null;
  /**
   * The run's wall-clock duration in milliseconds, measured where the journey
   * begins and ends (the executor, or the caller that dispatched it). Optional:
   * records written before the field existed and records written by hand do not
   * carry it, and every reader treats a missing or unusable value as unknown.
   */
  durationMs?: number | null;
}

/** Writes the pre-click record and returns its path. */
export async function writeAttemptRecord(dir: string, record: ApprovalRunRecord): Promise<string> {
  return fileRunStore(dir).writeAttempt(record);
}

/** Adds the outcome next to the pre-click record. The pre-click file is left intact. */
export async function writeOutcomeRecord(dir: string, outcome: RunOutcomeRecord): Promise<string> {
  return fileRunStore(dir).writeOutcome(outcome);
}

/**
 * Reads every run record in `dir`, joining each pre-click record with its outcome
 * when one exists. A missing directory is "no attempts". An unreadable or
 * malformed file is a hard refusal: dropping it would silently reopen the gate
 * for a message that may already have a shipment.
 */
export async function loadRunRecords(dir: string): Promise<ExistingRun[]> {
  return fileRunStore(dir).loadAll();
}
