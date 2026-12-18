"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type {
  LocalQueueItem,
  QueueEntry,
  QueueStatus,
} from "@/components/queue-types";

type DisplayStatus = QueueStatus | LocalQueueItem["status"];
type BadgeVariant = "default" | "secondary" | "destructive" | "outline";

interface DisplayItem {
  key: string;
  status: DisplayStatus;
  modality: QueueEntry["modality"];
  createdAt: string;
  runId?: string;
  shipmentId?: string | null;
  detail?: string | null;
  localTempId?: string;
  localError?: boolean;
}

const STATUS_META: Record<
  DisplayStatus,
  { label: string; variant: BadgeVariant }
> = {
  enqueued: { label: "En cola", variant: "secondary" },
  running: { label: "Corriendo", variant: "outline" },
  created: { label: "Creado", variant: "default" },
  "not-created": { label: "No creado", variant: "secondary" },
  unknown: { label: "Requiere revisión", variant: "destructive" },
  "session-expired": { label: "Sesión vencida", variant: "destructive" },
  refused: { label: "Rechazado", variant: "destructive" },
  error: { label: "Error", variant: "destructive" },
  "dry-run": { label: "Dry-run", variant: "outline" },
  submitting: { label: "Encolando…", variant: "secondary" },
};

function shortRunId(runId: string): string {
  return runId.length > 12 ? `${runId.slice(0, 8)}…` : runId;
}

function shortDetail(detail: string): string {
  const normalized = detail.trim().replace(/\s+/g, " ");
  return normalized.length > 90 ? `${normalized.slice(0, 90)}…` : normalized;
}

function timeLabel(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleTimeString("es-AR", {
    timeZone: "America/Argentina/Buenos_Aires",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function timestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function QueueStatusBadge({ status }: { status: DisplayStatus }) {
  const meta = STATUS_META[status];
  return (
    <Badge
      className={status === "running" ? "animate-pulse" : undefined}
      variant={meta.variant}
    >
      {meta.label}
    </Badge>
  );
}

export function QueuePanel({
  localItems,
  onDismissLocal,
}: {
  localItems: LocalQueueItem[];
  onDismissLocal: (tempId: string) => void;
}) {
  const [entries, setEntries] = useState<QueueEntry[]>([]);

  useEffect(() => {
    let stopped = false;
    let inFlight = false;

    const load = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const response = await fetch("/api/queue", { cache: "no-store" });
        if (!response.ok) return;
        const body = (await response.json()) as { entries?: QueueEntry[] };
        if (!stopped && Array.isArray(body.entries)) {
          setEntries(body.entries);
        }
      } catch {
        // The next tick retries; a transient polling failure is not an alert.
      } finally {
        inFlight = false;
      }
    };

    void load();
    const interval = window.setInterval(() => {
      void load();
    }, 2000);

    return () => {
      stopped = true;
      window.clearInterval(interval);
    };
  }, []);

  const serverRunIds = useMemo(
    () => new Set(entries.map((entry) => entry.runId)),
    [entries],
  );

  useEffect(() => {
    for (const item of localItems) {
      if (
        item.status === "enqueued" &&
        item.runId !== undefined &&
        serverRunIds.has(item.runId)
      ) {
        onDismissLocal(item.tempId);
      }
    }
  }, [localItems, onDismissLocal, serverRunIds]);

  const rows = useMemo(() => {
    const serverRows: DisplayItem[] = entries.map((entry) => ({
      key: `server:${entry.runId}`,
      status: entry.status,
      modality: entry.modality,
      createdAt: entry.createdAt,
      runId: entry.runId,
      shipmentId: entry.shipmentId,
      detail: entry.detail,
    }));

    const localRows: DisplayItem[] = localItems.flatMap((item) => {
      if (
        item.status === "enqueued" &&
        item.runId !== undefined &&
        serverRunIds.has(item.runId)
      ) {
        return [];
      }

      return [
        {
          key: `local:${item.tempId}`,
          status: item.status,
          modality: item.modality,
          createdAt: item.createdAt,
          runId: item.runId,
          detail: item.message ?? null,
          localTempId: item.tempId,
          localError: item.status === "error",
        },
      ];
    });

    return [...serverRows, ...localRows].sort(
      (left, right) => timestamp(right.createdAt) - timestamp(left.createdAt),
    );
  }, [entries, localItems, serverRunIds]);

  return (
    <Card className="gap-0 self-start py-0 lg:sticky lg:top-6">
      <CardHeader className="border-b py-4">
        <div className="flex items-center justify-between gap-3">
          <CardTitle className="flex items-center gap-2">
            Cola
            <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-normal text-muted-foreground">
              {rows.length}
            </span>
          </CardTitle>
          <Link
            className="text-sm text-muted-foreground hover:text-foreground hover:underline"
            href="/runs"
          >
            Ver corridas
          </Link>
        </div>
      </CardHeader>
      <CardContent className="px-0">
        {rows.length === 0 ? (
          <p className="px-4 py-8 text-center text-sm text-muted-foreground">
            No hay corridas en cola.
          </p>
        ) : (
          <ul className="max-h-[60vh] divide-y overflow-y-auto lg:max-h-[calc(100vh-13rem)]">
            {rows.map((item) => (
              <li className="flex flex-col gap-2 px-4 py-3" key={item.key}>
                <div className="flex items-center justify-between gap-2">
                  <QueueStatusBadge status={item.status} />
                  <time
                    className="text-xs text-muted-foreground"
                    dateTime={item.createdAt}
                  >
                    {timeLabel(item.createdAt)}
                  </time>
                </div>
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="text-muted-foreground">{item.modality}</span>
                  {item.runId ? (
                    <span
                      className="truncate font-mono text-muted-foreground"
                      title={item.runId}
                    >
                      {shortRunId(item.runId)}
                    </span>
                  ) : null}
                </div>
                {item.shipmentId ? (
                  <p className="truncate text-xs" title={item.shipmentId}>
                    Envío: {item.shipmentId}
                  </p>
                ) : null}
                {item.detail ? (
                  <p className="text-xs break-words text-muted-foreground">
                    {shortDetail(item.detail)}
                  </p>
                ) : null}
                {item.localError && item.localTempId ? (
                  <div>
                    <Button
                      onClick={() => {
                        if (item.localTempId) {
                          onDismissLocal(item.localTempId);
                        }
                      }}
                      size="xs"
                      type="button"
                      variant="ghost"
                    >
                      Descartar
                    </Button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
