/**
 * The panel's measured input limits, enforced through the public
 * `requestFromForm` (the one function the legacy UI, the dashboard API and the
 * worker all use). Offline and fictional.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { FIELD_LIMITS, fieldLimit, fieldLimitUnit } from '../../src/core/field-limits';
import { formFieldsForBothModalities, requestFromForm, type FormKey } from '../../src/ui/form';
import { parseMessage } from '../../src/core/parse-message';
import { HAPPY_MESSAGE } from './fixtures';

const DOMICILIO: Record<string, string> = {
  modalidad: 'domicilio',
  zipCode: '1419',
  province: 'Ciudad Autónoma de Buenos Aires',
  city: 'Villa Ejemplo',
  address: 'Calle Falsa',
  number: '742',
  complement: '2b',
  neighborhood: 'Villa Ejemplo',
  name: 'Prueba',
  lastName: 'Automatica',
  height: '10',
  width: '10',
  depth: '10',
  weight: '500',
  declaredValue: '1000',
};

const SUCURSAL: Record<string, string> = {
  modalidad: 'sucursal',
  zipCode: '1419',
  sucursal: 'Sucursal de prueba',
  name: 'Prueba',
  lastName: 'Automatica',
  email: 'prueba@example.com',
  telefono: '1155551234',
  height: '10',
  width: '10',
  depth: '10',
  weight: '500',
  declaredValue: '1000',
};

const NUMERIC: ReadonlySet<string> = new Set(['height', 'width', 'depth', 'weight', 'declaredValue', 'telefono']);

function filler(key: string, length: number): string {
  return (NUMERIC.has(key) ? '9' : 'a').repeat(length);
}

function baseFor(key: string): Record<string, string> {
  return key === 'telefono' ? SUCURSAL : DOMICILIO;
}

const entries = Object.entries(FIELD_LIMITS) as [FormKey, number][];

test('the base forms are valid', () => {
  assert.equal(requestFromForm(DOMICILIO).ok, true);
  assert.equal(requestFromForm(SUCURSAL).ok, true);
});

for (const [key, limit] of entries) {
  const base = baseFor(key);

  test(`${key}: exactly ${limit} characters pass`, () => {
    const result = requestFromForm({ ...base, [key]: filler(key, limit) });
    assert.equal(result.ok, true);
  });

  test(`${key}: ${limit + 1} characters are refused with the field and a Spanish message`, () => {
    const result = requestFromForm({ ...base, [key]: filler(key, limit + 1) });
    assert.equal(result.ok, false);
    if (result.ok) return;
    const issue = result.errors.find((candidate) => candidate.field === key);
    assert.ok(issue, `an issue for ${key}`);
    assert.match(issue.message, new RegExp(`máximo ${limit} ${fieldLimitUnit(key)} \\(tiene ${limit + 1}\\)$`));
    assert.match(issue.message, /^«[^»]+»: /);
  });
}

test('an over-limit value is never truncated: the form is refused, not rewritten', () => {
  const long = 'a'.repeat(120);
  const result = requestFromForm({ ...DOMICILIO, address: long });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(result.errors.map((issue) => issue.field), ['address']);
  assert.equal(result.errors[0]?.message, '«Calle»: máximo 100 caracteres (tiene 120)');
});

test('every over-limit field is reported at once', () => {
  const result = requestFromForm({ ...DOMICILIO, city: 'a'.repeat(31), number: '1234567' });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(result.errors.map((issue) => issue.field).sort(), ['city', 'number']);
});

test('the phone limit counts digits, not the punctuation the panel mask drops', () => {
  assert.equal(requestFromForm({ ...SUCURSAL, telefono: '+54 376 111-2233' }).ok, true);
  assert.equal(requestFromForm({ ...SUCURSAL, telefono: '+54 9 11 1234-5678 90' }).ok, true);
  const result = requestFromForm({ ...SUCURSAL, telefono: '+54 9 11 1234-5678 901' });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.errors[0]?.message, '«Teléfono»: máximo 15 dígitos (tiene 16)');
});

test('whitespace is collapsed before counting, like the rest of the form', () => {
  const result = requestFromForm({ ...DOMICILIO, city: `  ${'a'.repeat(30)}   ` });
  assert.equal(result.ok, true);
});

test('fields without a measured limit accept long values', () => {
  for (const key of ['name', 'lastName']) {
    assert.equal(fieldLimit(key), undefined);
    assert.equal(requestFromForm({ ...DOMICILIO, [key]: 'a'.repeat(400) }).ok, true);
  }
  assert.equal(requestFromForm({ ...SUCURSAL, email: `${'a'.repeat(390)}@example.com` }).ok, true);
  assert.equal(fieldLimit('nonexistent'), undefined);
  assert.equal(fieldLimit('toString'), undefined);
});

test('the form model exposes each limit as maxLength and nothing else', () => {
  const parsed = parseMessage(HAPPY_MESSAGE);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const forms = formFieldsForBothModalities(parsed.value);
  for (const fields of Object.values(forms)) {
    for (const field of fields) {
      assert.equal(field.maxLength, fieldLimit(field.key), field.key);
    }
  }
});
