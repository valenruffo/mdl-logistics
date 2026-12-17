"use server";

import { parseMessage } from "../../../src/core/parse-message";
import { PROVINCE_OPTIONS } from "../../../src/core/provinces";
import type { MessageModality, ParseWarning } from "../../../src/core/types";
import { warningMessageEs } from "@/components/analysis-messages";
import {
  formFieldsForBothModalities,
  type FormField,
  type FormIssue,
} from "../../../src/ui/form";

export interface ParsedMessageView {
  status: "parsed";
  modalidad: MessageModality;
  fieldsByModalidad: Record<MessageModality, FormField[]>;
  provinces: { code: string; name: string }[];
  warnings: { code: string; message: string }[];
}

export interface RejectedMessageView {
  status: "rejected";
  missing: { field: string; label: string; reason: string }[];
  invalid: { field: string; label: string; value: string; reason: string }[];
  unknownLabels: string[];
  errors: FormIssue[];
}

export type MessageView = ParsedMessageView | RejectedMessageView;

function warningView(warning: ParseWarning): { code: string; message: string } {
  return { code: warning.code, message: warningMessageEs(warning) };
}

/** Parses with the repository's own parser and returns the pure form model. */
export async function parseShipmentMessage(message: string): Promise<MessageView> {
  const parsed = parseMessage(message);
  if (!parsed.ok) {
    return {
      status: "rejected",
      missing: parsed.missing.map((item) => ({
        field: item.field,
        label: item.label,
        reason: `el mensaje no trae la línea «${item.label}»`,
      })),
      invalid: parsed.invalid.map((item) => ({
        field: item.field,
        label: item.label,
        value: item.value,
        reason: item.reason,
      })),
      unknownLabels: [...parsed.unknownLabels],
      errors: [],
    };
  }

  return {
    status: "parsed",
    modalidad: parsed.value.modality,
    fieldsByModalidad: formFieldsForBothModalities(parsed.value),
    provinces: PROVINCE_OPTIONS.map((option) => ({
      code: option.code,
      name: option.name,
    })),
    warnings: parsed.warnings.map(warningView),
  };
}