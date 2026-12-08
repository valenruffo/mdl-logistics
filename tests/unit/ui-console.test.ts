/**
 * The local UI's server logic (one page: paste, preview, approve, run).
 *
 * Everything here is offline and fictional (R11): no browser, no panel, no
 * network beyond a loopback socket. The two gates and the run record are the
 * existing ones from `src/cli/` — these tests pin that the UI *reuses* them
 * instead of growing its own.
 *
 * What is asserted:
 *  - a rejected message renders missing / invalid / unknown labels with reasons
 *    and leaves nothing actionable;
 *  - creating a shipment needs no ceremony: the message and the values on screen
 *    are enough, with no approval hash to echo back and no token to type (R10 as
 *    amended);
 *  - an unresolved prior attempt for the same message refuses the creation
 *    (reusing `assertNoBlockingPriorAttempt`), and so does a record that already
 *    created one;
 *  - the payload hash the executor receives is always computed here from the
 *    posted values, never taken from the client;
 *  - executor failures surface verbatim, details included;
 *  - there is no route, handler or served byte that offers a purchase.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { CARRIER_NAME } from '../../src/core/carrier';
import { parseMessage } from '../../src/core/parse-message';
import { computeApprovalHash, messageFingerprint } from '../../src/cli/gates';
import { attemptRecordPath, outcomeRecordPath, writeAttemptRecord } from '../../src/cli/runRecord';
import { approvalPayloadFromRequest } from '../../src/executor/approval';
import { ExecutorError } from '../../src/executor/errors';
import { analyzeMessage, runAttempt, type ActionDeps, type UiExecutor } from '../../src/ui/actions';
import { formValuesFromFields } from '../../src/ui/form';
import { saveSettings, type DuplicateWindowHours } from '../../src/ui/settings';
import { HAPPY_MESSAGE, withLines, withoutLine } from './fixtures';
import { TEST_AUTH, authFetch, testContext } from './auth-fixtures';

const REQUEST = (() => {
  const parsed = parseMessage(HAPPY_MESSAGE);
  assert.ok(parsed.ok, 'the fictional fixture must parse');
  return parsed.value;
})();

const EXPECTED_HASH = computeApprovalHash(REQUEST);
const TOKEN = '1901 crear';

/** The duplicate window these create-path tests configure explicitly (24 h). */
const WINDOW_24H: DuplicateWindowHours = 24;

/** A stamp a minute old: the window is compared against the real clock. */
function justNow(): string {
  return new Date(Date.now() - 60 * 1000).toISOString();
}

// --------------------------------------------------------------- test doubles

function costUnits() {
  return { height: 'cm', width: 'cm', depth: 'cm', weight: 'g' };
}

function journeyFixture() {
  return {
    cost: {
      zipCode: '1901',
      height: '20',
      width: '25',
      depth: '10',
      weight: '700',
      declaredValue: '',
      units: costUnits(),
    },
    carrier: { selectedName: CARRIER_NAME, checked: true, options: [CARRIER_NAME] },
    recipient: {
      province: { value: 'C', text: 'Ciudad Autónoma de Buenos Aires' },
      city: 'Villa Ejemplo',
      address: 'Calle Falsa',
      number: '742',
      complement: '2b',
      neighborhood: 'Villa Ejemplo',
      name: 'Juan',
      lastName: 'Perez',
    },
    summary: {
      url: 'https://example.invalid/create-single-shipment/review',
      heading: 'Resumen del envío',
      stepBadge: 'Paso 4 de 4',
      cards: [
        { title: 'Datos para envío', present: true, text: 'Destino: Calle Falsa 742' },
        { title: 'Modalidad de envío', present: true, text: 'Andreani a domicilio · $1234' },
        { title: 'Datos del destinatario', present: true, text: 'Juan Perez' },
      ],
      createButtonVisible: true,
      bodyText: 'Resumen del envío',
    },
  };
}

function dryRunFixture(patch: Record<string, unknown> = {}) {
  return {
    mode: 'dry-run',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:01:00.000Z',
    approvedPayloadHash: EXPECTED_HASH,
    formPayloadHash: EXPECTED_HASH,
    formMatchesApproval: true,
    mismatches: [],
    journey: journeyFixture(),
    stoppedAt: 'summary',
    createButtonPresent: true,
    reportPath: 'artifacts/executor-fixture/dry-run.json',
    ...patch,
  };
}

function createdFixture(patch: Record<string, unknown> = {}) {
  const shipment = {
    url: 'https://example.invalid/shipping-details/9999',
    shipmentId: '#EM9999',
    shipmentIdHeading: '#EM9999',
    statusBadges: ['Por enviar', 'Envío manual'],
    badgeTexts: ['Por enviar', 'Envío manual'],
    cards: [
      { title: 'Comprar etiqueta', present: true, text: 'El código de seguimiento se generará al imprimir la etiqueta' },
      { title: 'Datos del envío', present: true, text: 'Andreani a domicilio · Costo $1234' },
    ],
    buyCardText: 'El código de seguimiento se generará al imprimir la etiqueta',
    buttonNames: ['Comprar etiqueta', 'Imprimir'],
    buyButtonVisible: true,
    bodyText: 'Envío creado con éxito',
  };
  return {
    mode: 'create',
    // Relative to now: the duplicate window a later run compares against the
    // created record's own `finishedAt`, so a fixture pinned to a calendar date
    // would fall outside every window.
    startedAt: justNow(),
    finishedAt: new Date().toISOString(),
    approvedPayloadHash: EXPECTED_HASH,
    formPayloadHash: EXPECTED_HASH,
    mismatches: [],
    journey: journeyFixture(),
    detailScreenshot: 'artifacts/executor-fixture/shipment-detail.png',
    reportPath: 'artifacts/executor-fixture/create-run.json',
    outcome: 'created',
    shipment,
    reconciliation: null,
    ...patch,
  };
}

interface FakeExecutor {
  executor: UiExecutor;
  calls: { kind: 'dry-run' | 'create'; approvedPayloadHash: string }[];
}

function fakeExecutor(overrides: Partial<UiExecutor> = {}): FakeExecutor {
  const calls: FakeExecutor['calls'] = [];
  const executor: UiExecutor = {
    runDryRun: async (input) => {
      calls.push({ kind: 'dry-run', approvedPayloadHash: input.approvedPayloadHash });
      return dryRunFixture() as never;
    },
    runCreate: async (input) => {
      calls.push({ kind: 'create', approvedPayloadHash: input.approvedPayloadHash });
      return createdFixture() as never;
    },
    ...overrides,
  };
  return { executor, calls };
}

async function deps(executor: UiExecutor): Promise<ActionDeps> {
  const root = await mkdtemp(path.join(tmpdir(), 'mdl-ui-records-'));
  const settingsPath = path.join(root, 'artifacts', 'settings.json');
  // These tests pin the duplicate refusal, so they configure the window that
  // makes it reachable; an unreconciled record blocks with no window at all, and
  // the disabled default has its own tests.
  await saveSettings({ version: 1, duplicateWindowHours: WINDOW_24H }, settingsPath);
  return { executor, recordDir: path.join(root, 'run-records'), settingsPath };
}

/** The form values the preview would show for the fictional fixture message. */
function fixtureForm(): Record<string, string> {
  const analyzed = analyzeMessage(HAPPY_MESSAGE);
  assert.equal(analyzed.status, 'parsed');
  if (analyzed.status !== 'parsed') throw new Error('unreachable');
  return formValuesFromFields(analyzed.fields);
}

// ------------------------------------------------------------------ 1. analyze

test('a message the parser rejects renders every reason and leaves nothing actionable', () => {
  const broken = withLines(
    withoutLine(HAPPY_MESSAGE, 'Código postal'),
    ['Teléfono: 555 0000'],
  ).replace('Provincia: Ciudad Autónoma de Buenos Aires (CABA)', 'Provincia: Bs As');

  const analyzed = analyzeMessage(broken);
  assert.equal(analyzed.status, 'rejected');
  if (analyzed.status !== 'rejected') return;

  const missing = analyzed.missing.map((item) => item.label);
  assert.deepEqual(missing, ['Código postal'], 'the missing field is named by its message label');
  for (const item of analyzed.missing) {
    assert.ok(item.reason.length > 0, `missing ${item.label} carries a reason`);
    assert.match(item.reason, /Código postal/);
  }

  assert.equal(analyzed.invalid.length, 2);
  // `Teléfono` is now a known label — of the sucursal format — so a domicilio
  // message carrying it is a named rejection, not an unknown label (R12).
  const telefono = analyzed.invalid.find((item) => item.field === 'telefono');
  assert.ok(telefono, 'the sucursal-only label is rejected with its own reason');
  assert.match(telefono.reason, /sucursal format/);

  const invalid = analyzed.invalid.find((item) => item.field === 'province');
  assert.ok(invalid);
  assert.match(invalid.reason, /ambiguous/i, 'the reason is the parser\'s own, verbatim');
  assert.match(invalid.value, /Bs As/);

  assert.deepEqual(analyzed.unknownLabels, []);

  // Nothing to approve, nothing to run: the rejection response has no form.
  assert.equal('fields' in analyzed, false);
  assert.equal('provinces' in analyzed, false);
});

test('a parsed message prefills every panel field and marks the derived ones', () => {
  const analyzed = analyzeMessage(withoutLine(HAPPY_MESSAGE, 'Barrio'));
  assert.equal(analyzed.status, 'parsed');
  if (analyzed.status !== 'parsed') return;

  const keys = analyzed.fields.map((field) => field.key);
  assert.deepEqual(keys, [
    'modalidad',
    'zipCode',
    'province',
    'city',
    'neighborhood',
    'address',
    'number',
    'complement',
    'name',
    'lastName',
    'height',
    'width',
    'depth',
    'weight',
    'declaredValue',
  ]);

  const byKey = new Map(analyzed.fields.map((field) => [field.key, field]));
  assert.equal(byKey.get('zipCode')?.value, '1901');
  assert.equal(byKey.get('province')?.value, 'Ciudad Autónoma de Buenos Aires');
  assert.equal(byKey.get('name')?.value, 'Juan');
  assert.equal(byKey.get('lastName')?.value, 'Perez');
  assert.equal(byKey.get('weight')?.value, '700');
  assert.equal(byKey.get('weight')?.unit, 'g', 'the panel reads grams, so the form says grams');
  assert.equal(byKey.get('height')?.unit, 'cm');

  const neighborhood = byKey.get('neighborhood');
  assert.ok(neighborhood, 'Barrio is part of the form');
  assert.ok(
    neighborhood.derived.some((derivation) => derivation.rule === 'neighborhood-from-city'),
    'a Barrio filled from Ciudad is marked as derived',
  );
  assert.ok(byKey.get('lastName')?.derived.some((rule) => rule.rule === 'full-name-split'));

  // The operator's province choices come from the panel's own option list.
  assert.equal(analyzed.provinces.length, 25);
  assert.ok(analyzed.provinces.some((option) => option.code === 'BX' && option.name === 'Gran Buenos Aires'));
});

test('a non-blocking warning travels to the preview instead of blocking the message', () => {
  const analyzed = analyzeMessage(HAPPY_MESSAGE.replace('Barrio: Villa Ejemplo', 'Barrio: Otro Barrio'));
  assert.equal(analyzed.status, 'parsed');
  if (analyzed.status !== 'parsed') return;
  assert.equal(analyzed.warnings.length, 1);
  assert.match(analyzed.warnings[0]?.message ?? '', /differs from/i);
});

// ------------------------------------------------- 2. creation, no ceremony

/**
 * The whole point of the amended R10: `Crear envío` is one click on the values
 * that are already on screen. Nothing posts an approval hash, nothing types a
 * token, and creation still costs nothing on the operator's account.
 */
test('creating without an approval hash and without a token succeeds', async () => {
  const fake = fakeExecutor();
  const d = await deps(fake.executor);

  const created = await runAttempt({ message: HAPPY_MESSAGE, form: fixtureForm(), mode: 'create' }, d);

  assert.equal(created.status, 'created');
  if (created.status !== 'created') return;
  assert.equal(created.shipmentId, '#EM9999');
  assert.equal(fake.calls.length, 1, 'the panel was driven exactly once');
  assert.equal(fake.calls[0]?.approvedPayloadHash, EXPECTED_HASH, 'the executor compares against our own hash');
});

test('the posted values are the payload: no hash field is read, and an edit is simply what runs', async () => {
  const fake = fakeExecutor();
  const d = await deps(fake.executor);
  const form = fixtureForm();

  // A hash field, valid or forged, changes nothing: it is not part of the input.
  const withForgedHash = await runAttempt(
    { message: HAPPY_MESSAGE, form, mode: 'create', approvedHash: 'f'.repeat(64), token: 'nope' } as never,
    d,
  );
  assert.equal(withForgedHash.status, 'created');
  assert.equal(fake.calls[0]?.approvedPayloadHash, EXPECTED_HASH, 'the hash is recomputed from the posted values');

  const other = fakeExecutor();
  const editedDeps = await deps(other.executor);
  const edited = { ...form, city: 'Villa Ejemplx' };
  const created = await runAttempt({ message: HAPPY_MESSAGE, form: edited, mode: 'create' }, editedDeps);
  assert.equal(created.status, 'created');
  assert.notEqual(other.calls[0]?.approvedPayloadHash, EXPECTED_HASH, 'an edited payload hashes differently');
});

test('an edited value the panel could not hold is an invalid form, not a run', async () => {
  const fake = fakeExecutor();
  const d = await deps(fake.executor);
  const form = fixtureForm();

  const badWeight = await runAttempt({ message: HAPPY_MESSAGE, form: { ...form, weight: '0' }, mode: 'create' }, d);
  assert.equal(badWeight.status, 'invalid-form');
  if (badWeight.status !== 'invalid-form') return;
  assert.equal(badWeight.errors[0]?.field, 'weight');
  assert.match(badWeight.errors[0]?.message ?? '', /positivo|positive/i);

  const badZip = await runAttempt({ message: HAPPY_MESSAGE, form: { ...form, zipCode: '12' }, mode: 'create' }, d);
  assert.equal(badZip.status, 'invalid-form');

  const badProvince = await runAttempt({ message: HAPPY_MESSAGE, form: { ...form, province: 'Bs As' }, mode: 'create' }, d);
  assert.equal(badProvince.status, 'invalid-form');
  if (badProvince.status !== 'invalid-form') return;
  assert.match(badProvince.errors[0]?.message ?? '', /ambiguous/i, "the province reason is the parser's own");

  const emptyName = await runAttempt({ message: HAPPY_MESSAGE, form: { ...form, name: '   ' }, mode: 'create' }, d);
  assert.equal(emptyName.status, 'invalid-form');

  assert.equal(fake.calls.length, 0, 'nothing reached the executor');
});

// ------------------------------------------------ 3. the duplicate refusals

test('a message that already created a shipment is refused, with nothing created twice', async () => {
  const fake = fakeExecutor();
  const d = await deps(fake.executor);
  const runId = '2026-01-01T00-00-00-000Z-cccccccccccc';

  await writeAttemptRecord(d.recordDir, {
    runId,
    recordedAt: justNow(),
    messageFile: '(pasted in the UI)',
    messageHash: messageFingerprint(HAPPY_MESSAGE),
    approvalHash: EXPECTED_HASH,
    payload: approvalPayloadFromRequest(REQUEST, CARRIER_NAME),
    status: 'attempted-unresolved',
    note: 'written before the click',
  });
  await writeFile(
    outcomeRecordPath(d.recordDir, runId),
    `${JSON.stringify({
      runId,
      finishedAt: justNow(),
      status: 'created',
      shipmentId: '#EM9999',
      costShown: { summaryModality: null, detailShipmentData: null },
      buyButtonVisible: true,
      buyCardText: null,
      reconciliation: null,
      reportPath: '',
      recordedBy: 'executor',
    })}\n`,
    { encoding: 'utf8' },
  );

  const refused = await runAttempt({ message: HAPPY_MESSAGE, form: fixtureForm(), mode: 'create' }, d);

  assert.equal(refused.status, 'refused');
  if (refused.status !== 'refused') return;
  assert.equal(refused.stage, 'prior-attempt');
  assert.match(refused.reason, /already created a shipment/i);
  assert.match(refused.details.join('\n'), /#EM9999/, 'the existing shipment is named');
  assert.equal(fake.calls.length, 0, 'the panel is never driven for a message that already has a shipment');
});

// ------------------------------------------------------------ 4. prior attempts

test('an unresolved prior attempt for the same message refuses the creation', async () => {
  const fake = fakeExecutor();
  const d = await deps(fake.executor);
  const form = fixtureForm();

  await writeAttemptRecord(d.recordDir, {
    runId: '2026-01-01T00-00-00-000Z-aaaaaaaaaaaa',
    recordedAt: justNow(),
    messageFile: '(pasted in the UI)',
    messageHash: messageFingerprint(HAPPY_MESSAGE),
    approvalHash: EXPECTED_HASH,
    payload: approvalPayloadFromRequest(REQUEST, CARRIER_NAME),
    confirmation: { expected: TOKEN, typed: TOKEN },
    status: 'attempted-unresolved',
    note: 'written before the click',
  });

  const refused = await runAttempt(
    { message: HAPPY_MESSAGE, form, mode: 'create' },
    d,
  );

  assert.equal(refused.status, 'refused');
  if (refused.status !== 'refused') return;
  assert.equal(refused.stage, 'prior-attempt');
  assert.match(refused.reason, /attempted-unresolved|already created|unknown outcome/i);
  assert.match(refused.details.join('\n'), /\.outcome\.json/, 'the operator is told which record to resolve');
  assert.equal(fake.calls.length, 0, 'the panel is never driven for an unresolved message');
});

// --------------------------------------------------------------- 5. the outcome

test('a created shipment reports the id, the cost and the structural unpaid-label proof', async () => {
  const fake = fakeExecutor();
  const d = await deps(fake.executor);

  const result = await runAttempt(
    { message: HAPPY_MESSAGE, form: fixtureForm(), mode: 'create' },
    d,
  );

  assert.equal(result.status, 'created');
  if (result.status !== 'created') return;

  assert.equal(result.shipmentId, '#EM9999');
  assert.deepEqual(result.statusBadges, ['Por enviar', 'Envío manual']);
  assert.match(result.cost.summary ?? '', /1234/);
  assert.match(result.cost.detail ?? '', /1234/);
  assert.equal(result.labelUnpaid.proven, true);
  assert.equal(result.labelUnpaid.problem, null);
  assert.deepEqual(result.labelUnpaid.details, []);

  // Both halves of the durable record exist, and the outcome says "created".
  assert.ok(existsSync(result.recordPath), `the pre-click record is on disk: ${result.recordPath}`);
  assert.ok(existsSync(result.outcomePath), `the outcome record is on disk: ${result.outcomePath}`);
  const outcome = JSON.parse(readFileSync(result.outcomePath, 'utf8'));
  assert.equal(outcome.status, 'created');
  assert.equal(outcome.shipmentId, '#EM9999');

  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]?.approvedPayloadHash, EXPECTED_HASH);
});

test('an executor failure is surfaced verbatim, details included, and names the open record', async () => {
  const failure = new ExecutorError('the label is not proven unpaid', [
    'shipmentId: the heading read "#EM9999"',
    'statusBadge: the badge text read ["En camino"]',
    'screenshot captured: artifacts/executor-fixture/failure.png',
  ]);
  const fake = fakeExecutor({
    runCreate: async () => {
      throw failure;
    },
  });
  const d = await deps(fake.executor);

  const result = await runAttempt(
    { message: HAPPY_MESSAGE, form: fixtureForm(), mode: 'create' },
    d,
  );

  assert.equal(result.status, 'failed');
  if (result.status !== 'failed') return;
  assert.equal(result.reason, 'ExecutorError: the label is not proven unpaid');
  assert.match(result.details.join('\n'), /badge text read \["En camino"\]/, 'the real reason is not summarized away');
  assert.match(result.details.join('\n'), /failure\.png/);
  assert.ok(result.recordPath !== null);
  assert.ok(existsSync(result.recordPath), 'the attempt record stays on disk, unresolved');
  assert.equal(
    existsSync(outcomeRecordPath(d.recordDir, path.basename(result.recordPath, '.json'))),
    false,
    'no outcome is invented for a failed run',
  );
  assert.match(result.note ?? '', /attempted-unresolved/);
});

test('an unknown creation outcome reports the reconciliation and the record to inspect', async () => {
  const fake = fakeExecutor({
    runCreate: async () =>
      createdFixture({
        outcome: 'unknown',
        shipment: null,
        reconciliation: {
          dashboardUrl: 'https://example.invalid/#/dashboard',
          frameUrl: null,
          searchedFor: { zipCode: '1901', recipientName: 'Juan Perez' },
          matches: ['#EM9999 · Por enviar · 1901'],
          bodyText: '',
          method: 'read-only list scan',
          interpretation: 'one candidate row matches the recipient and postal code',
        },
      }) as never,
  });
  const d = await deps(fake.executor);

  const result = await runAttempt(
    { message: HAPPY_MESSAGE, form: fixtureForm(), mode: 'create' },
    d,
  );

  assert.equal(result.status, 'unknown');
  if (result.status !== 'unknown') return;
  assert.deepEqual(result.matches, ['#EM9999 · Por enviar · 1901']);
  assert.match(result.interpretation, /one candidate row/i);
  assert.ok(existsSync(result.recordPath));
  const outcome = JSON.parse(readFileSync(result.outcomePath, 'utf8'));
  assert.equal(outcome.status, 'unknown');
});

test('the payload hash the executor receives comes from the posted values, never from the client', async () => {
  const fake = fakeExecutor();
  const d = await deps(fake.executor);

  // Whatever the page (or anything else) puts in a hash-shaped field is ignored:
  // the only hash that exists is the one this module computes.
  const forged = { message: HAPPY_MESSAGE, form: fixtureForm(), mode: 'create', approvedHash: 'f'.repeat(64) };
  const result = await runAttempt(forged as never, d);

  assert.equal(result.status, 'created');
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]?.approvedPayloadHash, EXPECTED_HASH);
  assert.notEqual(fake.calls[0]?.approvedPayloadHash, 'f'.repeat(64));
});

// ----------------------------------------------------- 6. no purchase anywhere

const PURCHASE_PATTERNS: readonly RegExp[] = [
  /comprar/i,
  /\bpurchase/i,
  /\bbuy\b/i,
  /\bpay\b/i,
  /\bpayment\b/i,
  /checkout/i,
  /\bpagar\b/i,
  /\bpago\b/i,
];

/** Comments are stripped so documentation may name the excluded action. */
function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

test('no route, handler or served byte offers a purchase', async () => {
  const { executor } = fakeExecutor();
  const d = await deps(executor);
  const { createRoutes, PAGE_HTML, CLIENT_JS } = await import('../../src/ui/server');

  for (const route of createRoutes(d)) {
    const text = `${route.method} ${route.path} ${route.purpose}`;
    for (const pattern of PURCHASE_PATTERNS) {
      assert.doesNotMatch(text, pattern, `route "${text}" must not offer a purchase`);
    }
  }

  for (const [name, source] of [
    ['the page', PAGE_HTML],
    ['the client script', CLIENT_JS],
  ] as const) {
    for (const pattern of PURCHASE_PATTERNS) {
      assert.doesNotMatch(source, pattern, `${name} must not mention a purchase`);
    }
  }

  // Nor does any source file of the UI, comments aside.
  const dir = path.resolve('src/ui');
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith('.ts')) continue;
    const source = codeOnly(readFileSync(path.join(dir, entry), 'utf8'));
    for (const pattern of PURCHASE_PATTERNS) {
      assert.doesNotMatch(source, pattern, `src/ui/${entry} must not offer a purchase`);
    }
  }
});

// -------------------------------------------------------- 7. the loopback bind

test('the server listens on 127.0.0.1 only and answers without CORS headers', async () => {
  const { executor } = fakeExecutor();
  const { startUiServer } = await import('../../src/ui/server');
  const started = await startUiServer({ port: 0, deps: await deps(executor), auth: TEST_AUTH });

  try {
    assert.equal(started.host, '127.0.0.1');
    assert.match(started.url, /^http:\/\/127\.0\.0\.1:\d+$/);

    const page = await authFetch(started.url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    assert.equal(page.headers.get('access-control-allow-origin'), null, 'no CORS: nothing else may call this page');
    const html = await page.text();
    assert.match(html, /<textarea/, 'the page has the paste box');
    assert.match(html, /Analizar/);
    assert.match(html, /Crear envío/);
    assert.doesNotMatch(html, /Probar en seco/, 'the dry-run button is gone: create is the only run path');
    assert.doesNotMatch(html, /Aprobar estos datos/, 'the approval step is gone');
    assert.doesNotMatch(html, /Autorizar la creación/, 'the token step is gone');
  } finally {
    await started.close();
  }
});

test('the routes are the page, its script, the shipment actions and the console reads', async () => {
  const { executor } = fakeExecutor();
  const { createRoutes } = await import('../../src/ui/server');
  const routes = createRoutes(await deps(executor));

  assert.deepEqual(
    routes.map((route) => `${route.method} ${route.path}`).sort(),
    [
      'GET /',
      'GET /api/console',
      'GET /api/queue',
      'GET /api/session-login/screen',
      'GET /api/session-login/state',
      'GET /app.js',
      'GET /login',
      'POST /api/analyze',
      'POST /api/login',
      'POST /api/logout',
      'POST /api/run',
      'POST /api/runs/resolve',
      'POST /api/session-check',
      'POST /api/session-login/cancel',
      'POST /api/session-login/input',
      'POST /api/session-login/start',
      'POST /api/settings',
    ],
  );

  // The exception list is data, and it is exactly three routes: the login card,
  // its script and the login POST. Everything else requires a session cookie.
  assert.deepEqual(
    routes
      .filter((route) => route.public)
      .map((route) => `${route.method} ${route.path}`)
      .sort(),
    ['GET /app.js', 'GET /login', 'POST /api/login'],
  );

  // No route is a prefix, so a request cannot name a file below one, and none of
  // them names an artifact path.
  for (const route of routes) {
    assert.equal('prefix' in route, false, `${route.method} ${route.path} must not be a prefix route`);
    assert.doesNotMatch(route.path, /artifact/i);
  }

  // Exactly one route runs an outbound probe: the explicit session check. The
  // renewal's own routes only drive and screenshot the browser the login dialog
  // already holds, so they reach no network of their own.
  assert.deepEqual(
    routes.filter((route) => route.path === '/api/session-check').map((route) => route.method),
    ['POST'],
  );
});

test('no route returns artifact bytes and no rendered link points at /artifacts/', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'mdl-ui-artifacts-'));
  const artifactsDir = path.join(root, 'artifacts');
  const runDir = path.join(artifactsDir, 'executor-fixture');
  await mkdir(runDir, { recursive: true });
  const marker = 'PANEL-SESSION-DATA-MUST-NOT-LEAVE-THE-VOLUME';
  await writeFile(path.join(runDir, 'trace.zip'), marker, { encoding: 'utf8' });
  await writeFile(path.join(runDir, 'failure.png'), marker, { encoding: 'utf8' });

  const { executor } = fakeExecutor();
  const { startUiServer, handleRequest, PAGE_HTML, CLIENT_JS } =
    await import('../../src/ui/server');
  const runDeps: ActionDeps = { ...(await deps(executor)), console: { artifactsDir } };
  const started = await startUiServer({ port: 0, deps: runDeps, auth: TEST_AUTH });

  try {
    const candidates = [
      '/artifacts/',
      '/artifacts/executor-fixture/',
      '/artifacts/executor-fixture/trace.zip',
      '/artifacts/executor-fixture/failure.png',
      '/artifacts/trace.zip',
      '/artifacts/../secret.txt',
      '/artifacts/%2e%2e%2fsecret.txt',
      '/artifacts/..%2fsecret.txt',
      '/artifacts/C:/Windows/win.ini',
      '/artifacts//etc/passwd',
    ];

    for (const candidate of candidates) {
      for (const method of ['GET', 'POST'] as const) {
        const response = await authFetch(`${started.url}${candidate}`, method === 'GET' ? {} : { method });
        assert.equal(response.status, 404, `${method} ${candidate} answered ${response.status}`);
        const body = await response.text();
        assert.doesNotMatch(body, new RegExp(marker), `${method} ${candidate} must not return the file`);
        assert.match(body, /not-found/);
      }
    }

    // The console snapshot lists names and sizes only: no URL anywhere.
    const snapshot = await (await authFetch(`${started.url}/api/console`)).text();
    assert.doesNotMatch(snapshot, /\/artifacts\//);
    assert.doesNotMatch(snapshot, new RegExp(marker));

    // Nor does the rendered surface build a link to one.
    assert.doesNotMatch(PAGE_HTML, /\/artifacts\//);
    assert.doesNotMatch(CLIENT_JS, /\/artifacts\//);
    assert.doesNotMatch(PAGE_HTML, /href\s*=/);
    assert.doesNotMatch(CLIENT_JS, /\.href\s*=/);
    // The retrieval instructions were removed from the rail on request.
    assert.doesNotMatch(PAGE_HTML, /SSH/);
    assert.doesNotMatch(CLIENT_JS, /SSH/);

    // And the raw dispatcher refuses the same shapes.
    for (const candidate of candidates) {
      const answer = await handleRequest('GET', candidate, '', runDeps, testContext());
      assert.equal(answer.status, 404, `handleRequest ${candidate} answered ${answer.status}`);
      assert.doesNotMatch(answer.body, new RegExp(marker));
    }
  } finally {
    await started.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('candidate purchase paths are 404 and grant nothing', async () => {
  const { executor } = fakeExecutor();
  const { startUiServer } = await import('../../src/ui/server');
  const started = await startUiServer({ port: 0, deps: await deps(executor), auth: TEST_AUTH });

  try {
    for (const candidate of ['/comprar', '/comprar-etiqueta', '/api/comprar', '/api/purchase', '/api/pay', '/buy']) {
      const response = await authFetch(`${started.url}${candidate}`, { method: 'POST', body: '{}' });
      assert.equal(response.status, 404, `${candidate} must not exist`);
      const body = await response.text();
      assert.doesNotMatch(body, /ok|created/i);
    }
  } finally {
    await started.close();
  }
});

test('the HTTP layer stacks without ceremony and the queue still refuses a duplicate', async () => {
  const fake = fakeExecutor();
  const { startUiServer } = await import('../../src/ui/server');
  const d = await deps(fake.executor);
  const started = await startUiServer({ port: 0, deps: d, auth: TEST_AUTH });

  /** The queue snapshot, read through the route like the page does. */
  const queueGet = async (): Promise<Record<string, unknown>> => {
    const response = await authFetch(`${started.url}/api/queue`);
    assert.equal(response.status, 200);
    return (await response.json()) as Record<string, unknown>;
  };

  try {
    const rejected = await post(`${started.url}/api/analyze`, { message: withoutLine(HAPPY_MESSAGE, 'Calle') });
    assert.equal(rejected.status, 'rejected');

    const analyzed = await post(`${started.url}/api/analyze`, { message: HAPPY_MESSAGE });
    assert.equal(analyzed.status, 'parsed');
    const form = formValuesFromFields(analyzed.fields);

    // The whole creation request: the message, the values on screen and the mode.
    // It answers at once — the approved payload went into the queue, the panel
    // was never touched by the POST itself.
    const enqueued = await post(`${started.url}/api/run`, { message: HAPPY_MESSAGE, form, mode: 'create' });
    assert.equal(enqueued.status, 'enqueued');
    assert.match(String(enqueued.queueId), /^\d{6}-[0-9a-f]{12}$/);

    const drained = await waitDrained(queueGet);
    const first = drained.entries[0];
    assert.equal(first.state, 'creada');
    assert.equal(first.shipmentId, '#EM9999');
    assert.equal(fake.calls.length, 1, 'the executor ran exactly once, from the worker');

    // The same message again: nothing was refused at the POST — the gate runs
    // when the entry reaches the head of the queue — and the queue refuses it
    // there, with the panel naming the reason.
    const duplicate = await post(`${started.url}/api/run`, { message: HAPPY_MESSAGE, form, mode: 'create' });
    assert.equal(duplicate.status, 'enqueued');
    assert.equal(fake.calls.length, 1, 'the second request reached neither the POST nor the panel: the gate is later');

    const reDrained = await waitDrained(queueGet);
    const refused = reDrained.entries[0];
    assert.equal(refused.state, 'rechazada', 'the duplicate never drove the panel: the queue refused it at execution');
    assert.match(String(refused.reason), /already created a shipment/i);
    assert.equal(fake.calls.length, 1, 'one shipment, never two');

    const badUser = await authFetch(`${started.url}/api/run`, { method: 'POST', body: 'not json' });
    assert.equal(badUser.status, 400);
  } finally {
    await started.close();
  }
});

/** Polls `/api/queue` until nothing is waiting or running. */
async function waitDrained(queueGet: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  let snapshot: Record<string, unknown> = {};
  const startedAt = Date.now();
  for (;;) {
    snapshot = await queueGet();
    const entries = (snapshot['entries'] ?? []) as Array<Record<string, unknown>>;
    if (snapshot['pending'] === 0 && entries.length > 0) return snapshot;
    if (Date.now() - startedAt > 30_000) throw new Error('the queue never drained');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function post(url: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await authFetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200, `${url} answered ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

test('the outcome record path helper matches the two-file record shape', () => {
  assert.equal(outcomeRecordPath('dir', 'run-1'), 'dir/run-1.outcome.json');
  assert.equal(attemptRecordPath('dir', 'run-1'), 'dir/run-1.json');
});
