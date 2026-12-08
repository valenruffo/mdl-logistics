/**
 * Store-agnostic conformance for the run-record storage seam.
 *
 * The same runner is meant to be called unchanged by every future backend. The
 * harness supplies only backend-specific plumbing: how to seed malformed raw
 * documents, how to read the bytes behind a label, and what exact labels the
 * backend promises.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { GateRefused } from '../../src/cli/gates';
import {
  attemptRecordPath,
  outcomeRecordPath,
  type ApprovalRunRecord,
  type RunOutcomeRecord,
} from '../../src/cli/runRecord';
import {
  fileRunStore,
  ORPHAN_OUTCOME_PROBLEM,
  type RunStore,
} from '../../src/cli/runStore';

export interface RunStoreConformanceHarness {
  readonly store: RunStore;
  /** Writes an unparseable/raw attempt document without using the store API. */
  writeRawAttempt(runId: string, contents: string): Promise<void>;
  /** Writes an unparseable/raw outcome document without using the store API. */
  writeRawOutcome(runId: string, contents: string): Promise<void>;
  /** Reads the stored representation behind a label returned by the store. */
  readRaw(label: string): Promise<string>;
  /** The exact human-readable labels this backend promises for a run. */
  expectedLabels(runId: string): { record: string; outcome: string };
  dispose(): Promise<void>;
}

export type RunStoreConformanceFactory = () => Promise<RunStoreConformanceHarness>;

const ATTEMPT_STAMP = '2026-01-01T00:00:00.000Z';
const OUTCOME_STAMP = '2026-01-01T00:05:00.000Z';

function attempt(runId: string): ApprovalRunRecord {
  return {
    runId,
    recordedAt: ATTEMPT_STAMP,
    messageFile: 'message.txt',
    messageHash: 'a'.repeat(64),
    approvalHash: 'b'.repeat(64),
    payload: { fixture: true } as unknown as ApprovalRunRecord['payload'],
    confirmation: { expected: '1901 crear', typed: '1901 crear' },
    status: 'attempted-unresolved',
    note: 'written before the create click',
  };
}

function outcome(runId: string): RunOutcomeRecord {
  return {
    runId,
    finishedAt: OUTCOME_STAMP,
    status: 'created',
    shipmentId: '#EM1053',
    costShown: { summaryModality: 'Andreani — $ 8.500', detailShipmentData: 'Costo $ 8.500' },
    buyButtonVisible: true,
    buyCardText: 'tracking appears after printing',
    reconciliation: null,
    reportPath: 'artifacts/executor-1/create-run.json',
    recordedBy: 'executor',
  };
}

function isGateRefusal(pattern: RegExp): (error: unknown) => boolean {
  return (error: unknown) => error instanceof GateRefused && pattern.test(error.message);
}

async function withHarness(
  factory: RunStoreConformanceFactory,
  run: (harness: RunStoreConformanceHarness) => Promise<void>,
): Promise<void> {
  const harness = await factory();
  try {
    await run(harness);
  } finally {
    await harness.dispose();
  }
}

/**
 * Registers the rules every RunStore backend must satisfy. A future adapter
 * calls this function unchanged and supplies only its own harness factory.
 */
export function runStoreConformance(name: string, factory: RunStoreConformanceFactory): void {
  test(name, async (suite) => {
    await suite.test('a missing store reads as no attempts', async () => {
      await withHarness(factory, async ({ store }) => {
        assert.deepEqual(await store.loadAll(), []);
        assert.deepEqual(await store.listDocuments(), []);
      });
    });

    await suite.test('listDocuments joins the attempt and its outcome', async () => {
      await withHarness(factory, async ({ store }) => {
        await store.writeAttempt(attempt('run-doc-join'));
        await store.writeOutcome(outcome('run-doc-join'));

        assert.deepEqual(await store.listDocuments(), [
          {
            runId: 'run-doc-join',
            attempt: attempt('run-doc-join'),
            outcome: outcome('run-doc-join'),
            problems: [],
          },
        ]);
      });
    });

    await suite.test('listDocuments keeps an orphan outcome with a problem', async () => {
      await withHarness(factory, async ({ store, writeRawOutcome }) => {
        await writeRawOutcome('run-doc-orphan', JSON.stringify(outcome('run-doc-orphan')));

        const documents = await store.listDocuments();
        assert.equal(documents.length, 1);
        const [document] = documents;
        assert.ok(document);
        assert.equal(document.runId, 'run-doc-orphan');
        assert.equal(document.attempt, null);
        assert.deepEqual(document.outcome, outcome('run-doc-orphan'));
        assert.deepEqual(document.problems, [ORPHAN_OUTCOME_PROBLEM]);
      });
    });

    await suite.test('listDocuments reports malformed attempts and outcomes instead of throwing', async () => {
      await withHarness(factory, async ({ store, writeRawAttempt, writeRawOutcome }) => {
        await writeRawAttempt('run-doc-broken', '{ this is not json');
        await store.writeAttempt(attempt('run-doc-broken-outcome'));
        await writeRawOutcome('run-doc-broken-outcome', '{ this is not json');

        const documents = await store.listDocuments();
        const brokenAttempt = documents.find((document) => document.runId === 'run-doc-broken');
        assert.ok(brokenAttempt);
        assert.equal(brokenAttempt.attempt, null);
        assert.ok(brokenAttempt.problems.length > 0);

        const brokenOutcome = documents.find(
          (document) => document.runId === 'run-doc-broken-outcome',
        );
        assert.ok(brokenOutcome);
        assert.deepEqual(brokenOutcome.attempt, attempt('run-doc-broken-outcome'));
        assert.equal(brokenOutcome.outcome, null);
        assert.ok(brokenOutcome.problems.length > 0);
      });
    });

    await suite.test('an attempt without an outcome is unresolved, and an outcome joins it', async () => {
      await withHarness(factory, async ({ store }) => {
        await store.writeAttempt(attempt('run-join'));

        const [unresolved] = await store.loadAll();
        assert.ok(unresolved);
        assert.equal(unresolved.runId, 'run-join');
        assert.equal(unresolved.outcome, null);

        await store.writeOutcome(outcome('run-join'));
        const [joined] = await store.loadAll();
        assert.ok(joined);
        assert.equal(joined.runId, 'run-join');
        assert.deepEqual(joined.outcome, {
          status: 'created',
          finishedAt: OUTCOME_STAMP,
          shipmentId: '#EM1053',
        });
      });
    });

    await suite.test('a malformed attempt refuses fail-closed', async () => {
      await withHarness(factory, async ({ store, writeRawAttempt }) => {
        await writeRawAttempt('run-broken', '{ this is not json');

        await assert.rejects(
          () => store.loadAll(),
          isGateRefusal(/the run record .* could not be parsed/i),
        );
      });
    });

    await suite.test('a malformed outcome refuses as unresolved instead of disappearing', async () => {
      await withHarness(factory, async ({ store, writeRawOutcome }) => {
        await store.writeAttempt(attempt('run-broken-outcome'));
        await writeRawOutcome('run-broken-outcome', '{ this is not json');

        await assert.rejects(
          () => store.loadAll(),
          (error: unknown) => {
            assert.ok(error instanceof GateRefused);
            assert.match(error.message, /the run outcome .* could not be parsed/i);
            assert.ok(
              error.details.some((detail) => /treated as unresolved/i.test(detail)),
              'the fail-closed reason must say that the open outcome still blocks the run',
            );
            return true;
          },
        );
      });
    });

    await suite.test('an unusable outcome status refuses', async () => {
      await withHarness(factory, async ({ store, writeRawOutcome }) => {
        await store.writeAttempt(attempt('run-bad-status'));
        await writeRawOutcome(
          'run-bad-status',
          `${JSON.stringify({ runId: 'run-bad-status', status: 'cancelled' })}\n`,
        );

        await assert.rejects(
          () => store.loadAll(),
          isGateRefusal(/the run outcome .* has an unusable status/i),
        );
      });
    });

    await suite.test('an outcome never rewrites the attempt and both labels name their own record', async () => {
      await withHarness(factory, async (harness) => {
        const { store } = harness;
        const runId = 'run-labels';

        const attemptLabel = await store.writeAttempt(attempt(runId));
        const attemptBefore = await harness.readRaw(attemptLabel);
        const outcomeLabel = await store.writeOutcome(outcome(runId));
        const attemptAfter = await harness.readRaw(attemptLabel);

        assert.equal(attemptAfter, attemptBefore, 'the pre-click document must be append-only');
        assert.notEqual(outcomeLabel, attemptLabel);

        const labels = store.describe(runId);
        assert.deepEqual(labels, { record: attemptLabel, outcome: outcomeLabel });
        assert.deepEqual(labels, harness.expectedLabels(runId));
        assert.ok(labels.record.includes(runId), 'the record label must identify its run');
        assert.ok(labels.outcome.includes(runId), 'the outcome label must identify its run');
      });
    });

    await suite.test('ordering across runs is stable and matches the legacy file ordering', async () => {
      await withHarness(factory, async ({ store }) => {
        for (const runId of ['run-2', 'run-10', 'run-1']) {
          await store.writeAttempt(attempt(runId));
        }
        await store.writeOutcome(outcome('run-10'));

        const first = (await store.loadAll()).map((record) => record.runId);
        const second = (await store.loadAll()).map((record) => record.runId);

        assert.deepEqual(first, ['run-1', 'run-10', 'run-2']);
        assert.deepEqual(second, first);
      });
    });
  });
}

async function fileHarness(): Promise<RunStoreConformanceHarness> {
  const dir = await mkdtemp(path.join(tmpdir(), 'mdl-run-store-conformance-'));

  return {
    store: fileRunStore(dir),
    async writeRawAttempt(runId, contents) {
      await mkdir(dir, { recursive: true });
      await writeFile(attemptRecordPath(dir, runId), contents, 'utf8');
    },
    async writeRawOutcome(runId, contents) {
      await mkdir(dir, { recursive: true });
      await writeFile(outcomeRecordPath(dir, runId), contents, 'utf8');
    },
    async readRaw(label) {
      return readFile(label, 'utf8');
    },
    expectedLabels(runId) {
      return {
        record: attemptRecordPath(dir, runId),
        outcome: outcomeRecordPath(dir, runId),
      };
    },
    async dispose() {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

runStoreConformance('file run store', fileHarness);