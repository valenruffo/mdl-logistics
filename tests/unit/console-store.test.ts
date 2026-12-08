/**
 * The console's run list over the storage seam.
 *
 * A file store and a fake DynamoDB store are seeded with exactly the same two
 * attempts — one created with a duration and a report path, one left
 * unresolved — plus one orphan outcome. The console must build the same
 * `RunsSection` from either store, and the no-store path must stay on the
 * original file reader.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  PutCommand,
  ScanCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';

import { dynamoRunStore } from '../../src/cli/dynamoRunStore';
import {
  outcomeRecordPath,
  type ApprovalRunRecord,
  type RunOutcomeRecord,
} from '../../src/cli/runRecord';
import { fileRunStore, ORPHAN_OUTCOME_PROBLEM, type RunStore } from '../../src/cli/runStore';
import {
  readConsole,
  resolveConsoleDeps,
  type ConsoleDeps,
  type ProcessInfo,
  type RunRow,
} from '../../src/ui/console';
import type { SessionCheckRunner } from '../../src/ui/sessionCheck';

const TABLE = 'mdl-shipment-attempts';
const MESSAGE_HASH = 'a'.repeat(64);
const APPROVAL_HASH = 'b'.repeat(64);
const CREATED_RUN = '2026-03-01T10-00-00-000Z-aaaaaaaaaaaa';
const OPEN_RUN = '2026-03-02T09-00-00-000Z-bbbbbbbbbbbb';
const ORPHAN_RUN = '2026-03-03T08-00-00-000Z-cccccccccccc';

const ENV_KEYS = ['MDL_STORE_ORIGIN', 'MDL_STORAGE_STATE', 'MDL_HEADLESS', 'MDL_PROFILE'] as const;
const CLEAN_ENV: Record<string, undefined> = {
  MDL_STORE_ORIGIN: undefined,
  MDL_STORAGE_STATE: undefined,
  MDL_HEADLESS: undefined,
  MDL_PROFILE: undefined,
};

async function withEnv<T>(values: Record<string, string | undefined>, body: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) saved.set(key, process.env[key]);

  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await body();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

interface Sandbox {
  root: string;
  recordDir: string;
  artifactsDir: string;
  historyPath: string;
  processInfo: ProcessInfo;
}

async function sandbox(): Promise<Sandbox> {
  const root = await mkdtemp(path.join(tmpdir(), 'mdl-console-store-'));
  return {
    root,
    recordDir: path.join(root, 'run-records'),
    artifactsDir: path.join(root, 'artifacts'),
    historyPath: path.join(root, 'ui', 'session-checks.json'),
    processInfo: { pid: 4242, nodeVersion: 'v22.0.0', uptimeSeconds: 90, platform: 'linux', cwd: root },
  };
}

function forbiddenRunner(): SessionCheckRunner {
  return async () => {
    throw new Error('the session check must never run without an explicit request');
  };
}

function attempt(runId: string, recordedAt: string): ApprovalRunRecord {
  return {
    runId,
    recordedAt,
    messageFile: '(pasted in the UI)',
    messageHash: MESSAGE_HASH,
    approvalHash: APPROVAL_HASH,
    payload: {} as ApprovalRunRecord['payload'],
    confirmation: { expected: '1901 crear', typed: '1901 crear' },
    status: 'attempted-unresolved',
    note: 'written before the click',
  };
}

function outcome(runId: string, patch: Partial<RunOutcomeRecord> = {}): RunOutcomeRecord {
  return {
    runId,
    finishedAt: '2026-03-01T10:05:00.000Z',
    status: 'created',
    shipmentId: '#EM2001',
    costShown: { summaryModality: 'Andreani · $1234', detailShipmentData: null },
    buyButtonVisible: true,
    buyCardText: null,
    reconciliation: null,
    reportPath: 'artifacts/executor-demo/create-run.json',
    recordedBy: 'executor',
    durationMs: 4242,
    ...patch,
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function keyOf(messageHash: unknown, runId: unknown): string {
  return JSON.stringify([messageHash, runId]);
}

function conditionalFailure(): Error {
  const error = new Error('The conditional request failed');
  error.name = 'ConditionalCheckFailedException';
  return error;
}

/** A small in-memory document client, enough for the console's read path. */
class FakeDynamoDBDocumentClient {
  readonly items = new Map<string, Record<string, unknown>>();

  async send(command: unknown): Promise<unknown> {
    if (command instanceof ScanCommand) {
      return { Items: [...this.items.values()].map((item) => clone(item)) };
    }
    if (command instanceof PutCommand) {
      const input = (command as PutCommand).input;
      const item = clone(input['Item']) as Record<string, unknown>;
      const key = keyOf(item['messageHash'], item['runId']);
      if (input.ConditionExpression === 'attribute_not_exists(runId)' && this.items.has(key)) {
        throw conditionalFailure();
      }
      this.items.set(key, item);
      return {};
    }
    if (command instanceof UpdateCommand) {
      const input = (command as UpdateCommand).input;
      const key = input['Key'] as Record<string, unknown>;
      const item = this.items.get(keyOf(key['messageHash'], key['runId']));
      if (input.ConditionExpression === 'attribute_exists(messageHash)' && item === undefined) {
        throw conditionalFailure();
      }
      if (item === undefined) throw new Error('the fake refuses to create an item through Update');
      const names = (input.ExpressionAttributeNames ?? {}) as Record<string, string>;
      const values = (input.ExpressionAttributeValues ?? {}) as Record<string, unknown>;
      item[names['#outcome'] ?? 'outcome'] = clone(values[':outcome']);
      return {};
    }
    throw new Error(`the fake does not implement ${String(command)}`);
  }
}

function depsFor(box: Sandbox, runStore?: ConsoleDeps['runStore']): ConsoleDeps {
  return resolveConsoleDeps({
    recordDir: box.recordDir,
    artifactsDir: box.artifactsDir,
    sessionCheckHistoryPath: box.historyPath,
    sessionCheckRunner: forbiddenRunner(),
    processInfo: box.processInfo,
    ...(runStore === undefined ? {} : { runStore }),
  });
}

const created = attempt(CREATED_RUN, '2026-03-01T10:00:00.000Z');
const open = attempt(OPEN_RUN, '2026-03-02T09:00:00.000Z');
const createdOutcome = outcome(CREATED_RUN);
const orphanOutcome = outcome(ORPHAN_RUN, {
  finishedAt: '2026-03-03T08:05:00.000Z',
  shipmentId: '#EM2003',
});

/** Writes the same two attempts and one orphan outcome through the file API. */
async function seedFileStore(box: Sandbox): Promise<void> {
  const store = fileRunStore(box.recordDir);
  await store.writeAttempt(created);
  await store.writeAttempt(open);
  await store.writeOutcome(createdOutcome);
  await mkdir(box.recordDir, { recursive: true });
  await writeFile(
    outcomeRecordPath(box.recordDir, ORPHAN_RUN),
    `${JSON.stringify(orphanOutcome, null, 2)}\n`,
    'utf8',
  );
}

/** Writes the same documents into the fake table through the Dynamo API. */
async function seedDynamoStore(): Promise<{
  fake: FakeDynamoDBDocumentClient;
  store: ReturnType<typeof dynamoRunStore>;
}> {
  const fake = new FakeDynamoDBDocumentClient();
  const store = dynamoRunStore({
    tableName: TABLE,
    client: fake as unknown as DynamoDBDocumentClient,
  });

  await store.writeAttempt(created);
  await store.writeAttempt(open);
  await store.writeOutcome(createdOutcome);

  // The store refuses to write an orphan; a malformed/legacy item can still
  // carry an outcome with no pre-click record, which the console must report.
  const { runId: _runId, ...orphanOutcomeMap } = orphanOutcome;
  fake.items.set(keyOf(MESSAGE_HASH, ORPHAN_RUN), {
    messageHash: MESSAGE_HASH,
    runId: ORPHAN_RUN,
    outcome: orphanOutcomeMap,
  });

  return { fake, store };
}

function warningTexts(warnings: readonly { message: string }[]): string[] {
  return warnings.map((warning) => warning.message);
}

/** Resolution text is store-specific; compare the rest of the row exactly. */
function withoutResolution(row: RunRow): Omit<RunRow, 'resolution'> {
  const { resolution: _resolution, ...rest } = row;
  return rest;
}

test('the console builds the same runs from a file store and a Dynamo store', async () => {
  const box = await sandbox();
  try {
    await mkdir(path.join(box.artifactsDir, 'executor-demo'), { recursive: true });
    await seedFileStore(box);
    const { store: dynamoStore } = await seedDynamoStore();

    await withEnv(CLEAN_ENV, async () => {
      const fromFiles = await readConsole(depsFor(box, fileRunStore(box.recordDir)));
      const fromDynamo = await readConsole(depsFor(box, dynamoStore));

      assert.deepEqual(
        fromDynamo.runs.rows.map(withoutResolution),
        fromFiles.runs.rows.map(withoutResolution),
      );
      assert.deepEqual(warningTexts(fromDynamo.runs.warnings), warningTexts(fromFiles.runs.warnings));

      // The sources are the stores' own labels; the file store names the
      // orphan file, the table names the item.
      assert.ok(fromFiles.runs.warnings[0]?.source.endsWith(`${ORPHAN_RUN}.outcome.json`));
      assert.equal(
        fromDynamo.runs.warnings[0]?.source,
        `dynamodb:${TABLE}/${ORPHAN_RUN} (outcome)`,
      );

      const createdRow = fromFiles.runs.rows.find((row) => row.runId === CREATED_RUN);
      assert.ok(createdRow);
      assert.equal(createdRow.status, 'attempted-unresolved');
      assert.equal(createdRow.outcome, 'created');
      assert.equal(createdRow.shipmentId, '#EM2001');
      assert.equal(createdRow.durationMs, 4242);
      assert.equal(createdRow.unresolved, false);
      assert.equal(createdRow.resolution, null);
      assert.equal(createdRow.artifactDir, 'executor-demo');
      assert.deepEqual(createdRow.problems, []);

      const openRow = fromFiles.runs.rows.find((row) => row.runId === OPEN_RUN);
      assert.ok(openRow);
      assert.equal(openRow.outcome, null);
      assert.equal(openRow.unresolved, true);
      assert.ok(
        openRow.problems.includes(
          'el registro no dice dónde quedaron los artefactos: no hay desenlace escrito',
        ),
      );

      const dynamoOpen = fromDynamo.runs.rows.find((row) => row.runId === OPEN_RUN);
      assert.ok(dynamoOpen);
      assert.ok(
        [openRow, dynamoOpen].every((row) => {
          const resolution = row.resolution ?? '';
          return (
            !/artifacts\/run-records/.test(resolution) &&
            /resolvé desde la consola/.test(resolution)
          );
        }),
        'store-mode resolution names the console action and never a file-path instruction',
      );
      assert.match(dynamoOpen.resolution ?? '', new RegExp(`dynamodb:${TABLE}/${OPEN_RUN}`));

      assert.deepEqual(warningTexts(fromFiles.runs.warnings), [ORPHAN_OUTCOME_PROBLEM]);
      assert.equal(fromFiles.runs.total, 2);
      assert.deepEqual(
        fromFiles.runs.rows.map((row) => row.runId),
        [OPEN_RUN, CREATED_RUN],
      );
    });
  } finally {
    await rm(box.root, { recursive: true, force: true });
  }
});

test('a store read failure is a warning and no rows, never a thrown request', async () => {
  const box = await sandbox();
  try {
    const failing: RunStore = {
      async loadAll() {
        return [];
      },
      async writeAttempt() {
        throw new Error('not used');
      },
      async writeOutcome() {
        throw new Error('not used');
      },
      describe(runId) {
        return { record: `fake:${runId}`, outcome: `fake:${runId} (outcome)` };
      },
      async listDocuments() {
        throw new Error('the table is unreachable');
      },
    };

    await withEnv(CLEAN_ENV, async () => {
      const snapshot = await readConsole(depsFor(box, failing));
      assert.equal(snapshot.status, 'ok');
      assert.deepEqual(snapshot.runs.rows, []);
      assert.equal(snapshot.runs.total, 0);
      assert.deepEqual(snapshot.runs.warnings, [
        {
          source: box.recordDir,
          message: 'no se pudo leer el directorio de registros: the table is unreachable',
        },
      ]);
    });
  } finally {
    await rm(box.root, { recursive: true, force: true });
  }
});

test('readConsole without a store still uses the original file path', async () => {
  const box = await sandbox();
  try {
    await mkdir(path.join(box.artifactsDir, 'executor-demo'), { recursive: true });
    await seedFileStore(box);

    await withEnv(CLEAN_ENV, async () => {
      const plainDeps = depsFor(box);
      assert.equal(plainDeps.runStore, undefined);

      const direct = await readConsole(plainDeps);
      const throughStore = await readConsole(depsFor(box, fileRunStore(box.recordDir)));

      assert.deepEqual(
        direct.runs.rows.map(withoutResolution),
        throughStore.runs.rows.map(withoutResolution),
      );
      assert.deepEqual(warningTexts(direct.runs.warnings), warningTexts(throughStore.runs.warnings));
      assert.equal(direct.runs.rows.length, 2);
      assert.ok(direct.runs.rows.some((row) => row.runId === CREATED_RUN));

      const directOpen = direct.runs.rows.find((row) => row.runId === OPEN_RUN);
      assert.ok(directOpen);
      assert.match(directOpen.resolution ?? '', /human resolution/);
      assert.match(directOpen.resolution ?? '', new RegExp(`${OPEN_RUN}\\.outcome\\.json`));
    });
  } finally {
    await rm(box.root, { recursive: true, force: true });
  }
});