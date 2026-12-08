import { app } from "@/server/api";
import { RunsTable } from "@/components/runs-table";
import type { RunsResponse } from "@/types";

export const dynamic = "force-dynamic";

async function loadRuns(): Promise<{
  data: RunsResponse | null;
  error: string | null;
}> {
  try {
    const response = await app.request("http://dashboard.local/api/runs");
    if (!response.ok) {
      return { data: null, error: "No se pudieron leer las corridas." };
    }
    return { data: (await response.json()) as RunsResponse, error: null };
  } catch {
    return { data: null, error: "No se pudieron leer las corridas." };
  }
}

export default async function RunsPage() {
  const { data, error } = await loadRuns();

  return (
    <main className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-5 px-4 py-6">
      <div>
        <h1 className="text-xl font-semibold">Corridas</h1>
        <p className="text-sm text-muted-foreground">
          Estado de las corridas y resolución humana de las abiertas.
        </p>
      </div>
      <RunsTable initialData={data} initialError={error} />
    </main>
  );
}