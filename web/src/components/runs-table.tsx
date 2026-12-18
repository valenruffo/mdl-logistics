"use client";

import { useCallback, useEffect, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { RunsResponse, RunRow } from "@/types";

type ResolutionStatus = "created" | "not-created";

function stateBadge(state: string) {
  if (state === "created") return <Badge>creado</Badge>;
  if (state === "not-created") return <Badge variant="secondary">sin crear</Badge>;
  if (state === "unknown") return <Badge variant="destructive">desconocido</Badge>;
  return <Badge variant="outline">sin resolver</Badge>;
}

function durationLabel(durationMs: number | null): string {
  if (durationMs === null) return "—";
  if (durationMs < 1000) return `${durationMs} ms`;
  return `${(durationMs / 1000).toFixed(1)} s`;
}

// The run records store UTC ISO timestamps. The operators are in Argentina, so
// show Buenos Aires time (UTC-3, no daylight saving) regardless of the device
// or server timezone; a fixed zone also renders identically on server and client.
const BUENOS_AIRES_DATE_TIME = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/Argentina/Buenos_Aires",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function dateLabel(recordedAt: string | null): string {
  if (recordedAt === null) return "—";
  // A stamp without a zone designator is UTC in our records; without this it
  // would be read in the local zone of whoever renders it.
  const hasZone = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(recordedAt);
  const date = new Date(hasZone ? recordedAt : `${recordedAt}Z`);
  if (Number.isNaN(date.getTime())) return recordedAt.replace("T", " ").slice(0, 19);
  return BUENOS_AIRES_DATE_TIME.format(date);
}

export function RunsTable({
  initialData,
  initialError,
}: {
  initialData: RunsResponse | null;
  initialError: string | null;
}) {
  const [data, setData] = useState<RunsResponse | null>(initialData);
  const [error, setError] = useState<string | null>(initialError);
  const [refreshing, setRefreshing] = useState(false);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [resolutionStatus, setResolutionStatus] = useState<ResolutionStatus>("not-created");
  const [shipmentId, setShipmentId] = useState("");
  const [resolutionError, setResolutionError] = useState<string | null>(null);
  const [resolutionPending, setResolutionPending] = useState(false);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const response = await fetch("/api/runs", { cache: "no-store" });
      const body = (await response.json()) as RunsResponse | { reason?: string };
      if (!response.ok || !("rows" in body)) {
        setError(
          "reason" in body && body.reason
            ? body.reason
            : "No se pudieron leer las corridas.",
        );
        return;
      }
      setData(body);
      setError(null);
    } catch {
      setError("No se pudo contactar al servidor.");
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    let stopped = false;
    let inFlight = false;

    const tick = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const response = await fetch("/api/runs", { cache: "no-store" });
        if (stopped || !response.ok) return;
        const body = (await response.json()) as RunsResponse;
        if (!stopped) {
          setData(body);
          setError(null);
        }
      } catch {
        // The next tick retries; a transient polling failure is not an alert.
      } finally {
        inFlight = false;
      }
    };

    const interval = window.setInterval(() => {
      void tick();
    }, 5000);
    return () => {
      stopped = true;
      window.clearInterval(interval);
    };
  }, []);

  function openResolver(runId: string) {
    setResolvingId((current) => (current === runId ? null : runId));
    setResolutionStatus("not-created");
    setShipmentId("");
    setResolutionError(null);
  }

  async function submitResolution(runId: string) {
    setResolutionPending(true);
    setResolutionError(null);
    try {
      const response = await fetch("/api/runs/resolve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          runId,
          status: resolutionStatus,
          ...(resolutionStatus === "created" ? { shipmentId } : {}),
        }),
      });
      const body = (await response.json()) as { reason?: string };
      if (!response.ok) {
        setResolutionError(body.reason ?? "No se pudo resolver la corrida.");
        return;
      }
      setResolvingId(null);
      setShipmentId("");
      await refresh();
    } catch {
      setResolutionError("No se pudo contactar al servidor.");
    } finally {
      setResolutionPending(false);
    }
  }

  const rows = data?.rows ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-sm text-muted-foreground">
          {data === null
            ? "Sin datos"
            : `${data.counts.total} corridas · ${data.counts.unresolved} sin resolver · ${data.counts.created} creadas`}
        </div>
        <Button onClick={() => void refresh()} size="sm" type="button" variant="outline">
          {refreshing ? "Actualizando…" : "Actualizar"}
        </Button>
      </div>

      {error !== null ? (
        <p className="rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-900">
          {error}
        </p>
      ) : null}

      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Corrida</TableHead>
            <TableHead>Fecha</TableHead>
            <TableHead>Estado</TableHead>
            <TableHead>Envío</TableHead>
            <TableHead>Duración</TableHead>
            <TableHead>Cotización</TableHead>
            <TableHead>Acción</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.length === 0 ? (
            <TableRow>
              <TableCell className="py-6 text-center text-muted-foreground" colSpan={7}>
                No hay corridas registradas.
              </TableCell>
            </TableRow>
          ) : (
            rows.map((row: RunRow) => (
              <TableRow key={row.runId}>
                <TableCell>
                  <div className="max-w-56 truncate font-mono text-xs" title={row.runId}>
                    {row.runId}
                  </div>
                  {row.problems.length > 0 ? (
                    <div className="mt-1 max-w-72 whitespace-normal text-xs text-amber-700">
                      {row.problems.join(" · ")}
                    </div>
                  ) : null}
                </TableCell>
                <TableCell className="text-xs">{dateLabel(row.recordedAt)}</TableCell>
                <TableCell>{stateBadge(row.state)}</TableCell>
                <TableCell>{row.shipmentId ?? "—"}</TableCell>
                <TableCell>{durationLabel(row.durationMs)}</TableCell>
                <TableCell className="max-w-56 truncate" title={row.quote ?? undefined}>
                  {row.quote ?? "—"}
                </TableCell>
                <TableCell>
                  {row.unresolved ? (
                    <div className="flex min-w-64 flex-col gap-2">
                      <Button
                        onClick={() => openResolver(row.runId)}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        Resolver
                      </Button>
                      {resolvingId === row.runId ? (
                        <div className="flex flex-col gap-2 rounded-md border p-2">
                          <label className="text-xs font-medium" htmlFor={`resolution-${row.runId}`}>
                            Resultado
                          </label>
                          <select
                            className="h-8 rounded-md border bg-background px-2 text-sm"
                            id={`resolution-${row.runId}`}
                            value={resolutionStatus}
                            onChange={(event) =>
                              setResolutionStatus(event.target.value as ResolutionStatus)
                            }
                          >
                            <option value="not-created">sin crear</option>
                            <option value="created">creado</option>
                          </select>
                          {resolutionStatus === "created" ? (
                            <Input
                              aria-label="ID de envío"
                              placeholder="#EM"
                              value={shipmentId}
                              onChange={(event) => setShipmentId(event.target.value)}
                            />
                          ) : null}
                          <div className="flex gap-2">
                            <Button
                              disabled={resolutionPending}
                              onClick={() => void submitResolution(row.runId)}
                              size="sm"
                              type="button"
                            >
                              {resolutionPending ? "Guardando…" : "Guardar"}
                            </Button>
                            <Button
                              onClick={() => setResolvingId(null)}
                              size="sm"
                              type="button"
                              variant="ghost"
                            >
                              Cancelar
                            </Button>
                          </div>
                          {resolutionError !== null ? (
                            <p className="whitespace-normal text-xs text-red-700">
                              {resolutionError}
                            </p>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    "—"
                  )}
                </TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </div>
  );
}