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
 * under conformance.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';

import { dynamoRunStore } from '../../src/cli/dynamoRunStore';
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
 * hold other runs' items. Scope every scan to this run's messageHash so a
 * leftover fixture from another run can neither be decoded nor printed here.
 */
function scopedClient(): DynamoDBDocumentClient {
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
            ':__integrationMessageHash': messageHash,
          },
        }),
      );
    },
  } as unknown as DynamoDBDocumentClient;
}

async function integrationHarness(): Promise<RunStoreConformanceHarness> {
  const inner = dynamoRunStore({
    tableName: EXPECTED_TABLE,
    region,
    client: scopedClient(),
  });
  const keys = new Map<string, { messageHash: string; runId: string }>();

  function track(runId: string): void {
    keys.set(`${messageHash}\u0000${runId}`, { messageHash, runId });
  }

  const store: RunStore = {
    async loadAll() {
      const records = await inner.loadAll();
      return records
        .filter((record) => record.messageHash === messageHash)
        .map((record) => ({
          ...record,
          runId: record.runId.startsWith(namespace)
            ? record.runId.slice(namespace.length)
            : record.runId,
        }));
    },
    async writeAttempt(record) {
      const runId = `${namespace}${record.runId}`;
      track(runId);
      return inner.writeAttempt({ ...record, runId, messageHash });
    },
    async writeOutcome(outcome) {
      const runId = `${namespace}${outcome.runId}`;
      track(runId);
      return inner.writeOutcome({ ...outcome, runId });
    },
    describe(runId) {
      return inner.describe(`${namespace}${runId}`);
    },
  };

  return {
    store,
    async writeRawAttempt(runId, contents) {
      const namespaced = `${namespace}${runId}`;
      track(namespaced);

      let item: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(contents);
        item = isRecord(parsed)
          ? { ...parsed, messageHash, runId: namespaced }
          : { messageHash, runId: namespaced, rawDocument: contents };
      } catch {
        item = { messageHash, runId: namespaced, rawDocument: contents };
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

      await client.send(
        new UpdateCommand({
          TableName: EXPECTED_TABLE,
          Key: { messageHash, runId: namespaced },
          UpdateExpression: 'SET #outcome = :outcome',
          ConditionExpression: 'attribute_exists(messageHash)',
          ExpressionAttributeNames: { '#outcome': 'outcome' },
          ExpressionAttributeValues: { ':outcome': outcome },
        }),
      );
    },
    async readRaw(label) {
      const parsed = parseLabel(label);
      const result = await client.send(
        new GetCommand({
          TableName: EXPECTED_TABLE,
          Key: { messageHash, runId: parsed.runId },
          ConsistentRead: true,
        }),
      );
      const item = result.Item;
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
      for (const key of keys.values()) {
        await client.send(
          new DeleteCommand({ TableName: EXPECTED_TABLE, Key: key }),
        );
      }
      keys.clear();
    },
  };
}

runStoreConformance('dynamodb run store (integration)', integrationHarness);