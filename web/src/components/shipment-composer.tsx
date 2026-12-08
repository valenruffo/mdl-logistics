"use client";

import { useEffect, useMemo, useState, useTransition } from "react";

import { parseShipmentMessage, type MessageView } from "@/app/actions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { MessageModality } from "../../../src/core/types";
import type { FormField } from "../../../src/ui/form";
import type { EnqueueResponse } from "@/types";

type ValuesByModality = Record<MessageModality, Record<string, string>>;

interface Submission {
  kind: "idle" | "ok" | "error";
  message: string;
  runId?: string;
  state?: string;
}

function valuesOf(fields: readonly FormField[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of fields) values[field.key] = field.value;
  return values;
}

function groupFields(fields: readonly FormField[]): Map<string, FormField[]> {
  const groups = new Map<string, FormField[]>();
  for (const field of fields) {
    const current = groups.get(field.groupLabel) ?? [];
    current.push(field);
    groups.set(field.groupLabel, current);
  }
  return groups;
}

export function ShipmentComposer() {
  const [message, setMessage] = useState("");
  const [view, setView] = useState<MessageView | null>(null);
  const [parsedMessage, setParsedMessage] = useState<string | null>(null);
  const [modalidad, setModalidad] = useState<MessageModality>("domicilio");
  const [valuesByModality, setValuesByModality] = useState<ValuesByModality | null>(null);
  const [analysisPending, startAnalysis] = useTransition();
  const [enqueuePending, setEnqueuePending] = useState(false);
  const [submission, setSubmission] = useState<Submission>({ kind: "idle", message: "" });

  const parsedView = view?.status === "parsed" ? view : null;
  const currentFields = parsedView?.fieldsByModalidad[modalidad] ?? [];
  const currentValues = valuesByModality?.[modalidad] ?? {};
  const groups = useMemo(() => groupFields(currentFields), [currentFields]);
  const messageIsParsed = parsedMessage === message && parsedView !== null;

  function applyAnalysis(result: MessageView, sourceMessage: string) {
    setView(result);
    if (result.status === "parsed") {
      setParsedMessage(sourceMessage);
      setModalidad(result.modalidad);
      setValuesByModality({
        domicilio: valuesOf(result.fieldsByModalidad.domicilio),
        sucursal: valuesOf(result.fieldsByModalidad.sucursal),
      });
    } else {
      setParsedMessage(null);
      setValuesByModality(null);
    }
  }

  function analyze() {
    setSubmission({ kind: "idle", message: "" });
    startAnalysis(async () => {
      const result = await parseShipmentMessage(message);
      applyAnalysis(result, message);
    });
  }

  // Parse after a short pause so the preview is already there when the operator
  // reaches for Encolar. The explicit Analizar button remains for immediacy.
  useEffect(() => {
    if (message.trim() === "") {
      setView(null);
      setParsedMessage(null);
      setValuesByModality(null);
      return;
    }

    let active = true;
    const timer = window.setTimeout(() => {
      startAnalysis(async () => {
        const result = await parseShipmentMessage(message);
        if (active) applyAnalysis(result, message);
      });
    }, 450);

    return () => {
      active = false;
      window.clearTimeout(timer);
    };
    // `startAnalysis` is stable; the message is the only parse input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [message]);

  function changeModality(next: MessageModality) {
    setModalidad(next);
    setValuesByModality((current) => {
      if (current === null) return current;
      return {
        domicilio: { ...current.domicilio, modalidad: "domicilio" },
        sucursal: { ...current.sucursal, modalidad: "sucursal" },
      };
    });
    setSubmission({ kind: "idle", message: "" });
  }

  function changeField(key: string, value: string) {
    setValuesByModality((current) => {
      if (current === null) return current;
      return {
        ...current,
        [modalidad]: { ...current[modalidad], [key]: value },
      };
    });
  }

  async function enqueue() {
    if (!messageIsParsed || valuesByModality === null) {
      setSubmission({
        kind: "error",
        message: "Analizá el mensaje actual antes de encolar.",
      });
      return;
    }

    setEnqueuePending(true);
    setSubmission({ kind: "idle", message: "" });
    try {
      const form = { ...valuesByModality[modalidad], modalidad };
      const response = await fetch("/api/shipments", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message, form, modality: modalidad }),
      });
      const body = (await response.json()) as
        | EnqueueResponse
        | { reason?: string; error?: string; errors?: { field: string; message: string }[] };

      if (response.status === 202 && "runId" in body) {
        setSubmission({
          kind: "ok",
          message: "Corrida encolada.",
          runId: body.runId,
          state: body.state,
        });
      } else if (response.status === 409) {
        setSubmission({
          kind: "error",
          message: "reason" in body && body.reason ? body.reason : "El mensaje ya tiene una corrida abierta.",
        });
      } else if ("errors" in body && Array.isArray(body.errors) && body.errors.length > 0) {
        setSubmission({
          kind: "error",
          message: body.errors.map((issue) => `${issue.field}: ${issue.message}`).join(" · "),
        });
      } else {
        setSubmission({
          kind: "error",
          message:
            ("reason" in body && body.reason) ||
            ("error" in body && body.error) ||
            "No se pudo encolar la corrida.",
        });
      }
    } catch {
      setSubmission({ kind: "error", message: "No se pudo contactar al servidor." });
    } finally {
      setEnqueuePending(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle>Mensaje de WhatsApp</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <Textarea
            aria-label="Mensaje"
            className="min-h-56 font-mono text-sm"
            placeholder="Pegá el mensaje del pedido"
            value={message}
            onChange={(event) => {
              setMessage(event.target.value);
              setSubmission({ kind: "idle", message: "" });
            }}
          />
          <div className="flex flex-wrap items-center gap-3">
            <Button
              disabled={analysisPending || message.trim() === ""}
              onClick={analyze}
              type="button"
              variant="outline"
            >
              {analysisPending ? "Analizando…" : "Analizar"}
            </Button>
            <Button
              disabled={!messageIsParsed || enqueuePending}
              onClick={enqueue}
              type="button"
            >
              {enqueuePending ? "Encolando…" : "Encolar"}
            </Button>
            {parsedMessage !== null && parsedMessage !== message ? (
              <span className="text-sm text-amber-700">
                El mensaje cambió: analizalo de nuevo.
              </span>
            ) : null}
          </div>
        </CardContent>
      </Card>

      {view?.status === "rejected" ? (
        <Card>
          <CardHeader>
            <CardTitle>El mensaje no se puede usar</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-2 text-sm">
            {view.missing.length > 0 ? (
              <div>
                <p className="font-medium">Faltan datos</p>
                <ul className="list-disc pl-5">
                  {view.missing.map((item) => (
                    <li key={`${item.field}-${item.label}`}>{item.reason}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {view.invalid.length > 0 ? (
              <div>
                <p className="font-medium">Datos inválidos</p>
                <ul className="list-disc pl-5">
                  {view.invalid.map((item) => (
                    <li key={`${item.field}-${item.label}`}>
                      {item.label}: {item.reason}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {view.unknownLabels.length > 0 ? (
              <div>
                <p className="font-medium">Líneas desconocidas</p>
                <ul className="list-disc pl-5">
                  {view.unknownLabels.map((label) => (
                    <li key={label}>{label}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      {parsedView !== null ? (
        <Card>
          <CardHeader>
            <CardTitle>Datos a encolar</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-5">
            {parsedView.warnings.length > 0 ? (
              <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
                {parsedView.warnings.map((warning) => (
                  <p key={warning.code}>{warning.message}</p>
                ))}
              </div>
            ) : null}

            {[...groups.entries()].map(([groupLabel, fields]) => (
              <section className="flex flex-col gap-3" key={groupLabel}>
                <h2 className="text-sm font-semibold">{groupLabel}</h2>
                <div className="grid gap-3 sm:grid-cols-2">
                  {fields.map((field) => {
                    const value = currentValues[field.key] ?? "";
                    const id = `field-${field.key}`;
                    const wide = field.wide ? "sm:col-span-2" : "";

                    if (field.kind === "modalidad") {
                      return (
                        <div className={`flex flex-col gap-1.5 ${wide}`} key={field.key}>
                          <Label htmlFor={id}>{field.label}</Label>
                          <Select
                            value={modalidad}
                            onValueChange={(next) => changeModality(next as MessageModality)}
                          >
                            <SelectTrigger id={id} className="w-full">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="domicilio">domicilio</SelectItem>
                              <SelectItem value="sucursal">sucursal</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                      );
                    }

                    if (field.kind === "province") {
                      return (
                        <div className={`flex flex-col gap-1.5 ${wide}`} key={field.key}>
                          <Label htmlFor={id}>
                            {field.label}
                            {field.required ? " *" : ""}
                          </Label>
                          <Select
                            value={value}
                            onValueChange={(next) => changeField(field.key, String(next ?? ""))}
                          >
                            <SelectTrigger id={id} className="w-full">
                              <SelectValue placeholder="Elegí una provincia" />
                            </SelectTrigger>
                            <SelectContent>
                              {parsedView.provinces.map((province) => (
                                <SelectItem key={province.code} value={province.name}>
                                  {province.name}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          {field.help ? (
                            <p className="text-xs text-muted-foreground">{field.help}</p>
                          ) : null}
                        </div>
                      );
                    }

                    return (
                      <div className={`flex flex-col gap-1.5 ${wide}`} key={field.key}>
                        <div className="flex items-center gap-2">
                          <Label htmlFor={id}>
                            {field.label}
                            {field.required ? " *" : ""}
                          </Label>
                          {field.unit ? (
                            <span className="text-xs text-muted-foreground">{field.unit}</span>
                          ) : null}
                          {field.derived.length > 0 ? (
                            <Badge variant="secondary">derivado</Badge>
                          ) : null}
                        </div>
                        <Input
                          id={id}
                          inputMode={field.kind === "measure" ? "decimal" : undefined}
                          value={value}
                          onChange={(event) => changeField(field.key, event.target.value)}
                        />
                        {field.help ? (
                          <p className="text-xs text-muted-foreground">{field.help}</p>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </section>
            ))}
          </CardContent>
        </Card>
      ) : null}

      {submission.kind !== "idle" ? (
        <Card
          className={
            submission.kind === "ok"
              ? "border-green-300 bg-green-50"
              : "border-red-300 bg-red-50"
          }
        >
          <CardContent className="flex flex-col gap-1 pt-4 text-sm">
            <p className={submission.kind === "ok" ? "text-green-900" : "text-red-900"}>
              {submission.message}
            </p>
            {submission.runId ? (
              <p className="font-mono text-xs">
                run: {submission.runId} · estado: {submission.state}
              </p>
            ) : null}
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}