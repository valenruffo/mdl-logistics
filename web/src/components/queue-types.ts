export type QueueStatus =
  | "enqueued"
  | "running"
  | "created"
  | "not-created"
  | "unknown"
  | "session-expired"
  | "refused"
  | "error"
  | "dry-run";

export type QueueModality = "domicilio" | "sucursal";

export interface QueueEntry {
  runId: string;
  status: QueueStatus;
  modality: QueueModality;
  createdAt: string;
  updatedAt: string;
  shipmentId: string | null;
  detail: string | null;
}

export interface LocalQueueItem {
  tempId: string;
  status: "submitting" | "error" | "enqueued";
  modality: QueueModality;
  createdAt: string;
  message?: string;
  runId?: string;
}
