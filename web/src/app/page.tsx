import { ShipmentComposer } from "@/components/shipment-composer";

export default function Home() {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-5 px-4 py-6">
      <div>
        <h1 className="text-xl font-semibold">Encolar envío</h1>
        <p className="text-sm text-muted-foreground">
          Pegá el mensaje, revisá los datos y encolá la corrida.
        </p>
      </div>
      <ShipmentComposer />
    </main>
  );
}