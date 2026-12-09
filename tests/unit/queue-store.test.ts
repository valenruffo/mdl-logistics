/**
 * Offline tests for the dashboard's best-effort queue-status backend.
 *
 * The fake document client keeps one item per runId. No AWS endpoint or
 * credential is used: the store's command shape and its local decoding rules
 * are the contract under test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PutCommand,
  ScanCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';

import {
  createQueueStore,
  QUEUE_SCAN_MAX_EVALUATED,
  QUEUE_SCAN_PAGE_SIZE,
  QUEUE_TTL_SECONDS,
} from '../../src/cli/queueStore';
import { QUEUE_STATUSES, type QueueEntry } from '../../src/core/queue';

const TABLE = 'mdl-dashboard-queue';
const NOW_MS = Date.parse('2026-02-01T00:00:00.000Z');

function entry(overrides: Partial<QueueEntry> = {}): QueueEntry {
  return {
    runId: 'run-1',
    status: 'enqueued',
    modality: 'domicilio',
    createdAt: '2026-02-01T00:00:00.000Z',
    updatedAt: '2026-02-01T00:00:00.000Z',
    shipmentId: null,
    detail: null,
    ...overrides,
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

class FakeQueueDocumentClient {
  readonly commands: unknown[] = [];
  readonly items = new Map<string, Record<string, unknown>>();
  /** Raw scan rows; lets the test include malformed items. */
  scanRows: unknown[] | null = null;
  /** Explicit pages for the pagination test. */
  scanPages: unknown[][] | null = null;
  private scanPageIndex = 0;

  async send(command: unknown): Promise<unknown> {
    this.commands.push(command);

    if (command instanceof PutCommand) {
      const item = clone(command.input.Item) as Record<string, unknown>;
      this.items.set(String(item['runId']), item);
      return {};
    }

    if (command instanceof UpdateCommand) {
      const input = command.input;
      const runId = String(input.Key?.['runId']);
      const current = this.items.get(runId);
      if (current === undefined) throw new Error(`missing item ${runId}`);
      const names = input.ExpressionAttributeNames ?? {};
      const values = input.ExpressionAttributeValues ?? {};
      const expression = input.UpdateExpression ?? '';
      for (const [nameKey, attribute] of Object.entries(names)) {
        const match = new RegExp(`${nameKey}\\s*=\\s*(:[A-Za-z0-9_]+)`).exec(expression);
        if (match === null) continue;
        const valueKey = match[1]!;
        current[attribute] = clone(values[valueKey]);
      }
      this.items.set(runId, current);
      return {};
    }

    if (command instanceof ScanCommand) {
      if (this.scanPages !== null) {
        const index = this.scanPageIndex;
        this.scanPageIndex += 1;
        const page = this.scanPages[index] ?? [];
        const hasNext = index + 1 < this.scanPages.length;
        return {
          Items: clone(page),
          ScannedCount: page.length,
          ...(hasNext ? { LastEvaluatedKey: { page: index + 1 } } : {}),
        };
      }

      const all = this.scanRows ?? [...this.items.values()];
      const limit = typeof command.input.Limit === 'number' ? command.input.Limit : all.length;
      return { Items: clone(all.slice(0, limit)) };
    }

    throw new Error(`unexpected command: ${String(command)}`);
  }
}

function harness(now: () => number = () => NOW_MS) {
  const fake = new FakeQueueDocumentClient();
  const store = createQueueStore({
    tableName: TABLE,
    client: fake as unknown as DynamoDBDocumentClient,
    now,
  });
  return { fake, store };
}

test('put writes the closed queue entry and a seven-day TTL', async () => {
  const { fake, store } = harness();
  const value = entry();

  await store.put(value);

  const put = fake.commands.find((command) => command instanceof PutCommand) as PutCommand;
  assert.ok(put);
  assert.equal(put.input.TableName, TABLE);
  assert.deepEqual(put.input.Item, {
    ...value,
    expiresAt: Math.floor(NOW_MS / 1000) + QUEUE_TTL_SECONDS,
  });
});

test('update patches supplied fields and refreshes updatedAt and TTL only', async () => {
  let current = NOW_MS;
  const { fake, store } = harness(() => current);
  await store.put(entry());
  current += 60_000;

  await store.update('run-1', {
    status: 'created',
    shipmentId: '#EM123',
    detail: null,
  });

  const update = fake.commands.find((command) => command instanceof UpdateCommand) as UpdateCommand;
  assert.ok(update);
  assert.deepEqual(update.input.Key, { runId: 'run-1' });
  assert.match(String(update.input.UpdateExpression), /#status = :status/);
  assert.match(String(update.input.UpdateExpression), /#shipmentId = :shipmentId/);
  assert.match(String(update.input.UpdateExpression), /#updatedAt = :updatedAt/);
  assert.match(String(update.input.UpdateExpression), /#expiresAt = :expiresAt/);
  assert.equal(update.input.ExpressionAttributeValues?.[':status'], 'created');
  assert.equal(update.input.ExpressionAttributeValues?.[':shipmentId'], '#EM123');
  assert.equal(
    update.input.ExpressionAttributeValues?.[':updatedAt'],
    '2026-02-01T00:01:00.000Z',
  );
  assert.equal(
    update.input.ExpressionAttributeValues?.[':expiresAt'],
    Math.floor(current / 1000) + QUEUE_TTL_SECONDS,
  );

  const stored = fake.items.get('run-1')!;
  assert.equal(stored['status'], 'created');
  assert.equal(stored['shipmentId'], '#EM123');
  assert.equal(stored['detail'], null);
  assert.equal(stored['createdAt'], '2026-02-01T00:00:00.000Z');
  assert.equal(stored['updatedAt'], '2026-02-01T00:01:00.000Z');
  assert.equal(stored['expiresAt'], Math.floor(current / 1000) + QUEUE_TTL_SECONDS);
});

test('list uses a bounded scan, skips malformed items and sorts newest first', async () => {
  const { fake, store } = harness();
  fake.scanRows = [
    entry({ runId: 'newest', createdAt: '2026-02-01T00:00:02.000Z', status: 'created', shipmentId: '#EM1' }),
    entry({ runId: 'middle', createdAt: '2026-02-01T00:00:01.000Z', status: 'running' }),
    entry({ runId: 'old', createdAt: '2026-01-31T23:59:59.000Z' }),
  ];

  const listed = await store.list(2);

  assert.deepEqual(listed.map((item) => item.runId), ['newest', 'middle']);
  const scan = fake.commands.find((command) => command instanceof ScanCommand) as ScanCommand;
  assert.ok(scan);
  assert.equal(scan.input.TableName, TABLE);
  assert.equal(scan.input.Limit, QUEUE_SCAN_PAGE_SIZE);
  assert.deepEqual(Object.keys(listed[0]!).sort(), [
    'createdAt',
    'detail',
    'modality',
    'runId',
    'shipmentId',
    'status',
    'updatedAt',
  ]);
  assert.equal('expiresAt' in listed[0]!, false, 'the response never exposes storage TTL');
});

test('list paginates before sorting so a newer item on page 2 is not lost', async () => {
  const { fake, store } = harness();
  fake.scanPages = [
    [
      entry({ runId: 'page-1-old', createdAt: '2026-01-31T23:59:58.000Z' }),
      entry({ runId: 'page-1-older', createdAt: '2026-01-31T23:59:57.000Z' }),
    ],
    [
      { runId: 'malformed-on-page-2' },
      entry({ runId: 'page-2-newest', createdAt: '2026-02-01T00:00:02.000Z' }),
      entry({ runId: 'page-2-middle', createdAt: '2026-02-01T00:00:01.000Z' }),
    ],
  ];

  const listed = await store.list(2);

  assert.deepEqual(listed.map((item) => item.runId), ['page-2-newest', 'page-2-middle']);
  const scans = fake.commands.filter(
    (command): command is ScanCommand => command instanceof ScanCommand,
  );
  assert.equal(scans.length, 2, 'the second page is read before choosing the newest rows');
  assert.equal(scans[0]!.input.Limit, QUEUE_SCAN_PAGE_SIZE);
  assert.deepEqual(scans[1]!.input.ExclusiveStartKey, { page: 1 });
});

test('list stops at the bounded evaluated-item budget', async () => {
  const { fake, store } = harness();
  fake.scanPages = Array.from({ length: 12 }, (_, page) =>
    Array.from({ length: QUEUE_SCAN_PAGE_SIZE }, (_, index) =>
      entry({
        runId: `run-${page}-${index}`,
        createdAt: new Date(NOW_MS + (page * QUEUE_SCAN_PAGE_SIZE + index) * 1000).toISOString(),
      }),
    ),
  );

  await store.list();

  const scans = fake.commands.filter(
    (command): command is ScanCommand => command instanceof ScanCommand,
  );
  assert.equal(scans.length, QUEUE_SCAN_MAX_EVALUATED / QUEUE_SCAN_PAGE_SIZE);
  assert.equal(
    scans.reduce((sum, scan) => sum + (scan.input.Limit ?? 0), 0),
    QUEUE_SCAN_MAX_EVALUATED,
  );
});

test('list caps the result at the 50 newest entries', async () => {
  const { fake, store } = harness();
  fake.scanRows = Array.from({ length: 60 }, (_, index) =>
    entry({
      runId: `run-${String(index).padStart(2, '0')}`,
      createdAt: new Date(NOW_MS + index * 1000).toISOString(),
    }),
  );

  const listed = await store.list(100);

  assert.equal(listed.length, 50);
  assert.equal(listed[0]!.runId, 'run-59');
  assert.equal(listed[49]!.runId, 'run-10');
  const scan = fake.commands.find((command) => command instanceof ScanCommand) as ScanCommand;
  assert.equal(scan.input.Limit, QUEUE_SCAN_PAGE_SIZE);
});

test('list skips malformed items without throwing', async () => {
  const { fake, store } = harness();
  fake.scanRows = [
    entry({ runId: 'valid', createdAt: '2026-02-01T00:00:02.000Z' }),
    { runId: 'missing-fields' },
    { runId: 'bad-status', status: 'exploded', modality: 'domicilio', createdAt: 'x', updatedAt: 'x', shipmentId: null, detail: null },
    { runId: 'bad-date', status: 'running', modality: 'domicilio', createdAt: 'not-a-date', updatedAt: '2026-02-01T00:00:00.000Z', shipmentId: null, detail: null },
    null,
    'not-an-object',
  ];

  const listed = await store.list();

  assert.deepEqual(listed.map((item) => item.runId), ['valid']);
});

test('list defaults to 50 and accepts a valid entry that has no TTL yet', async () => {
  const { fake, store } = harness();
  fake.scanRows = [
    entry({ runId: 'without-ttl', createdAt: '2026-02-01T00:00:03.000Z' }),
  ];

  const listed = await store.list();

  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.runId, 'without-ttl');
  const scan = fake.commands.find((command) => command instanceof ScanCommand) as ScanCommand;
  assert.equal(scan.input.Limit, QUEUE_SCAN_PAGE_SIZE);
  assert.deepEqual(QUEUE_STATUSES, [
    'enqueued',
    'running',
    'created',
    'not-created',
    'unknown',
    'session-expired',
    'refused',
    'error',
    'dry-run',
  ]);
});