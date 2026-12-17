"use client";

import { AlertCircle, CheckCircle2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useTransition } from "react";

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
import { fieldLimitUnit, limitedLength } from "../../../src/core/field-limits";
import type { MessageModality } from "../../../src/core/types";
import type { FormField } from "../../../src/ui/form";
import type { EnqueueResponse } from "@/types";

const MIN_MANUAL_ANALYSIS_MS = 500;

type ValuesByModality = Record<MessageModality, Record<string, string>>;

interface EnqueueSuccess {
  runId: string;
  modality: MessageModality;
  createdAt: string;
}

interface ShipmentComposerProps {
  onEnqueueStart?: (modality: MessageModality) => string;
  onEnqueueSuccess?: (tempId: string, result: EnqueueSuccess) => void;
  onEnqueueFailure?: (tempId: string, message: string) => void;
}

function valuesOf(fields: readonly FormField[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of fields) values[field.key] = field.value;
  return values;
}

/** The fields of the current form whose value exceeds the panel's measured limit. */
function overLimitFields(
  fields: readonly FormField[],
  values: Record<string, string>,
): FormField[] {
  return fields.filter((field) => {
    if (field.maxLength === undefined) return false;
    return limitedLength(field.key, values[field.key] ?? "") > field.maxLength;
  });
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

export function ShipmentComposer({
  onEnqueueStart,
  onEnqueueSuccess,
  onEnqueueFailure,
}: ShipmentComposerProps) {
  const [message, setMessage] = useState("");
  const [view, setView] = useState<MessageView | null>(null);
  const [parsedMessage, setParsedMessage] = useState<string | null>(null);
  const [modalidad, setModalidad] = useState<MessageModality>("domicilio");
  const [valuesByModality, setValuesByModality] = useState<ValuesByModality | null>(null);
  const [analysisPending, startAnalysis] = useTransition();
  const [enqueuePending, setEnqueuePending] = useState(false);
  const [validationMessage, setValidationMessage] = useState<string | null>(null);
  const resultRef = useRef<HTMLDivElement | null>(null);
  const scrollPending = useRef(false);

  const parsedView = view?.status === "parsed" ? view : null;
  const currentFields = useMemo(
    () => parsedView?.fieldsByModalidad[modalidad] ?? [],
    [parsedView, modalidad],
  );
  const currentValues = valuesByModality?.[modalidad] ?? {};
  const groups = useMemo(() => groupFields(currentFields), [currentFields]);
  const messageIsParsed = parsedMessage === message && parsedView !== null;
  const overLimit = overLimitFields(currentFields, currentValues);
  const hasOverLimit = overLimit.length > 0;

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
    setValidationMessage(null);
    startAnalysis(async () => {
      const startedAt = Date.now();
      const result = await parseShipmentMessage(message);
      const remaining = MIN_MANUAL_ANALYSIS_MS - (Date.now() - startedAt);
      if (remaining > 0) await new Promise((resolve) => window.setTimeout(resolve, remaining));
      scrollPending.current = true;
      applyAnalysis(result, message);
    });
  }

  // Scroll only after an explicit click, once the new result is rendered.
  useEffect(() => {
    if (!scrollPending.current) return;
    scrollPending.current = false;
    resultRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [view]);

  // Parse after a short pause so the preview is already there when the operator
  // reaches for Encolar. The explicit Analizar button remains for immediacy.
  useEffect(() => {
    if (message.trim() === "") {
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
    setValidationMessage(null);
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
      setValidationMessage("Analizá el mensaje actual antes de encolar.");
      return;
    }
    if (hasOverLimit) {
      setValidationMessage("Hay campos que superan el máximo del panel.");
      return;
    }

    const createdAt = new Date().toISOString();
    const tempId = onEnqueueStart?.(modalidad);
    setEnqueuePending(true);
    setValidationMessage(null);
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
        if (tempId !== undefined) {
          onEnqueueSuccess?.(tempId, {
            runId: body.runId,
            modality: modalidad,
            createdAt,
          });
        }
        return;
      }

      let failureMessage: string;
      if (response.status === 409) {
        failureMessage =
          "reason" in body && body.reason
            ? body.reason
            : "El mensaje ya tiene una corrida abierta.";
      } else if ("errors" in body && Array.isArray(body.errors) && body.errors.length > 0) {
        failureMessage = body.errors
          .map((issue) => `${issue.field}: ${issue.message}`)
          .join(" · ");
      } else {
        failureMessage =
          ("reason" in body && body.reason) ||
          ("error" in body && body.error) ||
          "No se pudo encolar la corrida.";
      }

      if (tempId !== undefined) {
        onEnqueueFailure?.(tempId, failureMessage);
      }
    } catch {
      if (tempId !== undefined) {
        onEnqueueFailure?.(tempId, "No se pudo contactar al servidor.");
      }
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
              const nextMessage = event.target.value;
              setMessage(nextMessage);
              setValidationMessage(null);
              if (nextMessage.trim() === "") {
                setView(null);
                setParsedMessage(null);
                setValuesByModality(null);
              }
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
              disabled={!messageIsParsed || enqueuePending || hasOverLimit}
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
            {messageIsParsed && hasOverLimit ? (
              <span className="text-sm text-red-700" role="alert">
                No se puede encolar: {overLimit.map((field) => field.label).join(", ")}{" "}
                {overLimit.length === 1 ? "supera" : "superan"} el máximo del panel.
              </span>
            ) : null}
            {validationMessage !== null ? (
              <span className="text-sm text-red-700" role="alert">
                {validationMessage}
              </span>
            ) : null}
          </div>
          <div aria-live="polite" className="text-sm" role="status">
            {analysisPending ? (
              <p>Analizando el mensaje…</p>
            ) : message.trim() === "" ? null : view?.status === "rejected" ? (
              <div className="flex flex-col gap-1 text-red-700">
                <p className="flex items-center gap-2 font-medium">
                  <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
                  No se pudo leer el mensaje
                </p>
                <ul className="list-disc pl-6">
                  {view.missing.map((item) => (
                    <li key={`missing-${item.field}-${item.label}`}>
                      Falta la línea «{item.label}».
                    </li>
                  ))}
                  {view.invalid.map((item) => (
                    <li key={`invalid-${item.field}-${item.label}`}>
                      «{item.label}» no es válido: {item.reason}
                    </li>
                  ))}
                </ul>
              </div>
            ) : messageIsParsed && parsedView !== null ? (
              <p className="flex items-start gap-2 text-green-700">
                <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span>
                  Mensaje analizado: se leyeron los datos. Revisalos abajo y, si está todo
                  bien, tocá Encolar.
                  {parsedView.warnings.length > 0
                    ? ` Hay ${parsedView.warnings.length} ${parsedView.warnings.length === 1 ? "aviso" : "avisos"} para revisar.`
                    : ""}
                </span>
              </p>
            ) : null}
          </div>
        </CardContent>
      </Card>

      {view?.status === "rejected" ? (
        <Card ref={resultRef} className="scroll-mt-4">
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
        <Card ref={resultRef} className="scroll-mt-4">
          <CardHeader>
            <CardTitle>Datos a encolar</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-5">
            {parsedView.warnings.length > 0 ? (
              <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
                <p className="mb-1 font-semibold">Revisá antes de encolar</p>
                <ul className="list-disc pl-5">
                  {parsedView.warnings.map((warning, index) => (
                    <li key={`${warning.code}-${index}`}>{warning.message}</li>
                  ))}
                </ul>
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

                    const limit = field.maxLength;
                    const unit = fieldLimitUnit(field.key);
                    const length = limitedLength(field.key, value);
                    const over = limit !== undefined && length > limit;
                    const nearLimit = limit !== undefined && length >= Math.ceil(limit * 0.8);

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
                          // Digit-counted fields (phone) accept punctuation the panel
                          // drops, so a raw maxLength would cut valid input.
                          maxLength={unit === "caracteres" ? limit : undefined}
                          aria-invalid={over || undefined}
                          aria-describedby={limit === undefined ? undefined : `${id}-limit`}
                          value={value}
                          onChange={(event) => changeField(field.key, event.target.value)}
                        />
                        {limit !== undefined && (nearLimit || over) ? (
                          <p
                            id={`${id}-limit`}
                            className={`text-xs ${over ? "text-red-700" : "text-muted-foreground"}`}
                            role={over ? "alert" : undefined}
                          >
                            <span>
                              {length}/{limit}
                            </span>
                            {over ? ` · Máximo ${limit} ${unit}: acortá el valor.` : null}
                          </p>
                        ) : null}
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
    </div>
  );
}
