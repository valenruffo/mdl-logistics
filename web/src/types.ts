/** Safe, browser-facing shapes returned by the dashboard API. */

export interface RunRow {
  runId: string;
  recordedAt: string | null;
  state: string;
  shipmentId: string | null;
  durationMs: number | null;
  quote: string | null;
  unresolved: boolean;
  problems: string[];
}

export interface RunsResponse {
  rows: RunRow[];
  counts: {
    total: number;
    unresolved: number;
    created: number;
    unknown: number;
    notCreated: number;
  };
}

export interface SessionResponse {
  bucket: string;
  key: string;
  /** `admn_session` expiry in epoch seconds, or null when it is not readable. */
  expiresAt: number | null;
}

export interface EnqueueResponse {
  status: "enqueued";
  state: "enqueued";
  runId: string;
}

export interface LoginStartResponse {
  liveViewUrl: string;
  expiresIn: number;
}

export type LoginStatusResponse =
  | { status: "waiting"; liveViewUrl: string }
  | { status: "done"; expiresAt: number | null }
  | { status: "idle" };

export interface LoginCancelResponse {
  status: "cancelled";
}