/**
 * DynamoDB backend for the run-record storage seam.
 *
 * One item per attempt: `messageHash` is the partition key, `runId` the sort
 * key, and the pre-click record lives flat next to an `outcome` map that only
 * exists once an outcome is known. Both documents of the gate therefore travel
 * together, so a half-written pair cannot be represented.
 *
 * The read rules are the file backend's, not new ones: a malformed item or an
 * unusable outcome refuses the run, and a client error never looks like "no
 * attempts". The gate (`./gates`) is untouched.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  PutCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';

import { GateRefused, type ExistingRun, type RunOutcomeStatus } from './gates';
import type { ApprovalRunRecord, RunOutcomeRecord } from './runRecord';
import {
  ORPHAN_OUTCOME_PROBLEM,
  type RunRecordDocument,
  type RunStore,
} from './runStore';

export interface DynamoRunStoreOptions {
  /** The dedicated run-record table. */
  tableName: string;
  /** Defaults to the ambient AWS region chain when omitted. */
  region?: string;
  /** Injectable for offline tests; the ambient credential chain is used otherwise. */
  client?: DynamoDBDocumentClient;
}

const OUTCOME_STATUSES: readonly RunOutcomeStatus[] = ['created', 'unknown', 'not-created'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textOf(source: Record<string, unknown>, key: string): string | null {
  const value = source[key];
  return typeof value === 'string' ? value : null;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (isRecord(error) && typeof error['message'] === 'string') return error['message'];
  return String(error);
}

function printValue(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** JSON round-trip: drops `undefined` optional fields exactly like the file backend. */
function toPlain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isConditionalCheckFailed(error: unknown): boolean {
  return isRecord(error) && error['name'] === 'ConditionalCheckFailedException';
}

interface RawDocumentRead {
  value: Record<string, unknown> | null;
  problems: string[];
}

/** The tolerant counterpart of the gate's fail-closed item read. */
function readAttemptItem(item: Record<string, unknown>): RawDocumentRead {
  const problems: string[] = [];
  if (textOf(item, 'messageHash') === null) problems.push('el registro no trae messageHash');
  if (textOf(item, 'approvalHash') === null) problems.push('el registro no trae approvalHash');

  // A record the gate would refuse is not a usable document either; the
  // console shows the problem instead of the row.
  if (problems.length > 0) return { value: null, problems };
  return { value: item, problems: [] };
}

/** The tolerant counterpart of the gate's fail-closed outcome read. */
function readOutcomeItem(value: unknown): RawDocumentRead {
  if (!isRecord(value)) {
    return {
      value: null,
      problems: ['el desenlace no es un objeto JSON: se trata como no resuelto'],
    };
  }

  const status = textOf(value, 'status');
  if (status === null || !OUTCOME_STATUSES.includes(status as RunOutcomeStatus)) {
    return {
      value: null,
      problems: [
        'el desenlace trae un status que no se puede usar: se trata como no resuelto (no se copia el valor)',
      ],
    };
  }

  return { value, problems: [] };
}

function nextPageKey(
  key: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (key === undefined || key === null) return undefined;
  return Object.keys(key).length === 0 ? undefined : key;
}

function compareRuns(left: ExistingRun, right: ExistingRun): number {
  if (left.runId < right.runId) return -1;
  if (left.runId > right.runId) return 1;
  // The file backend cannot hold two attempts with one runId; a table can, so
  // keep the order deterministic even for that malformed state.
  if (left.messageHash < right.messageHash) return -1;
  if (left.messageHash > right.messageHash) return 1;
  return 0;
}

export function dynamoRunStore(options: DynamoRunStoreOptions): RunStore {
  const tableName = options.tableName;
  const client =
    options.client ??
    DynamoDBDocumentClient.from(new DynamoDBClient({ region: options.region }));

  function recordLabel(runId: string): string {
    return `dynamodb:${tableName}/${runId}`;
  }

  function outcomeLabel(runId: string): string {
    return `${recordLabel(runId)} (outcome)`;
  }

  function decodeOutcome(label: string, value: unknown): ExistingRun['outcome'] {
    if (!isRecord(value)) {
      throw new GateRefused(`the run outcome ${label} could not be parsed`, [
        printValue(value),
        'an unreadable outcome is treated as unresolved, and an unreadable record stops the run',
      ]);
    }

    const status = textOf(value, 'status');
    if (status === null || !OUTCOME_STATUSES.includes(status as RunOutcomeStatus)) {
      throw new GateRefused(`the run outcome ${label} has an unusable status`, [
        `received: ${printValue(value['status'] ?? null)}`,
        `expected one of: ${OUTCOME_STATUSES.join(', ')}`,
      ]);
    }

    return {
      status: status as RunOutcomeStatus,
      finishedAt: textOf(value, 'finishedAt') ?? '(not recorded)',
      shipmentId: textOf(value, 'shipmentId'),
    };
  }

  function decodeAttempt(item: Record<string, unknown>): ExistingRun {
    const runId = textOf(item, 'runId') ?? '';
    const label = recordLabel(runId === '' ? '(unknown run)' : runId);

    if (textOf(item, 'messageHash') === null || textOf(item, 'approvalHash') === null) {
      throw new GateRefused(`the run record ${label} could not be parsed`, [
        'expected an object with at least messageHash and approvalHash',
        'the record may describe a shipment that already exists, so the run stops instead of guessing',
      ]);
    }

    const confirmation = isRecord(item['confirmation']) ? item['confirmation'] : null;
    const rawOutcome = item['outcome'];

    return {
      runId,
      recordedAt: textOf(item, 'recordedAt') ?? '(not recorded)',
      messageHash: textOf(item, 'messageHash') ?? '',
      approvalHash: textOf(item, 'approvalHash') ?? '',
      confirmationToken:
        confirmation === null
          ? ''
          : (textOf(confirmation, 'typed') ?? textOf(confirmation, 'expected') ?? ''),
      outcome:
        rawOutcome === undefined || rawOutcome === null
          ? null
          : decodeOutcome(label, rawOutcome),
    };
  }

  async function findMessageHash(runId: string): Promise<string | null> {
    let exclusiveStartKey: Record<string, unknown> | undefined;

    do {
      let page;
      try {
        page = await client.send(
          new ScanCommand({
            TableName: tableName,
            ConsistentRead: true,
            FilterExpression: 'runId = :runId',
            ExpressionAttributeValues: { ':runId': runId },
            ProjectionExpression: 'messageHash, runId',
            ...(exclusiveStartKey === undefined
              ? {}
              : { ExclusiveStartKey: exclusiveStartKey }),
          }),
        );
      } catch (error) {
        throw new GateRefused(`could not find the run record ${recordLabel(runId)}`, [
          describeError(error),
        ]);
      }

      for (const item of page.Items ?? []) {
        if (!isRecord(item)) continue;
        if (textOf(item, 'runId') !== runId) continue;
        const messageHash = textOf(item, 'messageHash');
        if (messageHash !== null) return messageHash;
      }

      exclusiveStartKey = nextPageKey(page.LastEvaluatedKey);
    } while (exclusiveStartKey !== undefined);

    return null;
  }

  return {
    async listDocuments(): Promise<RunRecordDocument[]> {
      const items: unknown[] = [];
      let exclusiveStartKey: Record<string, unknown> | undefined;

      do {
        let page;
        try {
          page = await client.send(
            new ScanCommand({
              TableName: tableName,
              ConsistentRead: true,
              ...(exclusiveStartKey === undefined
                ? {}
                : { ExclusiveStartKey: exclusiveStartKey }),
            }),
          );
        } catch (error) {
          throw new GateRefused(
            `could not read the run records in DynamoDB table ${tableName}`,
            [describeError(error)],
          );
        }

        for (const item of page.Items ?? []) items.push(item);

        exclusiveStartKey = nextPageKey(page.LastEvaluatedKey);
      } while (exclusiveStartKey !== undefined);

      const documents: RunRecordDocument[] = [];
      for (const item of items) {
        if (!isRecord(item)) {
          documents.push({
            runId: '(unknown run)',
            attempt: null,
            outcome: null,
            problems: ['el registro no es un objeto JSON'],
          });
          continue;
        }

        const runId = textOf(item, 'runId') ?? '(unknown run)';
        const rawOutcome = item['outcome'];
        const hasOutcome = rawOutcome !== undefined && rawOutcome !== null;

        // The item is the attempt plus the outcome attribute; the raw attempt
        // document is the item without that attribute.
        const attemptItem: Record<string, unknown> = { ...item };
        delete attemptItem['outcome'];

        const attemptContent = Object.keys(attemptItem).filter(
          (key) => key !== 'runId' && key !== 'messageHash',
        );
        const orphan = hasOutcome && attemptContent.length === 0;

        let outcome: Record<string, unknown> | null = null;
        let outcomeProblems: string[] = [];
        if (hasOutcome) {
          const read = readOutcomeItem(rawOutcome);
          outcome = read.value;
          outcomeProblems = read.problems;
          // writeOutcome stores the outcome map without its key; restore it so
          // the raw document has the same shape as the file backend's.
          if (outcome !== null && textOf(outcome, 'runId') === null) {
            outcome = { runId, ...outcome };
          }
        }

        if (orphan) {
          documents.push({
            runId,
            attempt: null,
            outcome,
            problems: [ORPHAN_OUTCOME_PROBLEM],
          });
          continue;
        }

        const attempt = readAttemptItem(attemptItem);
        documents.push({
          runId,
          attempt: attempt.value,
          outcome,
          // The file console never opens the outcome of a record it could not
          // read, so its warning carries the attempt problem alone.
          problems: [
            ...attempt.problems,
            ...(attempt.value === null ? [] : outcomeProblems),
          ],
        });
      }

      return documents;
    },

    async loadAll(): Promise<ExistingRun[]> {
      const items: Record<string, unknown>[] = [];
      let exclusiveStartKey: Record<string, unknown> | undefined;

      do {
        let page;
        try {
          page = await client.send(
            new ScanCommand({
              TableName: tableName,
              ConsistentRead: true,
              ...(exclusiveStartKey === undefined
                ? {}
                : { ExclusiveStartKey: exclusiveStartKey }),
            }),
          );
        } catch (error) {
          throw new GateRefused(
            `could not read the run records in DynamoDB table ${tableName}`,
            [describeError(error)],
          );
        }

        for (const item of page.Items ?? []) {
          if (!isRecord(item)) {
            throw new GateRefused(
              `the run record ${recordLabel('(unknown run)')} could not be parsed`,
              [
                'expected an object with at least messageHash and approvalHash',
                'the record may describe a shipment that already exists, so the run stops instead of guessing',
              ],
            );
          }
          items.push(item);
        }

        exclusiveStartKey = nextPageKey(page.LastEvaluatedKey);
      } while (exclusiveStartKey !== undefined);

      return items.map(decodeAttempt).sort(compareRuns);
    },

    async writeAttempt(record: ApprovalRunRecord): Promise<string> {
      const label = recordLabel(record.runId);
      const item = toPlain(record) as unknown as Record<string, unknown>;
      // The outcome is a separate attribute written only by writeOutcome, so a
      // caller's extra field can never smuggle a half-written pair into a put.
      delete item['outcome'];
      item['messageHash'] = record.messageHash;
      item['runId'] = record.runId;

      try {
        await client.send(
          new PutCommand({
            TableName: tableName,
            Item: item,
            // The attempt's own sort key: an existing attempt is never rewritten,
            // while a different run for the same message stays writable.
            ConditionExpression: 'attribute_not_exists(runId)',
          }),
        );
      } catch (error) {
        if (isConditionalCheckFailed(error)) {
          throw new GateRefused(`the run record ${label} already exists`, [
            describeError(error),
            'the pre-click record is never rewritten; its outcome belongs in the outcome attribute',
          ]);
        }
        throw new GateRefused(`could not write the run record ${label}`, [describeError(error)]);
      }

      return label;
    },

    async writeOutcome(outcome: RunOutcomeRecord): Promise<string> {
      const label = outcomeLabel(outcome.runId);
      const messageHash = await findMessageHash(outcome.runId);

      if (messageHash === null) {
        throw new GateRefused(`could not write the run outcome ${label}`, [
          `no pre-click record for run ${outcome.runId} exists in DynamoDB table ${tableName}`,
          'an outcome is only written onto an existing attempt, never as a new item',
        ]);
      }

      const outcomeItem = toPlain(outcome) as unknown as Record<string, unknown>;
      // The item's sort key already names the run; the outcome map mirrors the
      // design's outcome fields without duplicating the key.
      delete outcomeItem['runId'];

      try {
        await client.send(
          new UpdateCommand({
            TableName: tableName,
            Key: { messageHash, runId: outcome.runId },
            UpdateExpression: 'SET #outcome = :outcome',
            // An orphan outcome cannot create a phantom item: the update is
            // conditional on the attempt's partition key already existing.
            ConditionExpression: 'attribute_exists(messageHash)',
            ExpressionAttributeNames: { '#outcome': 'outcome' },
            ExpressionAttributeValues: { ':outcome': outcomeItem },
          }),
        );
      } catch (error) {
        throw new GateRefused(`could not write the run outcome ${label}`, [describeError(error)]);
      }

      return label;
    },

    describe(runId: string): { record: string; outcome: string } {
      return { record: recordLabel(runId), outcome: outcomeLabel(runId) };
    },
  };
}