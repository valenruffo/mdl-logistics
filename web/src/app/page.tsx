"use client";

import { useCallback, useState } from "react";

import { QueuePanel } from "@/components/queue-panel";
import type { LocalQueueItem } from "@/components/queue-types";
import { ShipmentComposer } from "@/components/shipment-composer";

type EnqueueSuccess = {
  runId: string;
  modality: LocalQueueItem["modality"];
  createdAt: string;
};

export default function Home() {
  const [localItems, setLocalItems] = useState<LocalQueueItem[]>([]);

  const onEnqueueStart = useCallback(
    (modality: LocalQueueItem["modality"]): string => {
      const tempId = crypto.randomUUID();
      const item: LocalQueueItem = {
        tempId,
        status: "submitting",
        modality,
        createdAt: new Date().toISOString(),
      };
      setLocalItems((current) => [item, ...current]);
      return tempId;
    },
    [],
  );

  const onEnqueueSuccess = useCallback(
    (tempId: string, result: EnqueueSuccess) => {
      const item: LocalQueueItem = {
        tempId: `${tempId}:enqueued`,
        status: "enqueued",
        modality: result.modality,
        createdAt: result.createdAt,
        runId: result.runId,
      };
      setLocalItems((current) => [
        item,
        ...current.filter((candidate) => candidate.tempId !== tempId),
      ]);
    },
    [],
  );

  const onEnqueueFailure = useCallback((tempId: string, message: string) => {
    setLocalItems((current) =>
      current.map((item) =>
        item.tempId === tempId ? { ...item, status: "error", message } : item,
      ),
    );
  }, []);

  const dismissLocal = useCallback((tempId: string) => {
    setLocalItems((current) =>
      current.filter((item) => item.tempId !== tempId),
    );
  }, []);

  return (
    <main className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-5 px-4 py-6">
      <div>
        <h1 className="text-xl font-semibold">Encolar envío</h1>
        <p className="text-sm text-muted-foreground">
          Pegá el mensaje, revisá los datos y encolá la corrida.
        </p>
      </div>
      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0">
          <ShipmentComposer
            onEnqueueFailure={onEnqueueFailure}
            onEnqueueStart={onEnqueueStart}
            onEnqueueSuccess={onEnqueueSuccess}
          />
        </div>
        <QueuePanel localItems={localItems} onDismissLocal={dismissLocal} />
      </div>
    </main>
  );
}
