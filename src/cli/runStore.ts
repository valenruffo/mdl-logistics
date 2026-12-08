/**
 * Storage seam for the two durable documents of one run.
 *
 * The gate reads attempts and their outcomes through `RunStore`; backends only
 * decide where those documents live. The file backend below is the default and
 * preserves the original `artifacts/run-records/` layout and fail-closed read
 * semantics. Nothing here changes a gate rule.
 */
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';

import { GateRefused, type ExistingRun, type RunOutcomeStatus } from './gates';
import type { ApprovalRunRecord, RunOutcomeRecord } from './runRecord';

const OUTCOME_SUFFIX = '.outcome.json';
const ATTEMPT_SUFFIX = '.json';

/** The storage operations the gate and its callers need, wherever they live. */
export interface RunStore {
  loadAll(): Promise<ExistingRun[]>;
  writeAttempt(record: ApprovalRunRecord): Promise<string>;
  writeOutcome(outcome: RunOutcomeRecord): Promise<string>;
  describe(runId: string): { record: string; outcome: string };
}

export function attemptRecordPath(dir: string, runId: string): string {
  return `${dir}/${runId}${ATTEMPT_SUFFIX}`;
}

export function outcomeRecordPath(dir: string, runId: string): string {
  return `${dir}/${runId}${OUTCOME_SUFFIX}`;
}

const OUTCOME_STATUSES: readonly RunOutcomeStatus[] = ['created', 'unknown', 'not-created'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textOf(source: Record<string, unknown>, key: string): string | null {
  const value = source[key];
  return typeof value === 'string' ? value : null;
}

function isMissingFile(error: unknown): boolean {
  return isRecord(error) && error['code'] === 'ENOENT';
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

async function readOutcome(path: string): Promise<ExistingRun['outcome']> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, { encoding: 'utf8' }));
  } catch (error) {
    throw new GateRefused(`the run outcome ${path} could not be parsed`, [
      describeError(error),
      'an unreadable outcome is treated as unresolved, and an unreadable record stops the run',
    ]);
  }

  if (!isRecord(parsed)) {
    throw new GateRefused(`the run outcome ${path} could not be parsed`, ['expected a JSON object']);
  }

  const status = textOf(parsed, 'status');
  if (status === null || !OUTCOME_STATUSES.includes(status as RunOutcomeStatus)) {
    throw new GateRefused(`the run outcome ${path} has an unusable status`, [
      `received: ${JSON.stringify(parsed['status'] ?? null)}`,
      `expected one of: ${OUTCOME_STATUSES.join(', ')}`,
    ]);
  }

  return {
    status: status as RunOutcomeStatus,
    finishedAt: textOf(parsed, 'finishedAt') ?? '(not recorded)',
    shipmentId: textOf(parsed, 'shipmentId'),
  };
}

async function loadAllFromDirectory(dir: string): Promise<ExistingRun[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    if (isMissingFile(error)) return [];
    throw new GateRefused(`could not read the run-record directory ${dir}`, [describeError(error)]);
  }

  const attempts = entries.filter((name) => name.endsWith(ATTEMPT_SUFFIX) && !name.endsWith(OUTCOME_SUFFIX)).sort();
  const outcomes = new Set(entries.filter((name) => name.endsWith(OUTCOME_SUFFIX)));

  const records: ExistingRun[] = [];
  for (const name of attempts) {
    const runId = name.slice(0, -ATTEMPT_SUFFIX.length);
    const path = `${dir}/${name}`;

    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(path, { encoding: 'utf8' }));
    } catch (error) {
      throw new GateRefused(`the run record ${path} could not be parsed`, [
        describeError(error),
        'the record may describe a shipment that already exists, so the run stops instead of guessing',
      ]);
    }

    if (!isRecord(parsed) || textOf(parsed, 'messageHash') === null || textOf(parsed, 'approvalHash') === null) {
      throw new GateRefused(`the run record ${path} could not be parsed`, [
        'expected an object with at least messageHash and approvalHash',
        'the record may describe a shipment that already exists, so the run stops instead of guessing',
      ]);
    }

    const confirmation = isRecord(parsed['confirmation']) ? parsed['confirmation'] : null;
    const record: ExistingRun = {
      runId: textOf(parsed, 'runId') ?? runId,
      recordedAt: textOf(parsed, 'recordedAt') ?? '(not recorded)',
      messageHash: textOf(parsed, 'messageHash') ?? '',
      approvalHash: textOf(parsed, 'approvalHash') ?? '',
      confirmationToken:
        confirmation === null
          ? ''
          : (textOf(confirmation, 'typed') ?? textOf(confirmation, 'expected') ?? ''),
      outcome: null,
    };

    const outcomeName = `${runId}${OUTCOME_SUFFIX}`;
    if (outcomes.has(outcomeName)) {
      records.push({ ...record, outcome: await readOutcome(`${dir}/${outcomeName}`) });
    } else {
      records.push(record);
    }
  }

  return records;
}

/**
 * The default backend: today's two JSON files per run under `dir`.
 *
 * Reads are fail-closed for the gate: a missing directory is no attempts, while
 * an unparseable record or an unusable outcome aborts instead of disappearing.
 */
export function fileRunStore(dir: string): RunStore {
  return {
    async loadAll(): Promise<ExistingRun[]> {
      return loadAllFromDirectory(dir);
    },

    async writeAttempt(record: ApprovalRunRecord): Promise<string> {
      await mkdir(dir, { recursive: true });
      const target = attemptRecordPath(dir, record.runId);
      await writeFile(target, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8' });
      return target;
    },

    async writeOutcome(outcome: RunOutcomeRecord): Promise<string> {
      await mkdir(dir, { recursive: true });
      const target = outcomeRecordPath(dir, outcome.runId);
      await writeFile(target, `${JSON.stringify(outcome, null, 2)}\n`, { encoding: 'utf8' });
      return target;
    },

    describe(runId: string): { record: string; outcome: string } {
      return {
        record: attemptRecordPath(dir, runId),
        outcome: outcomeRecordPath(dir, runId),
      };
    },
  };
}