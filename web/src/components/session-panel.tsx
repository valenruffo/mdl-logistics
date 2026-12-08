"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type {
  LoginStartResponse,
  LoginStatusResponse,
  SessionResponse,
} from "@/types";

const DAY_MS = 86_400_000;
const POLL_INTERVAL_MS = 2_000;
const REMOTE_WIDTH = 1280;
const REMOTE_HEIGHT = 800;

// The DCV client touches browser globals. Keep it out of the server render;
// this component is the client boundary.
const DcvLiveView = dynamic(
  () =>
    import("@/components/dcv-live-view").then(
      (module) => module.DcvLiveView,
    ),
  { ssr: false },
);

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
  const [hasFile, setHasFile] = useState(false);
  const [liveViewUrl, setLiveViewUrl] = useState<string | null>(null);
  const [liveViewConnected, setLiveViewConnected] = useState(false);
  const [liveViewError, setLiveViewError] = useState<string | null>(null);
  const [renewing, setRenewing] = useState(false);
  const [renewMessage, setRenewMessage] = useState<string | null>(null);
  const [renewError, setRenewError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/session", { cache: "no-store" });
      const body = (await response.json()) as SessionResponse | { error?: string };
      if (!response.ok || !("expiresAt" in body)) {
        setError(
          "error" in body && body.error
            ? body.error
            : "No se pudo leer la sesión.",
        );
        return;
      }
      setSession(body);
      setError(null);
    } catch {
      setError("No se pudo contactar al servidor.");
    }
  }, []);

  const poll = useCallback(async () => {
    try {
      const response = await fetch("/api/session/login", { cache: "no-store" });
      const body = (await response.json()) as
        | LoginStatusResponse
        | { error?: string };
      if (!response.ok || !("status" in body)) {
        setRenewError(
          "error" in body && body.error
            ? body.error
            : "No se pudo consultar la renovación.",
        );
        return;
      }

      if (body.status === "done") {
        setLiveViewUrl(null);
        setLiveViewConnected(false);
        setLiveViewError(null);
        setRenewError(null);
        setRenewMessage("Sesión renovada");
        await refresh();
        return;
      }

      if (body.status === "idle") {
        setLiveViewUrl(null);
        setLiveViewConnected(false);
        setLiveViewError(null);
        setRenewMessage(null);
        return;
      }

      // Keep the URL the live view is already connected with. The status route
      // mints a fresh one for callers that need to reconnect; replacing the
      // prop every two seconds would restart the DCV authentication.
      setLiveViewUrl((current) => current ?? body.liveViewUrl);
    } catch {
      setRenewError("No se pudo contactar al servidor.");
    }
  }, [refresh]);

  // Poll only while the live view is mounted. Setting the same URL again does
  // not restart the interval; `done`, `idle` and cancel do.
  useEffect(() => {
    if (liveViewUrl === null) return;
    const interval = setInterval(() => {
      void poll();
    }, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [liveViewUrl, poll]);

  // The live view is a full-screen modal; keep the page behind it still.
  useEffect(() => {
    if (liveViewUrl === null) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [liveViewUrl]);

  async function startRenewal() {
    setRenewing(true);
    setRenewError(null);
    setRenewMessage(null);
    setLiveViewConnected(false);
    setLiveViewError(null);
    try {
      const response = await fetch("/api/session/login", { method: "POST" });
      const body = (await response.json()) as
        | LoginStartResponse
        | { error?: string };
      if (!response.ok || !("liveViewUrl" in body)) {
        setRenewError(
          "error" in body && body.error
            ? body.error
            : "No se pudo iniciar la renovación.",
        );
        return;
      }

      setLiveViewUrl(body.liveViewUrl);
      setRenewMessage(
        "Iniciá sesión en la tienda desde la vista remota. Si te ofrece una clave de acceso o recuperación, usala ahí; al volver al panel la sesión se guarda sola.",
      );
    } catch {
      setRenewError("No se pudo contactar al servidor.");
    } finally {
      setRenewing(false);
    }
  }

  async function retryLiveView() {
    setLiveViewUrl(null);
    await startRenewal();
  }

  async function cancelRenewal() {
    setLiveViewUrl(null);
    setLiveViewConnected(false);
    setLiveViewError(null);
    setRenewMessage(null);
    try {
      const response = await fetch("/api/session/login", { method: "DELETE" });
      const body = (await response.json()) as { error?: string };
      if (!response.ok) {
        setRenewError(body.error ?? "No se pudo cancelar la renovación.");
        return;
      }
      setRenewError(null);
    } catch {
      setRenewError("No se pudo contactar al servidor.");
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
      setHasFile(false);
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
            <span className="font-medium">Vence en:</span>{" "}
            {expiryLabel(session?.expiresAt ?? null)}
          </p>
          <p className="font-mono text-xs">
            bucket: {session?.bucket ?? "—"} · key: {session?.key ?? "storage-state.json"}
          </p>
          {error !== null ? <p className="text-red-700">{error}</p> : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Renovar sesión</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <p className="text-sm text-muted-foreground">
            Abrí la tienda en una vista remota e iniciá sesión como siempre. Si
            el ingreso ofrece una clave de acceso o recuperación, usala ahí: la
            ventana deja navegar y escribir libremente hasta volver al panel.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={renewing || liveViewUrl !== null}
              onClick={() => void startRenewal()}
              type="button"
            >
              {renewing ? "Abriendo…" : "Renovar sesión"}
            </Button>
          </div>
          {renewError !== null && liveViewUrl === null ? (
            <p className="text-sm text-red-700">{renewError}</p>
          ) : null}
          {renewMessage !== null && liveViewUrl === null ? (
            <p className="text-sm text-muted-foreground">{renewMessage}</p>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Reemplazo manual (alternativa)</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <p className="text-sm text-muted-foreground">
            Alternativa a la vista remota: subir un storage-state.json exportado
            desde una sesión ya iniciada.
          </p>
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
                setHasFile(file !== undefined);
                if (file !== undefined) void upload(file);
              }}
            />
          </div>
          <div>
            <Button
              disabled={uploading || !hasFile}
              onClick={() => inputRef.current?.click()}
              type="button"
              variant="outline"
            >
              {uploading ? "Subiendo…" : "Elegir archivo"}
            </Button>
          </div>
          {status !== null ? (
            <p className="text-sm text-muted-foreground">{status}</p>
          ) : null}
        </CardContent>
      </Card>

      {liveViewUrl !== null ? (
        <div
          aria-labelledby="live-view-title"
          aria-modal="true"
          className="fixed inset-0 z-50 flex flex-col bg-background"
          role="dialog"
        >
          <header className="flex flex-wrap items-start justify-between gap-3 border-b px-4 py-3">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <h2 className="text-lg font-semibold" id="live-view-title">
                Renovar sesión
              </h2>
              <p
                className={
                  liveViewError !== null
                    ? "text-sm text-red-700"
                    : "text-sm text-muted-foreground"
                }
                role={liveViewError !== null ? "alert" : undefined}
              >
                {liveViewError ??
                  (liveViewConnected
                    ? "Vista remota conectada."
                    : "Conectando…")}
              </p>
              {renewError !== null ? (
                <p className="text-sm text-red-700" role="alert">
                  {renewError}
                </p>
              ) : null}
              {renewMessage !== null ? (
                <p className="text-sm text-muted-foreground">
                  {renewMessage}
                </p>
              ) : null}
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {liveViewError !== null ? (
                <Button
                  disabled={renewing}
                  onClick={() => void retryLiveView()}
                  type="button"
                  variant="outline"
                >
                  {renewing ? "Reintentando…" : "Reintentar"}
                </Button>
              ) : null}
              <Button
                onClick={() => void cancelRenewal()}
                type="button"
                variant="outline"
              >
                Cancelar
              </Button>
            </div>
          </header>
          <div className="min-h-0 flex-1 overflow-hidden bg-black">
            <DcvLiveView
              signedUrl={liveViewUrl}
              remoteWidth={REMOTE_WIDTH}
              remoteHeight={REMOTE_HEIGHT}
              onConnected={() => {
                setLiveViewConnected(true);
                setLiveViewError(null);
              }}
              onError={(message) => {
                setLiveViewConnected(false);
                setLiveViewError(message);
              }}
              onDisconnected={() => {
                setLiveViewConnected(false);
                setLiveViewError("La vista remota se desconectó.");
              }}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}