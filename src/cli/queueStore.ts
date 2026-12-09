/**
 * Best-effort DynamoDB read model for the dashboard's queue-status panel.
 *
 * One item per runId. `expiresAt` is storage-only TTL metadata and is never
 * exposed through the QueueEntry contract. This store is deliberately not part
 * of the shipment gate: it has no authority over duplicate decisions, retries,
 * or the create click.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  PutCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';

import {
  QUEUE_MODALITIES,
  QUEUE_STATUSES,
  type QueueEntry,
  type QueueModality,
  type QueueStatus,
} from '../core/queue';

/** Seven days, in seconds, as required by the DynamoDB TTL attribute. */
export const QUEUE_TTL_SECONDS = 7 * 24 * 60 * 60;
/** The dashboard never needs more than the latest 50 entries. */
export const QUEUE_LIST_MAX = 50;
/** One Scan page. Pagination, not a single arbitrary page, selects newest rows. */
export const QUEUE_SCAN_PAGE_SIZE = 100;
/** Hard bound on evaluated rows before sorting the collected entries. */
export const QUEUE_SCAN_MAX_EVALUATED = 1000;
/** Secondary safety bound for a client that keeps returning continuation keys. */
const QUEUE_SCAN_MAX_PAGES = 100;

export type QueueEntryPatch = Partial<
  Pick<QueueEntry, 'status' | 'modality' | 'shipmentId' | 'detail'>
>;

export interface QueueStore {
  put(entry: QueueEntry): Promise<void>;
  update(runId: string, patch: QueueEntryPatch): Promise<void>;
  list(limit?: number): Promise<QueueEntry[]>;
}

export interface QueueStoreOptions {
  /** The dedicated queue-status table. */
  tableName: string;
  /** Defaults to the ambient AWS region chain when omitted. */
  region?: string;
  /** Injectable for offline tests; ambient credentials are used otherwise. */
  client?: DynamoDBDocumentClient;
  /** Milliseconds since epoch; defaults to Date.now. */
  now?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textOf(source: Record<string, unknown>, key: string): string | null {
  const value = source[key];
  return typeof value === 'string' ? value : null;
}

function isQueueStatus(value: unknown): value is QueueStatus {
  return typeof value === 'string' && (QUEUE_STATUSES as readonly string[]).includes(value);
}

function isQueueModality(value: unknown): value is QueueModality {
  return typeof value === 'string' && (QUEUE_MODALITIES as readonly string[]).includes(value);
}

function isTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

/**
 * A storage row is usable only if it has the complete public contract. Extra
 * storage attributes (including `expiresAt`) are ignored; malformed rows are
 * skipped rather than allowed to break the dashboard listing.
 */
function decodeEntry(value: unknown): QueueEntry | null {
  if (!isRecord(value)) return null;

  const runId = textOf(value, 'runId');
  const status = value['status'];
  const modality = value['modality'];
  const createdAt = textOf(value, 'createdAt');
  const updatedAt = textOf(value, 'updatedAt');
  const shipmentId = value['shipmentId'];
  const detail = value['detail'];

  if (runId === null || runId === '') return null;
  if (!isQueueStatus(status) || !isQueueModality(modality)) return null;
  if (createdAt === null || !isTimestamp(createdAt)) return null;
  if (updatedAt === null || !isTimestamp(updatedAt)) return null;
  if (shipmentId !== null && typeof shipmentId !== 'string') return null;
  if (detail !== null && typeof detail !== 'string') return null;

  return {
    runId,
    status,
    modality,
    createdAt,
    updatedAt,
    shipmentId,
    detail,
  };
}

function boundedLimit(limit: number | undefined): number {
  if (limit === undefined) return QUEUE_LIST_MAX;
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  return Math.min(Math.floor(limit), QUEUE_LIST_MAX);
}

function expiresAtFrom(now: number): number {
  return Math.floor(now / 1000) + QUEUE_TTL_SECONDS;
}

function continuationOf(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value) || Object.keys(value).length === 0) return undefined;
  return value;
}

export function createQueueStore(options: QueueStoreOptions): QueueStore {
  const tableName = options.tableName;
  const client =
    options.client ??
    DynamoDBDocumentClient.from(new DynamoDBClient({ region: options.region }));
  const now = options.now ?? Date.now;

  return {
    async put(entry: QueueEntry): Promise<void> {
      const item: QueueEntry & { expiresAt: number } = {
        runId: entry.runId,
        status: entry.status,
        modality: entry.modality,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        shipmentId: entry.shipmentId,
        detail: entry.detail,
        expiresAt: expiresAtFrom(now()),
      };

      await client.send(
        new PutCommand({
          TableName: tableName,
          Item: item,
        }),
      );
    },

    async update(runId: string, patch: QueueEntryPatch): Promise<void> {
      const currentTime = now();
      const names: Record<string, string> = {
        '#updatedAt': 'updatedAt',
        '#expiresAt': 'expiresAt',
      };
      const values: Record<string, unknown> = {
        ':updatedAt': new Date(currentTime).toISOString(),
        ':expiresAt': expiresAtFrom(currentTime),
      };
      const assignments = ['#updatedAt = :updatedAt', '#expiresAt = :expiresAt'];

      for (const key of ['status', 'modality', 'shipmentId', 'detail'] as const) {
        const value = patch[key];
        if (value === undefined) continue;
        names[`#${key}`] = key;
        values[`:${key}`] = value;
        assignments.push(`#${key} = :${key}`);
      }

      await client.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { runId },
          UpdateExpression: `SET ${assignments.join(', ')}`,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
        }),
      );
    },

    async list(limit = QUEUE_LIST_MAX): Promise<QueueEntry[]> {
      const pageLimit = boundedLimit(limit);
      if (pageLimit === 0) return [];

      const decoded: QueueEntry[] = [];
      let evaluated = 0;
      let pages = 0;
      let exclusiveStartKey: Record<string, unknown> | undefined;

      // A single Scan page is arbitrary in a table keyed by runId. Walk a
      // bounded prefix of the table first, then sort and truncate: a newer
      // item on a later page must not be hidden by older page-1 rows.
      while (
        pages < QUEUE_SCAN_MAX_PAGES &&
        evaluated < QUEUE_SCAN_MAX_EVALUATED
      ) {
        const remaining = QUEUE_SCAN_MAX_EVALUATED - evaluated;
        const requestLimit = Math.min(QUEUE_SCAN_PAGE_SIZE, remaining);
        const page = await client.send(
          new ScanCommand({
            TableName: tableName,
            Limit: requestLimit,
            ...(exclusiveStartKey === undefined
              ? {}
              : { ExclusiveStartKey: exclusiveStartKey }),
          }),
        );

        const items = Array.isArray(page.Items) ? page.Items : [];
        for (const item of items) {
          const entry = decodeEntry(item);
          if (entry !== null) decoded.push(entry);
        }
        pages += 1;

        const scanned =
          typeof page.ScannedCount === 'number' &&
          Number.isFinite(page.ScannedCount) &&
          page.ScannedCount >= 0
            ? Math.max(page.ScannedCount, items.length)
            : items.length;
        evaluated += scanned;
        exclusiveStartKey = continuationOf(page.LastEvaluatedKey);
        if (exclusiveStartKey === undefined) break;
      }

      decoded.sort((left, right) => {
        const byCreatedAt = right.createdAt.localeCompare(left.createdAt);
        if (byCreatedAt !== 0) return byCreatedAt;
        return right.runId.localeCompare(left.runId);
      });

      return decoded.slice(0, pageLimit);
    },
  };
}

// Familiar aliases matching the existing `dynamoRunStore` naming style.
export const dynamoQueueStore = createQueueStore;
export const queueStore = createQueueStore;