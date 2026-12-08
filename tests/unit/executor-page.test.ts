/**
 * W1: `RunOptions` accepts an injected page. The executor must use it without
 * opening or closing a session, and `trace: false` must not touch tracing.
 *
 * The fake page only implements the surface `withPanel` reaches before the job:
 * tracing controls, the context's page list, and one Envío Nube frame so
 * `requireFrame` succeeds. If `openSession` is ever reached, the deliberately
 * missing `MDL_STORAGE_STATE` file makes it throw immediately and the test fails
 * instead of launching a browser.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Page } from 'playwright';

import { planPanelSession, withPanel } from '../../src/executor/run';
import { ENVIO_NUBE_FRAME_HOST } from '../../src/executor/panel';

interface FakePage {
  page: Page;
  tracingStarts: () => number;
  tracingStops: () => number;
}

function fakePage(): FakePage {
  let starts = 0;
  let stops = 0;
  const frame = {
    url: () => `https://${ENVIO_NUBE_FRAME_HOST}/create-single-shipment`,
  };
  const page = {
    url: () => 'https://store.example/admin/apps/envionube/ar#/create-single-shipment',
    frames: () => [frame],
    context() {
      return {
        pages: () => [page],
        tracing: {
          start: async () => {
            starts += 1;
          },
          stop: async () => {
            stops += 1;
          },
        },
      };
    },
    screenshot: async () => Buffer.from(''),
  } as unknown as Page;

  return { page, tracingStarts: () => starts, tracingStops: () => stops };
}

test('the pure session plan keeps injected pages out of session ownership', () => {
  const fake = fakePage();
  const injected = planPanelSession({ page: fake.page, trace: false });
  assert.equal(injected.page, fake.page);
  assert.equal(injected.ownsSession, false);
  assert.equal(injected.trace, false);

  const defaults = planPanelSession({});
  assert.equal(defaults.page, null);
  assert.equal(defaults.ownsSession, true);
  assert.equal(defaults.trace, true);
});

test('withPanel drives the injected page, never opens a session, and skips tracing when trace is false', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'mdl-executor-page-'));
  const previousStorageState = process.env.MDL_STORAGE_STATE;
  // A missing storage-state file fails before Playwright launches. Reaching
  // openSession therefore turns this test red immediately and loudly.
  process.env.MDL_STORAGE_STATE = path.join(root, 'must-not-be-read.json');
  const fake = fakePage();

  try {
    const observed = await withPanel(
      { page: fake.page, trace: false, artifactsDir: path.join(root, 'artifacts') },
      async ({ page, artifactsDir, tracePath }) => {
        assert.equal(page, fake.page, 'the job must receive the injected page');
        assert.equal(artifactsDir, path.join(root, 'artifacts'));
        assert.ok(tracePath.endsWith('/trace.zip'), `trace path is under the artifact dir: ${tracePath}`);
        return 'job ran';
      },
    );

    assert.equal(observed, 'job ran');
    assert.equal(fake.tracingStarts(), 0, 'trace:false must not start tracing');
    assert.equal(fake.tracingStops(), 0, 'trace:false must skip the trace stop');
  } finally {
    if (previousStorageState === undefined) delete process.env.MDL_STORAGE_STATE;
    else process.env.MDL_STORAGE_STATE = previousStorageState;
    await rm(root, { recursive: true, force: true });
  }
});