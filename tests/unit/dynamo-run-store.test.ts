/**
 * Offline tests for the DynamoDB run-record backend.
 *
 * The fake document client records every command and keeps one item per
 * (messageHash, runId), including the conditional-write semantics the adapter
 * relies on. Nothing here opens a socket: the suite runs in the ordinary
 * `npm test` path.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DeleteCommand,
  PutCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';

import { dynamoRunStore, OPEN_ATTEMPT_RUN_ID } from '../../src/cli/dynamoRunStore';
import { GateRefused } from '../../src/cli/gates';
import type { ApprovalRunRecord, RunOutcomeRecord } from '../../src/cli/runRecord';
import type { RunStore } from '../../src/cli/runStore';
import {
  runStoreConformance,
  type RunStoreConformanceHarness,
} from './run-store.test';

const TABLE = 'mdl-shipment-attempts';
const MESSAGE_HASH = 'a'.repeat(64);
const APPROVAL_HASH = 'b'.repeat(64);

function attempt(runId: string): ApprovalRunRecord {
  return {
    runId,
    recordedAt: '2026-01-01T00:00:00.000Z',
    messageFile: 'message.txt',
    messageHash: MESSAGE_HASH,
    approvalHash: APPROVAL_HASH,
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

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonical(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!isRecord(value)) return value;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) sorted[key] = sortValue(value[key]);
  return sorted;
}

function keyOf(messageHash: unknown, runId: unknown): string {
  return JSON.stringify([messageHash, runId]);
}

function conditionalFailure(): Error {
  const error = new Error('The conditional request failed');
  error.name = 'ConditionalCheckFailedException';
  return error;
}

function transactionCancelled(reasons: { Code: string }[]): Error {
  const error = new Error('The conditional request failed');
  error.name = 'TransactionCanceledException';
  (error as Error & { CancellationReasons?: { Code: string }[] }).CancellationReasons = reasons;
  return error;
}

/** A small in-memory DynamoDB document API with the same conditional rules. */
class FakeDynamoDBDocumentClient {
  readonly commands: unknown[] = [];
  readonly items = new Map<string, Record<string, unknown>>();
  pageSize = 2;
  failNext: Error | null = null;
  failNextTransaction: Error | null = null;

  async send(command: unknown): Promise<unknown> {
    this.commands.push(command);
    if (this.failNext !== null) {
      const error = this.failNext;
      this.failNext = null;
      throw error;
    }
    if (command instanceof PutCommand) return this.put((command as PutCommand).input);
    if (command instanceof UpdateCommand) return this.update((command as UpdateCommand).input);
    if (command instanceof DeleteCommand) return this.delete((command as DeleteCommand).input);
    if (command instanceof TransactWriteCommand) {
      return this.transact((command as TransactWriteCommand).input);
    }
    if (command instanceof ScanCommand) return this.scan((command as ScanCommand).input);
    throw new Error(`the fake does not implement ${String(command)}`);
  }

  /**
   * The fake's transaction is all-or-nothing: every condition is checked
   * against the pre-transaction state and no write is applied if one fails.
   */
  private transact(input: Record<string, unknown>): Record<string, unknown> {
    if (this.failNextTransaction !== null) {
      const error = this.failNextTransaction;
      this.failNextTransaction = null;
      throw error;
    }
    const actions = (input['TransactItems'] ?? []) as Record<string, any>[];
    const next = new Map(this.items);
    const reasons: { Code: string }[] = [];
    let failed = false;

    for (const action of actions) {
      const put = action['Put'] as Record<string, any> | undefined;
      if (put !== undefined) {
        const item = clone(put['Item']) as Record<string, unknown>;
        const key = keyOf(item['messageHash'], item['runId']);
        const condition = put['ConditionExpression'];
        const exists = this.items.has(key);
        const conditionFailed =
          (condition === 'attribute_not_exists(runId)' && exists) ||
          (condition === 'attribute_not_exists(messageHash) AND attribute_not_exists(runId)' && exists);
        if (conditionFailed) {
          failed = true;
          reasons.push({ Code: 'ConditionalCheckFailed' });
        } else {
          reasons.push({ Code: 'None' });
          next.set(key, item);
        }
        continue;
      }

      const update = action['Update'] as Record<string, any> | undefined;
      if (update !== undefined) {
        const keyInput = update['Key'] as Record<string, unknown>;
        const key = keyOf(keyInput['messageHash'], keyInput['runId']);
        const exists = this.items.has(key);
        if (update['ConditionExpression'] === 'attribute_exists(messageHash)' && !exists) {
          failed = true;
          reasons.push({ Code: 'ConditionalCheckFailed' });
          continue;
        }
        const item = clone(next.get(key) ?? this.items.get(key));
        if (item === undefined) {
          failed = true;
          reasons.push({ Code: 'ConditionalCheckFailed' });
          continue;
        }
        const names = (update['ExpressionAttributeNames'] ?? {}) as Record<string, string>;
        const values = (update['ExpressionAttributeValues'] ?? {}) as Record<string, unknown>;
        item[names['#outcome'] ?? 'outcome'] = clone(values[':outcome']);
        if (names['#sessionExpired'] !== undefined) {
          item[names['#sessionExpired']] = clone(values[':sessionExpired']);
        }
        next.set(key, item);
        reasons.push({ Code: 'None' });
        continue;
      }

      const deletion = action['Delete'] as Record<string, any> | undefined;
      if (deletion !== undefined) {
        const key = keyOf(deletion['Key']['messageHash'], deletion['Key']['runId']);
        next.delete(key);
        reasons.push({ Code: 'None' });
      }
    }

    if (failed) throw transactionCancelled(reasons);
    this.items.clear();
    for (const [key, value] of next) this.items.set(key, value);
    return {};
  }

  private delete(input: Record<string, unknown>): Record<string, unknown> {
    const key = keyOf(input['Key']['messageHash'], input['Key']['runId']);
    this.items.delete(key);
    return {};
  }

  private put(input: Record<string, unknown>): Record<string, unknown> {
    const item = clone(input['Item']) as Record<string, unknown>;
    const key = keyOf(item['messageHash'], item['runId']);
    if (input['ConditionExpression'] === 'attribute_not_exists(runId)' && this.items.has(key)) {
      throw conditionalFailure();
    }
    this.items.set(key, item);
    return {};
  }

  private update(input: Record<string, unknown>): Record<string, unknown> {
    const keyInput = input['Key'] as Record<string, unknown>;
    const key = keyOf(keyInput['messageHash'], keyInput['runId']);
    const exists = this.items.has(key);
    if (input['ConditionExpression'] === 'attribute_exists(messageHash)' && !exists) {
      throw conditionalFailure();
    }
    const item = clone(this.items.get(key));
    if (item === undefined) throw new Error('the fake refuses to create an item through Update');

    if (input['UpdateExpression'] === 'SET #outcome = :outcome' ||
        input['UpdateExpression'] === 'SET #outcome = :outcome, #sessionExpired = :sessionExpired') {
      const names = (input['ExpressionAttributeNames'] ?? {}) as Record<string, string>;
      const values = (input['ExpressionAttributeValues'] ?? {}) as Record<string, unknown>;
      item[names['#outcome'] ?? 'outcome'] = clone(values[':outcome']);
      if (names['#sessionExpired'] !== undefined) {
        item[names['#sessionExpired']] = clone(values[':sessionExpired']);
      }
    } else {
      throw new Error(`unsupported UpdateExpression: ${String(input['UpdateExpression'])}`);
    }

    this.items.set(key, item);
    return {};
  }

  private scan(input: Record<string, unknown>): Record<string, unknown> {
    const values = (input['ExpressionAttributeValues'] ?? {}) as Record<string, unknown>;
    const filterRunId =
      input['FilterExpression'] === 'runId = :runId' ? values[':runId'] : undefined;
    const start = input['ExclusiveStartKey'] as Record<string, unknown> | undefined;
    const offset = typeof start?.['__offset'] === 'number' ? start['__offset'] : 0;

    const matching = [...this.items.values()]
      .filter((item) => filterRunId === undefined || item['runId'] === filterRunId)
      .sort((left, right) => keyOf(left['messageHash'], left['runId']).localeCompare(keyOf(right['messageHash'], right['runId'])));

    const page = matching.slice(offset, offset + this.pageSize);
    const projection =
      typeof input['ProjectionExpression'] === 'string'
        ? input['ProjectionExpression'].split(',').map((name) => name.trim())
        : null;

    const items = page.map((item) => {
      const copy = clone(item);
      if (projection === null) return copy;
      const projected: Record<string, unknown> = {};
      for (const name of projection) {
        if (name in copy) projected[name] = copy[name];
      }
      return projected;
    });

    const nextOffset = offset + this.pageSize;
    return {
      Items: items,
      ...(nextOffset < matching.length
        ? { LastEvaluatedKey: { __offset: nextOffset } }
        : {}),
    };
  }
}

function parseLabel(label: string): { runId: string; outcome: boolean } {
  const prefix = `dynamodb:${TABLE}/`;
  assert.ok(label.startsWith(prefix), `unexpected label: ${label}`);
  const rest = label.slice(prefix.length);
  const suffix = ' (outcome)';
  return rest.endsWith(suffix)
    ? { runId: rest.slice(0, -suffix.length), outcome: true }
    : { runId: rest, outcome: false };
}

async function fakeHarness(): Promise<RunStoreConformanceHarness> {
  const fake = new FakeDynamoDBDocumentClient();
  const store = dynamoRunStore({
    tableName: TABLE,
    client: fake as unknown as DynamoDBDocumentClient,
    // The conformance suite writes several independent unresolved attempts
    // for one message. The open-attempt reservation is exercised separately.
    openAttemptGuard: false,
  });

  function rawAttempt(runId: string): Record<string, unknown> | undefined {
    return fake.items.get(keyOf(MESSAGE_HASH, runId));
  }

  return {
    store,
    async writeRawAttempt(runId, contents) {
      fake.items.set(keyOf(MESSAGE_HASH, runId), {
        messageHash: MESSAGE_HASH,
        runId,
        rawDocument: contents,
      });
    },
    async writeRawOutcome(runId, contents) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(contents);
      } catch {
        parsed = contents;
      }

      const item = rawAttempt(runId);
      if (item === undefined) {
        // The file layout can hold an orphan outcome; an item can hold the
        // same raw shape even though the store API refuses to write one.
        fake.items.set(keyOf(MESSAGE_HASH, runId), {
          messageHash: MESSAGE_HASH,
          runId,
          outcome: parsed,
        });
        return;
      }
      item['outcome'] = parsed;
    },
    async readRaw(label) {
      const parsed = parseLabel(label);
      const item = rawAttempt(parsed.runId);
      if (item === undefined) return '';
      if (parsed.outcome) return canonical(item['outcome'] ?? null);
      const { outcome: _outcome, ...attemptOnly } = item;
      return canonical(attemptOnly);
    },
    expectedLabels(runId) {
      return {
        record: `dynamodb:${TABLE}/${runId}`,
        outcome: `dynamodb:${TABLE}/${runId} (outcome)`,
      };
    },
    async dispose() {
      fake.items.clear();
    },
  };
}

function fakeStore(
  options: { openAttemptGuard?: boolean } = {},
): { fake: FakeDynamoDBDocumentClient; store: RunStore } {
  const fake = new FakeDynamoDBDocumentClient();
  return {
    fake,
    store: dynamoRunStore({
      tableName: TABLE,
      client: fake as unknown as DynamoDBDocumentClient,
      // The dedicated tests exercise the production worker's guard by default.
      openAttemptGuard: options.openAttemptGuard ?? true,
    }),
  };
}

runStoreConformance('dynamodb run store (offline fake)', fakeHarness);

test('dynamo run store writes the attempt flat and reserves the open slot atomically', async () => {
  const { fake, store } = fakeStore();
  const record = attempt('run-flat');

  const label = await store.writeAttempt(record);
  assert.equal(label, `dynamodb:${TABLE}/run-flat`);

  const transaction = fake.commands.find(
    (command) => command instanceof TransactWriteCommand,
  ) as TransactWriteCommand;
  assert.ok(transaction, 'the attempt and the open slot are one transaction');
  const [attemptWrite, sentinelWrite] = transaction.input.TransactItems as any[];
  assert.equal(attemptWrite.Put.ConditionExpression, 'attribute_not_exists(runId)');
  assert.equal(attemptWrite.Put.TableName, TABLE);
  assert.equal(sentinelWrite.Put.TableName, TABLE);
  assert.deepEqual(sentinelWrite.Put.Item, {
    messageHash: MESSAGE_HASH,
    runId: OPEN_ATTEMPT_RUN_ID,
  });
  assert.equal(
    sentinelWrite.Put.ConditionExpression,
    'attribute_not_exists(messageHash) AND attribute_not_exists(runId)',
  );

  const item = fake.items.get(keyOf(MESSAGE_HASH, 'run-flat'));
  assert.ok(item);
  assert.equal(item['messageHash'], MESSAGE_HASH);
  assert.equal(item['runId'], 'run-flat');
  assert.equal(item['approvalHash'], APPROVAL_HASH);
  assert.deepEqual(item['payload'], { fixture: true });
  assert.deepEqual(item['confirmation'], { expected: '1901 crear', typed: '1901 crear' });
  assert.equal(item['status'], 'attempted-unresolved');
  assert.equal('outcome' in item, false, 'no outcome attribute before an outcome exists');
  assert.ok(fake.items.has(keyOf(MESSAGE_HASH, OPEN_ATTEMPT_RUN_ID)), 'the open slot is reserved');
});

test('a duplicate attempt is refused and the original is not rewritten', async () => {
  const { fake, store } = fakeStore();
  await store.writeAttempt(attempt('run-duplicate'));
  const before = canonical(fake.items.get(keyOf(MESSAGE_HASH, 'run-duplicate')));

  await assert.rejects(
    () => store.writeAttempt({ ...attempt('run-duplicate'), note: 'a rewrite attempt' }),
    (error: unknown) => {
      assert.ok(error instanceof GateRefused);
      assert.match(error.message, /run-duplicate already exists$/);
      assert.ok(
        error.details.some((detail) => /conditional request failed/i.test(detail)),
        'the underlying client message is preserved',
      );
      return true;
    },
  );

  assert.equal(canonical(fake.items.get(keyOf(MESSAGE_HASH, 'run-duplicate'))), before);
});

test('a second open attempt for the same message is refused atomically', async () => {
  const { fake, store } = fakeStore();
  await store.writeAttempt(attempt('run-open-1'));
  const first = canonical(fake.items.get(keyOf(MESSAGE_HASH, 'run-open-1')));

  await assert.rejects(
    () => store.writeAttempt(attempt('run-open-2')),
    (error: unknown) => {
      assert.ok(error instanceof GateRefused);
      assert.match(error.message, /run-open-2 already exists$/);
      return true;
    },
  );

  assert.equal(canonical(fake.items.get(keyOf(MESSAGE_HASH, 'run-open-1'))), first);
  assert.equal(fake.items.has(keyOf(MESSAGE_HASH, 'run-open-2')), false);
  assert.ok(fake.items.has(keyOf(MESSAGE_HASH, OPEN_ATTEMPT_RUN_ID)));
});

test('terminal outcomes delete the open sentinel and unknown keeps it', async () => {
  for (const status of ['created', 'not-created'] as const) {
    const { fake, store } = fakeStore();
    const runId = `run-terminal-${status}`;
    await store.writeAttempt(attempt(runId));

    await store.writeOutcome({
      ...outcome(runId),
      status,
      shipmentId: status === 'created' ? '#EM1053' : null,
    });

    const transaction = fake.commands.find(
      (command) =>
        command instanceof TransactWriteCommand &&
        ((command as TransactWriteCommand).input.TransactItems ?? []).some(
          (action) => action.Update !== undefined,
        ),
    ) as TransactWriteCommand;
    assert.ok(transaction, `${status} writes one outcome+sentinel transaction`);
    const actions = transaction.input.TransactItems as any[];
    assert.equal(actions.length, 2);
    assert.equal(actions[0].Update.ConditionExpression, 'attribute_exists(messageHash)');
    assert.deepEqual(actions[1].Delete.Key, {
      messageHash: MESSAGE_HASH,
      runId: OPEN_ATTEMPT_RUN_ID,
    });
    assert.equal(
      fake.commands.some((command) => command instanceof UpdateCommand),
      false,
      'the terminal outcome and sentinel release are one failure domain',
    );
    assert.equal(
      fake.commands.some((command) => command instanceof DeleteCommand),
      false,
      'there is no separate delete call',
    );

    assert.equal(
      fake.items.has(keyOf(MESSAGE_HASH, OPEN_ATTEMPT_RUN_ID)),
      false,
      `${status} must release the open slot`,
    );
  }

  const { fake, store } = fakeStore();
  await store.writeAttempt(attempt('run-open-unknown'));
  await store.writeOutcome({ ...outcome('run-open-unknown'), status: 'unknown', shipmentId: null });
  assert.equal(
    fake.items.has(keyOf(MESSAGE_HASH, OPEN_ATTEMPT_RUN_ID)),
    true,
    'an unknown outcome stays reserved until a human resolves it',
  );
  assert.equal(
    fake.commands.some((command) => command instanceof UpdateCommand),
    true,
    'an unknown outcome is a single conditional update',
  );
  assert.equal(
    fake.commands.some((command) => command instanceof DeleteCommand),
    false,
    'an unknown outcome does not delete the sentinel',
  );
});

test('a failed outcome transaction writes neither the outcome nor the release', async () => {
  const { fake, store } = fakeStore();
  await store.writeAttempt(attempt('run-failed-outcome'));
  const before = canonical(fake.items.get(keyOf(MESSAGE_HASH, 'run-failed-outcome')));
  fake.failNextTransaction = new Error('outcome transaction exploded');

  await assert.rejects(
    () => store.writeOutcome(outcome('run-failed-outcome')),
    /could not write the run outcome/,
  );

  assert.equal(canonical(fake.items.get(keyOf(MESSAGE_HASH, 'run-failed-outcome'))), before);
  assert.ok(fake.items.has(keyOf(MESSAGE_HASH, OPEN_ATTEMPT_RUN_ID)));
});

test('loadAll and listDocuments ignore the open sentinel', async () => {
  const { fake, store } = fakeStore();
  await store.writeAttempt(attempt('run-visible'));

  const records = await store.loadAll();
  assert.deepEqual(records.map((record) => record.runId), ['run-visible']);

  const documents = await store.listDocuments();
  assert.deepEqual(documents.map((document) => document.runId), ['run-visible']);
  assert.equal(documents[0]?.problems.length, 0);

  // The sentinel remains in the table; it is only invisible to readers.
  assert.ok(fake.items.has(keyOf(MESSAGE_HASH, OPEN_ATTEMPT_RUN_ID)));
});

test('writeOutcome only sets the outcome attribute of an existing attempt', async () => {
  const { fake, store } = fakeStore();
  await store.writeAttempt(attempt('run-outcome'));
  const before = fake.items.get(keyOf(MESSAGE_HASH, 'run-outcome'));
  assert.ok(before);

  const label = await store.writeOutcome(outcome('run-outcome'));
  assert.equal(label, `dynamodb:${TABLE}/run-outcome (outcome)`);

  const transaction = fake.commands.find(
    (command) =>
      command instanceof TransactWriteCommand &&
      ((command as TransactWriteCommand).input.TransactItems ?? []).some(
        (action) => action.Update !== undefined,
      ),
  ) as TransactWriteCommand;
  assert.ok(transaction);
  const update = (transaction.input.TransactItems as any[])[0].Update;
  assert.equal(update.ConditionExpression, 'attribute_exists(messageHash)');
  assert.deepEqual(update.Key, { messageHash: MESSAGE_HASH, runId: 'run-outcome' });
  assert.equal(update.UpdateExpression, 'SET #outcome = :outcome');
  assert.deepEqual(update.ExpressionAttributeNames, { '#outcome': 'outcome' });
  assert.deepEqual((transaction.input.TransactItems as any[])[1].Delete.Key, {
    messageHash: MESSAGE_HASH,
    runId: OPEN_ATTEMPT_RUN_ID,
  });

  const after = fake.items.get(keyOf(MESSAGE_HASH, 'run-outcome'));
  assert.ok(after);
  assert.deepEqual(after['outcome'], {
    finishedAt: '2026-01-01T00:05:00.000Z',
    status: 'created',
    shipmentId: '#EM1053',
    costShown: { summaryModality: 'Andreani — $ 8.500', detailShipmentData: 'Costo $ 8.500' },
    buyButtonVisible: true,
    buyCardText: 'tracking appears after printing',
    reconciliation: null,
    reportPath: 'artifacts/executor-1/create-run.json',
    recordedBy: 'executor',
  });
  assert.equal('runId' in (after['outcome'] as Record<string, unknown>), false);

  const { outcome: _before, ...attemptBefore } = before;
  const { outcome: _after, ...attemptAfter } = after;
  assert.deepEqual(attemptAfter, attemptBefore, 'the pre-click fields are untouched');
});

test('a session-expired outcome keeps the marker top-level and releases the slot', async () => {
  const { fake, store } = fakeStore();
  await store.writeAttempt(attempt('run-session-expiry'));

  await store.writeOutcome(
    { ...outcome('run-session-expiry'), status: 'not-created', shipmentId: null },
    { sessionExpired: true },
  );

  const item = fake.items.get(keyOf(MESSAGE_HASH, 'run-session-expiry'));
  assert.ok(item);
  assert.equal(item['sessionExpired'], true);
  const storedOutcome = item['outcome'] as Record<string, unknown>;
  assert.equal(storedOutcome['status'], 'not-created');
  assert.equal('sessionExpired' in storedOutcome, false);
  assert.equal(fake.items.has(keyOf(MESSAGE_HASH, OPEN_ATTEMPT_RUN_ID)), false);
});

test('an outcome may overwrite a previous outcome, like a human resolving one', async () => {
  const { fake, store } = fakeStore();
  await store.writeAttempt(attempt('run-resolve'));
  await store.writeOutcome({ ...outcome('run-resolve'), status: 'unknown', shipmentId: null });
  await store.writeOutcome({
    ...outcome('run-resolve'),
    status: 'not-created',
    shipmentId: null,
    recordedBy: 'human',
  });

  const item = fake.items.get(keyOf(MESSAGE_HASH, 'run-resolve'));
  assert.ok(item);
  assert.equal((item['outcome'] as Record<string, unknown>)['status'], 'not-created');
  assert.equal((item['outcome'] as Record<string, unknown>)['recordedBy'], 'human');
});

test('an orphan outcome cannot create a phantom item', async () => {
  const { fake, store } = fakeStore();

  await assert.rejects(
    () => store.writeOutcome(outcome('run-ghost')),
    (error: unknown) => {
      assert.ok(error instanceof GateRefused);
      assert.match(error.message, /could not write the run outcome/);
      assert.ok(
        error.details.some((detail) => /no pre-click record for run run-ghost/.test(detail)),
      );
      return true;
    },
  );

  assert.equal(fake.items.size, 0);
  assert.equal(
    fake.commands.some((command) => command instanceof UpdateCommand),
    false,
    'without an attempt there is nothing to update',
  );
});

test('loadAll paginates and decodes defaults exactly like the file backend', async () => {
  const { fake, store } = fakeStore({ openAttemptGuard: false });
  await store.writeAttempt(attempt('run-page-1'));
  await store.writeAttempt(attempt('run-page-2'));
  await store.writeAttempt(attempt('run-page-3'));
  await store.writeOutcome(outcome('run-page-3'));

  // A hand-written item with only the required fields.
  fake.items.set(keyOf('c'.repeat(64), 'run-defaults'), {
    messageHash: 'c'.repeat(64),
    runId: 'run-defaults',
    approvalHash: 'd'.repeat(64),
    outcome: { status: 'created' },
  });

  const scansBefore = fake.commands.filter((command) => command instanceof ScanCommand).length;
  const records = await store.loadAll();
  const scansAfter = fake.commands.filter((command) => command instanceof ScanCommand).length;
  assert.ok(scansAfter - scansBefore > 1, 'the scan follows LastEvaluatedKey pages');

  const defaults = records.find((record) => record.runId === 'run-defaults');
  assert.ok(defaults);
  assert.equal(defaults.recordedAt, '(not recorded)');
  assert.equal(defaults.confirmationToken, '');
  assert.deepEqual(defaults.outcome, {
    status: 'created',
    finishedAt: '(not recorded)',
    shipmentId: null,
  });

  const joined = records.find((record) => record.runId === 'run-page-3');
  assert.ok(joined);
  assert.deepEqual(joined.outcome, {
    status: 'created',
    finishedAt: '2026-01-01T00:05:00.000Z',
    shipmentId: '#EM1053',
  });
});

test('a client failure surfaces as GateRefused, never as no attempts', async () => {
  const { fake, store } = fakeStore();
  fake.failNext = new Error('socket hang up');

  await assert.rejects(
    () => store.loadAll(),
    (error: unknown) => {
      assert.ok(error instanceof GateRefused);
      assert.match(error.message, /could not read the run records in DynamoDB table/);
      assert.ok(error.details.includes('socket hang up'));
      return true;
    },
  );
});

test('describe names the table and key, with no file path', async () => {
  const { store } = fakeStore();
  const labels = store.describe('run-labels');
  assert.deepEqual(labels, {
    record: `dynamodb:${TABLE}/run-labels`,
    outcome: `dynamodb:${TABLE}/run-labels (outcome)`,
  });
  assert.equal(labels.record.includes('/'), true);
  assert.equal(labels.record.includes('artifacts'), false);
  assert.equal(labels.record.endsWith('.json'), false);
});