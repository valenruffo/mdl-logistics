/**
 * Closed, non-authoritative dashboard queue status.
 *
 * This document is a read model for operators. It never contains the message,
 * recipient, form or session material, and it is not an input to the shipment
 * gate: the run store's attempts/outcomes remain the safety authority.
 */

export const QUEUE_STATUSES = [
  'enqueued',
  'running',
  'created',
  'not-created',
  'unknown',
  'session-expired',
  'refused',
  'error',
  'dry-run',
] as const;

export type QueueStatus = (typeof QUEUE_STATUSES)[number];

/** Named status constants for callers that should not spell string literals. */
export const QUEUE_STATUS = {
  ENQUEUED: 'enqueued',
  RUNNING: 'running',
  CREATED: 'created',
  NOT_CREATED: 'not-created',
  UNKNOWN: 'unknown',
  SESSION_EXPIRED: 'session-expired',
  REFUSED: 'refused',
  ERROR: 'error',
  DRY_RUN: 'dry-run',
} as const satisfies Record<string, QueueStatus>;

export const QUEUE_MODALITIES = ['domicilio', 'sucursal'] as const;
export type QueueModality = (typeof QUEUE_MODALITIES)[number];

/** The exact shape returned by `GET /api/queue`. */
export interface QueueEntry {
  runId: string;
  status: QueueStatus;
  modality: QueueModality;
  createdAt: string;
  updatedAt: string;
  shipmentId: string | null;
  detail: string | null;
}

/** Details stay short so a failed queue item cannot become a payload dump. */
export const QUEUE_DETAIL_MAX_LENGTH = 300;

/** One safe display/error line: whitespace-normalized and bounded. */
export function shortQueueDetail(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const oneLine = value.replace(/\s+/g, ' ').trim();
  if (oneLine === '') return null;
  return oneLine.slice(0, QUEUE_DETAIL_MAX_LENGTH);
}