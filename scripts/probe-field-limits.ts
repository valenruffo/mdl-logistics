/**
 * Read-only probe of the Envío Nube panel's input limits (dev tool).
 *
 * Run: node --import tsx scripts/probe-field-limits.ts [bucket]
 *
 * Env: MDL_SESSION_BUCKET (or the first argument) names the session bucket
 * (`mdl-session-<account>-us-east-2`; derived from `aws sts get-caller-identity`
 * when neither is given). MDL_STORE_ORIGIN is the store admin origin; when unset
 * it is read from the `mdl-shipment-worker` Lambda configuration.
 *
 * What it does: reads `storage-state.json` from S3 into memory only (never to
 * disk, never printed), starts an AgentCore Browser session, walks the real
 * screens for both modalities with a fictional request exactly like the dry
 * run, and on every screen reports every visible input/textarea: the
 * `maxLength` attribute plus an empirical check (type 400 characters, read back
 * the accepted length and any new validation text, then clear the field).
 *
 * What it never does: click `Continuar` with invalid values, click
 * `Crear envío` / `Comprar`, or call createShipment/createAgencyShipment. The
 * domicilio walk stops on the summary, the sucursal walk before the branch
 * selection. The AgentCore session is always stopped in `finally`.
 */
import { execFileSync } from 'node:child_process';
import { chromium, type Browser as PlaywrightBrowser, type Frame, type Page } from 'playwright';

import { EnvioNube, ROUTES, HEADINGS } from '../src/executor/envioNube';
import { resolveProvince } from '../src/core/provinces';
import type { ShipmentRequest, SucursalShipmentRequest } from '../src/core/types';

const REGION = 'us-east-2';
const BROWSER_ID = 'mdl_worker-M6VPsSrYYS';
const PROBE_LENGTH = 400;

interface Row {
  modality: string;
  screen: string;
  field: string;
  type: string;
  maxLengthAttr: number | null;
  accepted: number | null;
  error: string;
}

interface Descriptor {
  name: string;
  id: string;
  label: string;
  type: string;
  inputMode: string;
  maxLength: number | null;
  readOnly: boolean;
  disabled: boolean;
  container: string;
}

const rows: Row[] = [];

function aws(args: string[]): string {
  return execFileSync('aws', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function sessionBucket(): string {
  const given = process.argv[2] ?? process.env['MDL_SESSION_BUCKET'];
  if (given !== undefined && given.trim() !== '') return given.trim();
  const account = aws(['sts', 'get-caller-identity', '--query', 'Account', '--output', 'text']).trim();
  return `mdl-session-${account}-${REGION}`;
}

function storeOrigin(): string {
  const given = process.env['MDL_STORE_ORIGIN'];
  if (given !== undefined && given.trim() !== '') return given.trim().replace(/\/+$/, '');
  const out = aws([
    'lambda', 'get-function-configuration', '--function-name', 'mdl-shipment-worker',
    '--region', REGION, '--query', 'Environment.Variables.MDL_STORE_ORIGIN', '--output', 'text',
  ]).trim();
  if (out === '' || out === 'None') throw new Error('MDL_STORE_ORIGIN is not set and could not be derived');
  return out.replace(/\/+$/, '');
}

/** The storage state goes from S3 stdout straight into memory. Never persisted or logged. */
function loadStorageState(bucket: string): { cookies: unknown[]; origins: unknown[] } {
  const body = aws(['s3', 'cp', `s3://${bucket}/storage-state.json`, '-', '--region', REGION]);
  return JSON.parse(body) as { cookies: unknown[]; origins: unknown[] };
}

const NUMERIC_NAME = /zip|phone|height|width|depth|weight|declared|amount|value|price/i;

function probeValue(d: Descriptor): string {
  const numeric = d.type === 'number' || d.type === 'tel' || /numeric|decimal|tel/.test(d.inputMode) || NUMERIC_NAME.test(d.name);
  return (numeric ? '1' : 'a').repeat(PROBE_LENGTH);
}

async function describeInputs(frame: Frame): Promise<Descriptor[]> {
  return frame.evaluate(() => {
    // No named inner functions: tsx would inject a `__name` helper the page lacks.
    const skip = new Set(['hidden', 'checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image']);
    const out: Descriptor[] = [];
    for (const el of Array.from(document.querySelectorAll('input, textarea'))) {
      const input = el as HTMLInputElement;
      const rect = input.getBoundingClientRect();
      const style = getComputedStyle(input);
      const shown = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      if (!shown || skip.has(input.type)) continue;
      const labelEl = input.labels?.[0] ?? null;
      const aria = input.getAttribute('aria-label') ?? input.placeholder ?? '';
      out.push({
        name: input.name,
        id: input.id,
        label: (labelEl?.textContent ?? aria).replace(/\s+/g, ' ').trim(),
        type: input.type,
        inputMode: input.inputMode ?? '',
        maxLength: input.maxLength >= 0 ? input.maxLength : null,
        readOnly: input.readOnly,
        disabled: input.disabled,
        container: '',
      });
    }
    return out;
  }) as Promise<Descriptor[]>;
}

async function containerText(frame: Frame, index: number): Promise<string> {
  return frame
    .locator('input:visible, textarea:visible')
    .nth(index)
    .evaluate((el) => {
      let node: HTMLElement | null = el.parentElement;
      for (let i = 0; i < 2 && node !== null && node.parentElement !== null; i++) node = node.parentElement;
      return (node?.innerText ?? '').replace(/\s+/g, ' ').trim();
    })
    .catch(() => '');
}

function newText(before: string, after: string): string {
  if (after === before) return '';
  const known = new Set(before.split(/(?<=[.!?])\s+|\s{2,}/));
  const fresh = after.split(/(?<=[.!?])\s+|\s{2,}/).filter((part) => !known.has(part) && part.trim() !== '');
  const text = (fresh.length > 0 ? fresh.join(' | ') : after).slice(0, 160);
  return text.replace(/a{20,}|1{20,}/g, '…');
}

/** Types the probe value into every visible text input of the screen, reads back, clears. */
async function scan(panel: EnvioNube, modality: string, screen: string): Promise<void> {
  const frame = await panel.requireFrame();
  const inputs = await describeInputs(frame);
  const locator = frame.locator('input:visible, textarea:visible');
  const visibleTypes = inputs.length;
  for (let i = 0; i < visibleTypes; i++) {
    const d = inputs[i];
    if (d === undefined) continue;
    const field = d.name || d.id || d.label || `(input #${i})`;
    const row: Row = {
      modality, screen, field, type: d.type, maxLengthAttr: d.maxLength, accepted: null, error: '',
    };
    if (d.readOnly || d.disabled) {
      row.error = d.readOnly ? '(readonly)' : '(disabled)';
      rows.push(row);
      continue;
    }
    const target = locator.nth(i);
    try {
      const before = await containerText(frame, i);
      await target.fill(probeValue(d), { timeout: 5_000 });
      await frame.page().waitForTimeout(300);
      row.accepted = (await target.inputValue({ timeout: 2_000 })).length;
      row.error = newText(before, await containerText(frame, i));
    } catch (error) {
      row.error = `(probe failed: ${error instanceof Error ? error.message.split('\n')[0] : 'error'})`;
    } finally {
      await target.fill('', { timeout: 5_000 }).catch(() => undefined);
    }
    rows.push(row);
  }
  console.log(`scanned ${modality} / ${screen}: ${inputs.length} inputs`);
}

async function tryScan(panel: EnvioNube, modality: string, screen: string): Promise<void> {
  try {
    await scan(panel, modality, screen);
  } catch (error) {
    console.log(`could not scan ${modality} / ${screen}: ${error instanceof Error ? error.message.split('\n')[0] : 'error'}`);
  }
}

const PROVINCE = resolveProvince('Ciudad Autónoma de Buenos Aires');
if (!PROVINCE.ok) throw new Error('province table changed: CABA no longer resolves');

/** Fictional data. The postal code is a real CABA one because the panel quotes per destination. */
const DOMICILIO: ShipmentRequest = {
  modality: 'domicilio',
  zipCode: '1419',
  address: {
    province: { code: PROVINCE.value.code, name: PROVINCE.value.name },
    city: 'Villa Ejemplo',
    address: 'Calle Falsa',
    number: '742',
    complement: '2b',
    neighborhood: 'Villa Ejemplo',
  },
  customer: { name: 'prueba', lastName: 'automatica' },
  box: { heightCm: 10, widthCm: 10, depthCm: 10, weightG: 500 },
  derived: [],
};

const SUCURSAL: SucursalShipmentRequest = {
  modality: 'sucursal',
  zipCode: '1419',
  sucursal: 'sucursal de prueba',
  customer: { name: 'prueba', lastName: 'automatica', email: null, phone: null },
  box: { heightCm: 10, widthCm: 10, depthCm: 10, weightG: 500, declaredValueArs: 10000 },
  derived: [],
};

async function open(page: Page, origin: string, hash: string): Promise<void> {
  await page.goto(`${origin}/admin/apps/envionube/ar#${hash}`, { timeout: 45_000, waitUntil: 'domcontentloaded' });
  if (/\/(auth|login|signin|sign-in|recovery-code)(\/|$)/.test(new URL(page.url()).pathname)) {
    throw new Error('the store session redirected to login (expired)');
  }
}

async function domicilioWalk(page: Page, origin: string): Promise<void> {
  await open(page, origin, '/create-single-shipment');
  const panel = new EnvioNube(page);
  await panel.requireFrame();
  const costFrame = await panel.waitForRoute(ROUTES.cost);
  await costFrame.getByText(HEADINGS.cost).first().waitFor({ state: 'visible', timeout: 30_000 });
  await costFrame.locator('input[name="zipCode"]').first().waitFor({ state: 'visible', timeout: 30_000 });
  await tryScan(panel, 'domicilio', '1 costo');
  await panel.fillCost({ zipCode: DOMICILIO.zipCode, box: DOMICILIO.box });
  await panel.continueFromCost();
  await panel.selectCarrier();
  await tryScan(panel, 'domicilio', '2 medio de envío');
  await panel.continueFromQuotation();
  const frame = await panel.waitForRoute(ROUTES.customer);
  await frame.getByText(HEADINGS.customer).first().waitFor({ state: 'visible', timeout: 30_000 });
  await tryScan(panel, 'domicilio', '3 destinatario');
  await panel.fillRecipient({ address: DOMICILIO.address, customer: DOMICILIO.customer });
  await panel.openSummary();
  await panel.assertSummaryVisible();
  await tryScan(panel, 'domicilio', '4 resumen (stop)');
}

async function sucursalWalk(page: Page, origin: string): Promise<void> {
  await open(page, origin, '/dashboard');
  const panel = new EnvioNube(page);
  await panel.openAgencyEntry();
  await tryScan(panel, 'sucursal', 'P destinatario+paquete');
  await panel.fillAgencyRecipient({ customer: SUCURSAL.customer });
  await panel.fillAgencyPackage(SUCURSAL.box);
  await panel.continueFromAgencyRecipient();
  await tryScan(panel, 'sucursal', 'Q destino');
  await panel.fillAgencyDestination(SUCURSAL.zipCode);
  await panel.selectCarrierSucursal();
  await tryScan(panel, 'sucursal', 'Q sucursal (stop before branch selection)');
}

async function main(): Promise<number> {
  const bucket = sessionBucket();
  const origin = storeOrigin();
  process.env['MDL_STORE_ORIGIN'] = origin; // the executor's agency entry reads it
  const storageState = loadStorageState(bucket);
  console.log(`session loaded into memory (${storageState.cookies.length} cookies; values not shown)`);

  const { Browser } = await import('bedrock-agentcore/browser');
  const client = new Browser({ region: REGION, identifier: BROWSER_ID });
  let browser: PlaywrightBrowser | null = null;
  const problems: string[] = [];
  try {
    await client.startSession();
    const { url, headers } = await client.generateWebSocketUrl();
    browser = await chromium.connectOverCDP(url, { headers, timeout: 30_000 });
    for (const [label, walk] of [['domicilio', domicilioWalk], ['sucursal', sucursalWalk]] as const) {
      const context = await browser.newContext({ storageState: storageState as never });
      try {
        const page = await context.newPage();
        await walk(page, origin);
      } catch (error) {
        problems.push(`${label}: ${error instanceof Error ? error.message.split('\n')[0] : 'error'}`);
      } finally {
        await context.close().catch(() => undefined);
      }
    }
  } finally {
    if (browser !== null) await browser.close().catch(() => undefined);
    await client.stopSession().catch(() => undefined);
  }

  console.log('\nmodality | screen | field | type | maxLength attr | accepted of 400 | error text');
  for (const r of rows) {
    console.log(
      [r.modality, r.screen, r.field, r.type, r.maxLengthAttr ?? 'null', r.accepted ?? 'n/a', r.error || '-'].join(' | '),
    );
  }
  for (const problem of problems) console.log(`UNREACHED: ${problem}`);
  return problems.length > 0 ? 1 : 0;
}

main().then(
  (code) => { process.exitCode = code; },
  (error: unknown) => {
    console.error(`probe failed: ${error instanceof Error ? error.message.split('\n')[0] : 'error'}`);
    process.exitCode = 1;
  },
);
