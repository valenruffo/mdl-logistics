/**
 * Input length limits of the Envío Nube panel, keyed by the form field keys of
 * `src/ui/form.ts`.
 *
 * Measured from the live panel on 2026-12-15 with `scripts/probe-field-limits.ts`
 * (read-only walk of both modalities; 400 characters typed into every visible
 * input, then the accepted length read back). Re-measure with:
 *
 *   node --import tsx scripts/probe-field-limits.ts
 *
 * Only fields where a limit was actually observed appear here; the panel's name,
 * last name and email inputs accepted all 400 characters, so they have no entry.
 * `zipCode` is deliberately absent: the panel mask accepted 4 digits, but the
 * form also takes 8-character CPA codes, which the digit probe could not test.
 *
 * Values are a number of characters of the field's text. Nothing truncates to
 * these: the form, the API and the worker refuse an over-limit value.
 */
import type { FormKey } from '../ui/form';

export const FIELD_LIMITS: Readonly<Partial<Record<FormKey, number>>> = {
  // Address group (`maxlength` attribute on the panel inputs).
  city: 30,
  address: 100,
  number: 6,
  complement: 30,
  neighborhood: 30,
  // Recipient phone (sucursal form): the panel's digit mask stops at 15 digits
  // (counted as digits, see `DIGIT_COUNTED`: spaces and dashes are dropped).
  telefono: 15,
  // Package measures: the panel masks stop accepting digits at these lengths.
  height: 3,
  width: 3,
  depth: 3,
  weight: 5,
  declaredValue: 16,
};

/**
 * Fields whose panel input is a digit mask: the panel keeps only the typed
 * digits, so `+54 376 111-2233` holds 13 digits and the limit counts those.
 */
const DIGIT_COUNTED: ReadonlySet<string> = new Set(['telefono']);

/** What the limit of `key` counts: digits of the value, or its characters. */
export function fieldLimitUnit(key: string): 'dígitos' | 'caracteres' {
  return DIGIT_COUNTED.has(key) ? 'dígitos' : 'caracteres';
}

/** The length of `value` in the unit the limit of `key` is measured in. */
export function limitedLength(key: string, value: string): number {
  return DIGIT_COUNTED.has(key) ? value.replace(/\D/g, '').length : value.length;
}

/** The measured limit of a form field, or `undefined` when none was measured. */
export function fieldLimit(key: string): number | undefined {
  return Object.prototype.hasOwnProperty.call(FIELD_LIMITS, key)
    ? FIELD_LIMITS[key as FormKey]
    : undefined;
}
