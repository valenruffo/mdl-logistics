import { SessionPanel } from "@/components/session-panel";
import { app } from "@/server/api";
import type { SessionResponse } from "@/types";

export const dynamic = "force-dynamic";

async function loadSession(): Promise<{
  session: SessionResponse | null;
  error: string | null;
}> {
  try {
    const response = await app.request("http://dashboard.local/api/session");
    const body = (await response.json()) as SessionResponse | { error?: string };
    if (!response.ok || !("expiresAt" in body)) {
      return {
        session: null,
        error: "error" in body && body.error ? body.error : "No se pudo leer la sesión.",
      };
    }
    return { session: body, error: null };
  } catch {
    return { session: null, error: "No se pudo leer la sesión." };
  }
}

export default async function SessionPage() {
  const { session, error } = await loadSession();

  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-5 px-4 py-6">
      <div>
        <h1 className="text-xl font-semibold">Sesión</h1>
        <p className="text-sm text-muted-foreground">
          Vencimiento de admn_session y reemplazo del storage state en S3.
        </p>
      </div>
      <SessionPanel initialError={error} initialSession={session} />
    </main>
  );
}