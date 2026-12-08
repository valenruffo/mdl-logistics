/**
 * Integration conformance for the DynamoDB run-record backend.
 *
 * This file is deliberately outside `npm test`. It refuses to run unless
 * `MDL_RUN_STORE_TABLE=mdl-shipment-attempts` names the authorized table, and
 * every fixture is namespaced with a fresh run id prefix so only items created
 * by this run are ever read back, updated or deleted.
 *
 * The test harness itself never scans: cleanup uses the exact keys it wrote.
 * The only Scan is the one the adapter's `loadAll` performs as the behavior
 * under conformance, and it is scoped to this run's message hash. The guard
 * tests use their own unique message hashes so they cannot collide with each
 * other or with the shared raw-document conformance.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';

import { dynamoRunStore, OPEN_ATTEMPT_RUN_ID } from '../../src/cli/dynamoRunStore';
import { GateRefused } from '../../src/cli/gates';
import type { ApprovalRunRecord, RunOutcomeRecord } from '../../src/cli/runRecord';
import type { RunStore } from '../../src/cli/runStore';
import {
  runStoreConformance,
  type RunStoreConformanceHarness,
} from '../unit/run-store.test';

const EXPECTED_TABLE = 'mdl-shipment-attempts';
const configuredTable = process.env.MDL_RUN_STORE_TABLE;

if (configuredTable !== EXPECTED_TABLE) {
  throw new Error(
    `refusing to run the DynamoDB integration conformance against ${JSON.stringify(configuredTable ?? null)}: ` +
      `set MDL_RUN_STORE_TABLE=${EXPECTED_TABLE} to use the authorized table`,
  );
}

const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-2';
const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));

/** Unique per test run: no conditional-write collision with a previous run. */
const namespace = `it-${randomUUID()}-`;
const messageHash = createHash('sha256').update(`mdl-logistics integration ${namespace}`).digest('hex');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!isRecord(value)) return value;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) sorted[key] = sortValue(value[key]);
  return sorted;
}

function canonical(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function keyOf(messageHashValue: unknown, runId: unknown): string {
  return JSON.stringify([messageHashValue, runId]);
}

function attempt(messageHashValue: string, runId: string): ApprovalRunRecord {
  return {
    runId,
    recordedAt: '2026-01-01T00:00:00.000Z',
    messageFile: 'message.txt',
    messageHash: messageHashValue,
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
    finishedAt: '2026-01-01T00:05:00.000Z',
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

function parseLabel(label: string): { runId: string; outcome: boolean } {
  const prefix = `dynamodb:${EXPECTED_TABLE}/`;
  assert.ok(label.startsWith(prefix), `unexpected label: ${label}`);
  const rest = label.slice(prefix.length);
  const suffix = ' (outcome)';
  return rest.endsWith(suffix)
    ? { runId: rest.slice(0, -suffix.length), outcome: true }
    : { runId: rest, outcome: false };
}

/**
 * The adapter's Scan is the behavior under conformance, but a shared table may
 * hold other runs' items. Scope every scan to the given message hash so a
 * leftover fixture from another run can neither be decoded nor printed here.
 */
function scopedClient(scopedMessageHash: string): DynamoDBDocumentClient {
  return {
    async send(command: unknown): Promise<unknown> {
      if (!(command instanceof ScanCommand)) return client.send(command as never);

      const input = command.input;
      const filters = ['messageHash = :__integrationMessageHash'];
      if (typeof input.FilterExpression === 'string' && input.FilterExpression !== '') {
        filters.push(`(${input.FilterExpression})`);
      }

      return client.send(
        new ScanCommand({
          ...input,
          FilterExpression: filters.join(' AND '),
          ExpressionAttributeValues: {
            ...(input.ExpressionAttributeValues ?? {}),
            ':__integrationMessageHash': scopedMessageHash,
          },
        }),
      );
    },
  } as unknown as DynamoDBDocumentClient;
}

/** Reads one exact key; it never scans or prints another item. */
async function rawItem(
  scopedMessageHash: string,
  runId: string,
): Promise<Record<string, unknown> | undefined> {
  const result = await client.send(
    new GetCommand({
      TableName: EXPECTED_TABLE,
      Key: { messageHash: scopedMessageHash, runId },
      ConsistentRead: true,
    }),
  );
  return result.Item as Record<string, unknown> | undefined;
}

interface Harness {
  harness: RunStoreConformanceHarness;
  store: RunStore;
  messageHash: string;
}

function buildHarness(scopedMessageHash: string, openAttemptGuard: boolean): Harness {
  const inner = dynamoRunStore({
    tableName: EXPECTED_TABLE,
    region,
    client: scopedClient(scopedMessageHash),
    openAttemptGuard,
  });
  const keys = new Map<string, { messageHash: string; runId: string }>();
  const logicalMessageHashes = new Map<string, string>();

  function track(runId: string): void {
    // Cleanup is always by the scoped key this harness wrote, even when a raw
    // fixture's contents carried a different messageHash.
    keys.set(keyOf(scopedMessageHash, runId), { messageHash: scopedMessageHash, runId });
  }

  function logicalRunId(runId: string): string {
    return runId.startsWith(namespace) ? runId.slice(namespace.length) : runId;
  }

  function mapDocument(
    document: Record<string, unknown> | null,
    namespacedRunId: string,
  ): Record<string, unknown> | null {
    if (document === null) return null;
    const mapped = { ...document };
    if (typeof mapped['runId'] === 'string') {
      mapped['runId'] = logicalRunId(mapped['runId']);
    }
    const logicalMessageHash = logicalMessageHashes.get(namespacedRunId);
    if (logicalMessageHash !== undefined && mapped['messageHash'] === scopedMessageHash) {
      mapped['messageHash'] = logicalMessageHash;
    }
    return mapped;
  }

  const store: RunStore = {
    async loadAll() {
      const records = await inner.loadAll();
      return records
        .filter((record) => record.messageHash === scopedMessageHash)
        .map((record) => ({
          ...record,
          runId: logicalRunId(record.runId),
        }));
    },
    async listDocuments() {
      const documents = await inner.listDocuments();
      return documents
        .filter((document) => {
          const attemptHash = document.attempt?.['messageHash'];
          const outcomeHash = document.outcome?.['messageHash'];
          return (
            attemptHash === scopedMessageHash ||
            outcomeHash === scopedMessageHash ||
            // Raw fixtures may have overwritten messageHash; their namespaced
            // runId still proves they belong to this harness.
            document.runId.startsWith(namespace)
          );
        })
        .map((document) => ({
          ...document,
          runId: logicalRunId(document.runId),
          attempt: mapDocument(document.attempt, document.runId),
          outcome: mapDocument(document.outcome, document.runId),
        }));
    },
    async writeAttempt(record) {
      const runId = `${namespace}${record.runId}`;
      track(runId);
      logicalMessageHashes.set(runId, record.messageHash);
      if (openAttemptGuard) track(OPEN_ATTEMPT_RUN_ID);
      return inner.writeAttempt({ ...record, runId, messageHash: scopedMessageHash });
    },
    async writeOutcome(outcomeRecord) {
      const runId = `${namespace}${outcomeRecord.runId}`;
      track(runId);
      return inner.writeOutcome({ ...outcomeRecord, runId });
    },
    describe(runId) {
      return inner.describe(`${namespace}${runId}`);
    },
  };

  const harness: RunStoreConformanceHarness = {
    store,
    async writeRawAttempt(runId, contents) {
      const namespaced = `${namespace}${runId}`;
      track(namespaced);

      let item: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(contents);
        item = isRecord(parsed)
          ? { ...parsed, messageHash: scopedMessageHash, runId: namespaced }
          : { messageHash: scopedMessageHash, runId: namespaced, rawDocument: contents };
      } catch {
        item = { messageHash: scopedMessageHash, runId: namespaced, rawDocument: contents };
      }

      await client.send(new PutCommand({ TableName: EXPECTED_TABLE, Item: item }));
    },
    async writeRawOutcome(runId, contents) {
      const namespaced = `${namespace}${runId}`;
      track(namespaced);

      let outcome: unknown;
      try {
        outcome = JSON.parse(contents);
      } catch {
        outcome = contents;
      }

      // The file backend represents an orphan outcome as a `.outcome.json`
      // with no attempt next to it. Mirror that here: preserve an existing
      // attempt item when there is one, otherwise write an outcome-only item.
      const existing = await client.send(
        new GetCommand({
          TableName: EXPECTED_TABLE,
          Key: { messageHash: scopedMessageHash, runId: namespaced },
          ConsistentRead: true,
        }),
      );
      const item = existing.Item;
      await client.send(
        new PutCommand({
          TableName: EXPECTED_TABLE,
          Item:
            item === undefined
              ? { messageHash: scopedMessageHash, runId: namespaced, outcome }
              : { ...item, outcome },
        }),
      );
    },
    async readRaw(label) {
      const parsed = parseLabel(label);
      const item = await rawItem(scopedMessageHash, parsed.runId);
      if (item === undefined) return '';
      if (parsed.outcome) return canonical(item['outcome'] ?? null);
      const { outcome: _outcome, ...attemptOnly } = item;
      return canonical(attemptOnly);
    },
    expectedLabels(runId) {
      const namespaced = `${namespace}${runId}`;
      return {
        record: `dynamodb:${EXPECTED_TABLE}/${namespaced}`,
        outcome: `dynamodb:${EXPECTED_TABLE}/${namespaced} (outcome)`,
      };
    },
    async dispose() {
      // Exact keys only: no scans, no wildcards, no other run's items. The
      // guard's sentinel is tracked even if the test failed before it could
      // observe the write, so it cannot leak into the next run.
      if (openAttemptGuard) track(OPEN_ATTEMPT_RUN_ID);
      for (const key of keys.values()) {
        await client.send(
          new DeleteCommand({ TableName: EXPECTED_TABLE, Key: key }),
        );
      }
      keys.clear();
    },
  };

  return { harness, store, messageHash: scopedMessageHash };
}

function guardMessageHash(label: string): string {
  return createHash('sha256')
    .update(`mdl-logistics integration guard ${namespace}${label}`)
    .digest('hex');
}

async function withGuardHarness(
  label: string,
  run: (harness: Harness) => Promise<void>,
): Promise<void> {
  const harness = buildHarness(guardMessageHash(label), true);
  try {
    await run(harness);
  } finally {
    // Includes the __open__ sentinel tracked by writeAttempt, whether the
    // outcome released it or the test failed before it could.
    await harness.harness.dispose();
  }
}

// Shared raw-document conformance: no open-attempt reservation, exactly the
// document semantics the file backend and the console rely on.
runStoreConformance('dynamodb run store (integration)', () =>
  Promise.resolve(buildHarness(messageHash, false).harness),
);

test('guard: attempt and sentinel are written atomically', async () => {
  await withGuardHarness('atomic', async (harness) => {
    await harness.store.writeAttempt(attempt(harness.messageHash, 'run-atomic'));

    const attemptItem = await rawItem(harness.messageHash, `${namespace}run-atomic`);
    const sentinel = await rawItem(harness.messageHash, OPEN_ATTEMPT_RUN_ID);
    assert.ok(attemptItem, 'the attempt item exists');
    assert.ok(sentinel, 'the open sentinel exists');
    assert.equal(sentinel['messageHash'], harness.messageHash);
    assert.equal(sentinel['runId'], OPEN_ATTEMPT_RUN_ID);

    const records = await harness.store.loadAll();
    assert.deepEqual(records.map((record) => record.runId), ['run-atomic']);

    await assert.rejects(
      () => harness.store.writeAttempt(attempt(harness.messageHash, 'run-other')),
      (error: unknown) => error instanceof GateRefused,
    );
    assert.equal(
      await rawItem(harness.messageHash, `${namespace}run-other`),
      undefined,
      'the losing concurrent attempt is not written',
    );
  });
});

test('guard: terminal outcomes release the sentinel in one transaction', async () => {
  for (const status of ['created', 'not-created'] as const) {
    await withGuardHarness(`terminal-${status}`, async (harness) => {
      await harness.store.writeAttempt(attempt(harness.messageHash, 'run-terminal'));
      assert.ok(await rawItem(harness.messageHash, OPEN_ATTEMPT_RUN_ID));

      await harness.store.writeOutcome({
        ...outcome('run-terminal'),
        status,
        shipmentId: status === 'created' ? '#EM1053' : null,
      });

      assert.equal(
        await rawItem(harness.messageHash, OPEN_ATTEMPT_RUN_ID),
        undefined,
        `${status} must release the open slot`,
      );
    });
  }
});

test('guard: an unknown outcome keeps the sentinel', async () => {
  await withGuardHarness('unknown', async (harness) => {
    await harness.store.writeAttempt(attempt(harness.messageHash, 'run-unknown'));
    await harness.store.writeOutcome({
      ...outcome('run-unknown'),
      status: 'unknown',
      shipmentId: null,
    });

    const sentinel = await rawItem(harness.messageHash, OPEN_ATTEMPT_RUN_ID);
    assert.ok(sentinel, 'unknown stays blocked until a human resolves it');
  });
});