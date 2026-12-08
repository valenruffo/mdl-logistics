/**
 * S7: the operator resolves an open run from the console, through the store in
 * force, with `recordedBy: 'human'`.
 *
 * Everything is offline. The HTTP tests boot the real server with the shared
 * auth fixtures and a temporary record directory; the store test injects a fake
 * `RunStore`, so the write is asserted without a browser or a table.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { ExistingRun } from '../../src/cli/gates';
import {
  attemptRecordPath,
  outcomeRecordPath,
  writeAttemptRecord,
  writeOutcomeRecord,
  type RunOutcomeRecord,
} from '../../src/cli/runRecord';
import type { RunRecordDocument, RunStore } from '../../src/cli/runStore';
import { CLIENT_JS, startUiServer } from '../../src/ui/server';
import type { ActionDeps, UiExecutor } from '../../src/ui/actions';
import { TEST_AUTH, authFetch } from './auth-fixtures';

const RUN_ID = '2026-02-01T00-00-00-000Z-aaaaaaaaaaaa';
const OTHER_RUN_ID = '2026-02-01T00-00-00-000Z-bbbbbbbbbbbb';

const executor: UiExecutor = {
  runDryRun: async () => {
    throw new Error('the dry run is not part of this test');
  },
  runCreate: async () => {
    throw new Error('the executor is not part of this test');
  },
};

interface Box {
  root: string;
  recordDir: string;
  close(): Promise<void>;
}

async function box(name: string): Promise<Box> {
  const root = await mkdtemp(path.join(tmpdir(), `mdl-ui-resolve-${name}-`));
  return {
    root,
    recordDir: path.join(root, 'run-records'),
    close: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function writeAttempt(recordDir: string, runId: string): Promise<void> {
  await writeAttemptRecord(recordDir, {
    runId,
    recordedAt: '2026-02-01T00:00:00.000Z',
    messageFile: '(pasted in the UI)',
    messageHash: 'a'.repeat(64),
    approvalHash: 'b'.repeat(64),
    payload: { fixture: true } as never,
    status: 'attempted-unresolved',
    note: 'written before the click',
  });
}

function outcome(runId: string, status: 'created' | 'unknown' | 'not-created'): RunOutcomeRecord {
  return {
    runId,
    finishedAt: '2026-02-01T00:00:01.000Z',
    status,
    shipmentId: status === 'created' ? '#EM9999' : null,
    costShown: { summaryModality: null, detailShipmentData: null },
    buyButtonVisible: false,
    buyCardText: null,
    reconciliation: null,
    reportPath: '',
    recordedBy: 'executor',
  };
}

/** A store double. `listDocuments` feeds the console; the resolution path uses `loadAll`. */
function fakeStore(
  records: ExistingRun[],
  writes: RunOutcomeRecord[],
): RunStore {
  const store = {
    loadAll: async (): Promise<ExistingRun[]> => records.map((record) => ({ ...record })),
    writeAttempt: async (): Promise<string> => {
      throw new Error('the resolution path must not write an attempt');
    },
    writeOutcome: async (written: RunOutcomeRecord): Promise<string> => {
      writes.push(written);
      const target = records.find((record) => record.runId === written.runId);
      if (target !== undefined) {
        target.outcome = {
          status: written.status,
          finishedAt: written.finishedAt,
          shipmentId: written.shipmentId,
        };
      }
      return `fake:${written.runId} (outcome)`;
    },
    describe: (runId: string) => ({
      record: `fake:${runId}`,
      outcome: `fake:${runId} (outcome)`,
    }),
    listDocuments: async (): Promise<RunRecordDocument[]> =>
      records.map((record) => ({
        runId: record.runId,
        attempt: {
          runId: record.runId,
          recordedAt: record.recordedAt,
          messageHash: record.messageHash,
          approvalHash: record.approvalHash,
          status: 'attempted-unresolved',
        },
        outcome:
          record.outcome === null
            ? null
            : {
                runId: record.runId,
                finishedAt: record.outcome.finishedAt,
                status: record.outcome.status,
                shipmentId: record.outcome.shipmentId,
              },
        problems: [],
      })),
  };
  return store as RunStore;
}

function postResolve(url: string, body: unknown): Promise<Response> {
  return authFetch(`${url}/api/runs/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function withServer(
  deps: ActionDeps,
  run: (url: string) => Promise<void>,
): Promise<void> {
  const started = await startUiServer({ port: 0, deps, auth: TEST_AUTH });
  try {
    await run(started.url);
  } finally {
    await started.close();
  }
}

// --------------------------------------------------------------- validation

test('an anonymous resolution is refused', async () => {
  const target = await box('anonymous');
  try {
    await withServer({ executor, recordDir: target.recordDir }, async (url) => {
      const response = await fetch(`${url}/api/runs/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runId: RUN_ID, status: 'not-created' }),
      });
      assert.equal(response.status, 401);
      const body = (await response.json()) as { status: string };
      assert.equal(body.status, 'unauthorized');
    });
  } finally {
    await target.close();
  }
});

test('created without a shipment id is refused and writes nothing', async () => {
  const target = await box('no-shipment');
  try {
    await writeAttempt(target.recordDir, RUN_ID);
    await withServer({ executor, recordDir: target.recordDir }, async (url) => {
      const response = await postResolve(url, { runId: RUN_ID, status: 'created' });
      assert.equal(response.status, 400);
      const body = (await response.json()) as { status: string; reason: string };
      assert.equal(body.status, 'invalid');
      assert.match(body.reason, /shipmentId/);
    });
    await assert.rejects(readFile(outcomeRecordPath(target.recordDir, RUN_ID), 'utf8'));
  } finally {
    await target.close();
  }
});

test('an already-resolved run refuses a second resolution', async () => {
  const target = await box('already');
  try {
    await writeAttempt(target.recordDir, RUN_ID);
    await writeOutcomeRecord(target.recordDir, outcome(RUN_ID, 'created'));
    const before = await readFile(outcomeRecordPath(target.recordDir, RUN_ID), 'utf8');

    await withServer({ executor, recordDir: target.recordDir }, async (url) => {
      const response = await postResolve(url, { runId: RUN_ID, status: 'not-created' });
      assert.equal(response.status, 409);
      const body = (await response.json()) as { status: string; reason: string };
      assert.equal(body.status, 'already-resolved');
      assert.match(body.reason, /already resolved/);
    });

    const after = await readFile(outcomeRecordPath(target.recordDir, RUN_ID), 'utf8');
    assert.equal(after, before, 'the first human outcome is never rewritten');
  } finally {
    await target.close();
  }
});

test('an unknown run refuses', async () => {
  const target = await box('unknown');
  try {
    await withServer({ executor, recordDir: target.recordDir }, async (url) => {
      const response = await postResolve(url, { runId: OTHER_RUN_ID, status: 'not-created' });
      assert.equal(response.status, 404);
      const body = (await response.json()) as { status: string };
      assert.equal(body.status, 'not-found');
    });
  } finally {
    await target.close();
  }
});

test('a traversal-shaped run id is refused before any read', async () => {
  const target = await box('traversal');
  try {
    await withServer({ executor, recordDir: target.recordDir }, async (url) => {
      const response = await postResolve(url, { runId: '../outside', status: 'not-created' });
      assert.equal(response.status, 400);
      const body = (await response.json()) as { status: string };
      assert.equal(body.status, 'invalid');
    });
  } finally {
    await target.close();
  }
});

// ------------------------------------------------------------- the write

test('a valid resolution writes the human outcome through the injected store', async () => {
  const target = await box('fake-store');
  const writes: RunOutcomeRecord[] = [];
  const records: ExistingRun[] = [
    {
      runId: RUN_ID,
      recordedAt: '2026-02-01T00:00:00.000Z',
      messageHash: 'a'.repeat(64),
      approvalHash: 'b'.repeat(64),
      confirmationToken: '',
      outcome: null,
    },
  ];

  try {
    await withServer(
      { executor, recordDir: target.recordDir, runStore: fakeStore(records, writes) },
      async (url) => {
        const response = await postResolve(url, {
          runId: RUN_ID,
          status: 'created',
          shipmentId: '  #EM1234  ',
        });
        assert.equal(response.status, 200);
        const snapshot = (await response.json()) as {
          status: string;
          runs: { rows: Array<{ runId: string; unresolved: boolean; outcome: string | null; shipmentId: string | null }> };
        };
        assert.equal(snapshot.status, 'ok');
        const row = snapshot.runs.rows.find((candidate) => candidate.runId === RUN_ID);
        assert.ok(row, 'the answered snapshot already shows the resolved row');
        assert.equal(row.outcome, 'created');
        assert.equal(row.shipmentId, '#EM1234');
        assert.equal(row.unresolved, false);
      },
    );

    assert.equal(writes.length, 1, 'the human outcome went through the active store');
    const written = writes[0]!;
    assert.equal(written.runId, RUN_ID);
    assert.equal(written.status, 'created');
    assert.equal(written.shipmentId, '#EM1234', 'the typed id is trimmed, not reinterpreted');
    assert.equal(written.recordedBy, 'human');
    assert.deepEqual(written.costShown, { summaryModality: null, detailShipmentData: null });
    assert.equal(written.buyButtonVisible, false);
    assert.equal(written.buyCardText, null);
    assert.equal(written.reconciliation, null);
    assert.equal(written.reportPath, '');
    assert.ok(!Number.isNaN(Date.parse(written.finishedAt)), 'finishedAt is an ISO instant');
  } finally {
    await target.close();
  }
});

test('an unknown outcome is still open and can be resolved by a human', async () => {
  const target = await box('unknown-outcome');
  try {
    await writeAttempt(target.recordDir, RUN_ID);
    await writeOutcomeRecord(target.recordDir, outcome(RUN_ID, 'unknown'));

    await withServer({ executor, recordDir: target.recordDir }, async (url) => {
      const response = await postResolve(url, {
        runId: RUN_ID,
        status: 'created',
        shipmentId: '#EM4321',
      });
      assert.equal(response.status, 200);
    });

    const written = JSON.parse(
      await readFile(outcomeRecordPath(target.recordDir, RUN_ID), 'utf8'),
    ) as RunOutcomeRecord;
    assert.equal(written.status, 'created');
    assert.equal(written.recordedBy, 'human');
  } finally {
    await target.close();
  }
});

// ------------------------------------------------------- the console reload

test('a valid file-mode resolution answers a console whose row is resolved', async () => {
  const target = await box('console');
  try {
    await writeAttempt(target.recordDir, RUN_ID);

    await withServer({ executor, recordDir: target.recordDir }, async (url) => {
      const response = await postResolve(url, { runId: RUN_ID, status: 'not-created' });
      assert.equal(response.status, 200);
      const snapshot = (await response.json()) as {
        runs: { rows: Array<{ runId: string; unresolved: boolean; outcome: string | null; resolution: string | null }> };
      };
      const row = snapshot.runs.rows.find((candidate) => candidate.runId === RUN_ID);
      assert.ok(row, 'the run is still listed');
      assert.equal(row.outcome, 'not-created');
      assert.equal(row.unresolved, false, 'the row is no longer unresolved');
      assert.equal(row.resolution, null);

      // And the next ordinary console read says the same: the reload is the
      // same truth, not a one-shot response.
      const consoleResponse = await authFetch(`${url}/api/console`);
      assert.equal(consoleResponse.status, 200);
      const reloaded = (await consoleResponse.json()) as {
        runs: { rows: Array<{ runId: string; unresolved: boolean; outcome: string | null }> };
      };
      const after = reloaded.runs.rows.find((candidate) => candidate.runId === RUN_ID);
      assert.ok(after);
      assert.equal(after.outcome, 'not-created');
      assert.equal(after.unresolved, false);
    });

    const written = JSON.parse(
      await readFile(outcomeRecordPath(target.recordDir, RUN_ID), 'utf8'),
    ) as RunOutcomeRecord;
    assert.equal(written.recordedBy, 'human');
    assert.equal(written.status, 'not-created');
    assert.equal(written.shipmentId, null);
    assert.ok(attemptRecordPath(target.recordDir, RUN_ID).endsWith(`${RUN_ID}.json`));
  } finally {
    await target.close();
  }
});

test('the page script uses the route constant and the inline Spanish controls', () => {
  assert.match(CLIENT_JS, /\/api\/runs\/resolve/);
  assert.match(CLIENT_JS, /sin crear/);
  assert.match(CLIENT_JS, /creado/);
  assert.match(CLIENT_JS, /Resolver/);
  assert.equal(CLIENT_JS.includes('alert('), false);
  assert.equal(CLIENT_JS.includes('prompt('), false);
  assert.equal(CLIENT_JS.includes('confirm('), false);
});