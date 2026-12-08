"use client";

import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { SessionResponse } from "@/types";

const DAY_MS = 86_400_000;

function expiryLabel(expiresAt: number | null): string {
  if (expiresAt === null) return "desconocido";
  const remaining = expiresAt * 1000 - Date.now();
  if (remaining <= 0) return "vencida";
  const days = Math.floor(remaining / DAY_MS);
  return `${days} ${days === 1 ? "día" : "días"}`;
}

export function SessionPanel({
  initialSession,
  initialError,
}: {
  initialSession: SessionResponse | null;
  initialError: string | null;
}) {
  const [session, setSession] = useState<SessionResponse | null>(initialSession);
  const [error, setError] = useState<string | null>(initialError);
  const [status, setStatus] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  async function refresh() {
    try {
      const response = await fetch("/api/session", { cache: "no-store" });
      const body = (await response.json()) as SessionResponse | { error?: string };
      if (!response.ok || !("expiresAt" in body)) {
        setError("error" in body && body.error ? body.error : "No se pudo leer la sesión.");
        return;
      }
      setSession(body);
      setError(null);
    } catch {
      setError("No se pudo contactar al servidor.");
    }
  }

  async function upload(file: File) {
    setUploading(true);
    setStatus("Subiendo…");
    try {
      let storageState: unknown;
      try {
        storageState = JSON.parse(await file.text());
      } catch {
        setStatus("El archivo no es JSON válido.");
        return;
      }

      const response = await fetch("/api/session", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(storageState),
      });
      const body = (await response.json()) as { error?: string };
      if (!response.ok) {
        setStatus(body.error ?? "No se pudo reemplazar la sesión.");
        return;
      }

      setStatus("Sesión actualizada.");
      await refresh();
    } catch {
      setStatus("No se pudo contactar al servidor.");
    } finally {
      setUploading(false);
      if (inputRef.current !== null) inputRef.current.value = "";
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle>Sesión del panel</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2 text-sm">
          <p>
            <span className="font-medium">Vence en:</span> {expiryLabel(session?.expiresAt ?? null)}
          </p>
          <p className="font-mono text-xs">
            bucket: {session?.bucket ?? "—"} · key: {session?.key ?? "storage-state.json"}
          </p>
          {error !== null ? <p className="text-red-700">{error}</p> : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Reemplazar storage-state.json</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="storage-state">Archivo JSON</Label>
            <Input
              accept="application/json,.json"
              disabled={uploading}
              id="storage-state"
              ref={inputRef}
              type="file"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file !== undefined) void upload(file);
              }}
            />
          </div>
          <div>
            <Button
              disabled={uploading || inputRef.current?.files?.length === 0}
              onClick={() => inputRef.current?.click()}
              type="button"
              variant="outline"
            >
              {uploading ? "Subiendo…" : "Elegir archivo"}
            </Button>
          </div>
          {status !== null ? <p className="text-sm text-muted-foreground">{status}</p> : null}
        </CardContent>
      </Card>
    </div>
  );
}