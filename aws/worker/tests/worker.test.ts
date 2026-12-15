/**
 * W2: the worker drives the real executor on an injected page.
 *
 * Everything is offline: a fake page, a mocked executor and injected store
 * writers. No AgentCore, S3, DynamoDB or browser is touched.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { computeAnyApprovalHash, GateRefused } from '../../../src/cli/gates';
import type { QueueEntryPatch, QueueStore } from '../../../src/cli/queueStore';
import type { QueueEntry } from '../../../src/core/queue';
import { parseMessage } from '../../../src/core/parse-message';
import { PreClickAbortError, UnknownOutcomeError } from '../../../src/executor/errors';
import { formFieldsFromRequest, formValuesFromFields } from '../../../src/ui/form';

const worker = require('../src/index') as {
  prepareShipment: (message: any) => { request: any; approvalHash: string };
  modeFromEnv: () => 'create' | 'dry-run';
  executeJourney: (message: any, page: any, options: any) => Promise<any>;
  processMessage: (message: any, page: any, options?: any) => Promise<any>;
  handler: (event: any, options?: any) => Promise<void>;
  isDuplicateReservation: (error: unknown) => boolean;
  isDuplicateWindowRefusal: (error: unknown) => boolean;
  readDuplicateWindowHours: (raw?: string) => 0 | 24 | 48;
};

// The ingest module is loaded with in-memory AWS doubles so its duplicate
// decision can be exercised here without a network call or a second package.
let ingestQueryItems: any[] = [];
const ingestSent: any[] = [];

function loadIngest(): { handler: (event: any) => Promise<any> } {
  const Module = require('node:module');

  class SQSClient {
    async send(command: any) {
      ingestSent.push(command);
      return {};
    }
  }
  class SendMessageCommand {
    input: any;
    constructor(input: any) {
      this.input = input;
    }
  }
  class DynamoDBClient {}
  class QueryCommand {
    input: any;
    constructor(input: any) {
      this.input = input;
    }
  }

  const ddb = { send: async () => ({ Items: ingestQueryItems }) };
  const fakes: Record<string, unknown> = {
    '@aws-sdk/client-sqs': { SQSClient, SendMessageCommand },
    '@aws-sdk/client-dynamodb': { DynamoDBClient },
    '@aws-sdk/lib-dynamodb': {
      DynamoDBDocumentClient: { from: () => ddb },
      QueryCommand,
    },
  };

  const originalLoad = Module._load;
  Module._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request in fakes) return fakes[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require('../../ingest/src/index.ts');
  } finally {
    Module._load = originalLoad;
  }
}

const ingest = loadIngest();

// The message stays in this file (S8). Fictional data only.
const MESSAGE = [
  'MDL - Datos de envío',
  '',
  'Modalidad: domicilio',
  '',
  'Destino',
  'Provincia: Ciudad Autónoma de Buenos Aires (CABA)',
  'Código postal: 1901',
  'Ciudad: Villa Ejemplo',
  'Calle: Calle Falsa',
  'Número: 742',
  'Barrio: Villa Ejemplo',
  '',
  'Datos del destinatario',
  'Nombre completo: juan perez',
].join('\n');

function buildMessage(overrides: Record<string, unknown> = {}): any {
  const parsed = parseMessage(MESSAGE);
  assert.ok(parsed.ok, 'the fictional message must parse');
  const form = formValuesFromFields(formFieldsFromRequest(parsed.value));
  return {
    runId: 'run-w2-test',
    messageHash: 'message-hash',
    message: MESSAGE,
    form,
    modality: 'domicilio',
    approvalHash: computeAnyApprovalHash(parsed.value),
    ...overrides,
  };
}

function fakePage(initialUrl = 'https://store.example/admin/apps/envionube/ar#/dashboard'): {
  page: any;
  gotos: string[];
} {
  let current = initialUrl;
  const gotos: string[] = [];
  const page = {
    goto: async (target: string) => {
      gotos.push(target);
      current = target;
      return null;
    },
    url: () => current,
  };
  return { page, gotos };
}

function fakeLogger(): { log: (...args: unknown[]) => void; error: (...args: unknown[]) => void; lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    log: (...args: unknown[]) => lines.push(args.join(' ')),
    error: (...args: unknown[]) => lines.push(args.join(' ')),
  };
}

const CREATED_RESULT = {
  mode: 'create',
  modality: 'domicilio',
  startedAt: '2026-01-01T00:00:00.000Z',
  finishedAt: '2026-01-01T00:00:01.234Z',
  approvedPayloadHash: 'approved',
  formPayloadHash: 'approved',
  mismatches: [],
  journey: { summary: { cards: [] } },
  detailScreenshot: null,
  reportPath: '/tmp/mdl-executor-run-w2-test/create-run.json',
  durationMs: 1234,
  outcome: 'created',
  shipment: {
    shipmentId: '#EM123',
    buyButtonVisible: true,
    buyCardText: 'Comprar etiqueta',
    cards: [],
  },
  reconciliation: null,
};

const DRY_RUN_RESULT = {
  mode: 'dry-run',
  modality: 'domicilio',
  startedAt: '2026-01-01T00:00:00.000Z',
  finishedAt: '2026-01-01T00:00:01.000Z',
  approvedPayloadHash: 'approved',
  formPayloadHash: 'approved',
  formMatchesApproval: true,
  mismatches: [],
  journey: {},
  stoppedAt: 'summary',
  createButtonPresent: true,
  reportPath: '/tmp/mdl-executor-run-w2-test/dry-run.json',
};

const UNKNOWN_RESULT = {
  ...CREATED_RESULT,
  outcome: 'unknown',
  shipment: null,
  reconciliation: { matches: [], interpretation: 'one read, not a verdict' },
};

function fakeExecutor(overrides: {
  create?: (options: any) => Promise<any>;
  dryRun?: (options: any) => Promise<any>;
} = {}): { executor: any; calls: { create: any[]; dryRun: any[] } } {
  const calls = { create: [] as any[], dryRun: [] as any[] };
  return {
    calls,
    executor: {
      runCreate: async (options: any) => {
        calls.create.push(options);
        if (overrides.create) return overrides.create(options);
        return CREATED_RESULT;
      },
      runDryRun: async (options: any) => {
        calls.dryRun.push(options);
        if (overrides.dryRun) return overrides.dryRun(options);
        return DRY_RUN_RESULT;
      },
    },
  };
}

function store() {
  const attempts: any[] = [];
  const outcomes: any[] = [];
  const outcomeWrites: { outcome: any; options: any }[] = [];
  return {
    attempts,
    outcomes,
    outcomeWrites,
    writeAttempt: async (_message: any, prepared: any) => {
      attempts.push(prepared);
    },
    writeOutcome: async (_message: any, outcome: any, options: any) => {
      outcomes.push(outcome);
      outcomeWrites.push({ outcome, options });
    },
  };
}

interface QueueHarness {
  store: QueueStore;
  entries: QueueEntry[];
  updates: { runId: string; patch: QueueEntryPatch }[];
  failUpdates: boolean;
}

function queueHarness(): QueueHarness {
  const harness: QueueHarness = {
    entries: [],
    updates: [],
    failUpdates: false,
    store: {
      put: async () => {},
      update: async () => {},
      list: async () => [],
    },
  };
  harness.store = {
    put: async (entry: QueueEntry) => {
      harness.entries.push({ ...entry });
    },
    update: async (runId: string, patch: QueueEntryPatch) => {
      if (harness.failUpdates) throw new Error('queue unavailable for Ana Pérez');
      harness.updates.push({ runId, patch: { ...patch } });
    },
    list: async () => harness.entries.map((entry) => ({ ...entry })),
  };
  return harness;
}

function runOptions(
  executor: any,
  writes: ReturnType<typeof store>,
  extra: Record<string, unknown> = {},
): any {
  return {
    executor,
    logger: fakeLogger(),
    writeAttempt: writes.writeAttempt,
    writeOutcome: writes.writeOutcome,
    loadRecords: async () => [],
    ...extra,
  };
}

function priorRun(overrides: Record<string, unknown> = {}): any {
  return {
    runId: 'prior-run',
    recordedAt: new Date().toISOString(),
    messageHash: 'message-hash',
    approvalHash: 'prior-approval',
    confirmationToken: '',
    outcome: null,
    ...overrides,
  };
}

function withEnv(name: string, value: string | undefined): () => void {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  return () => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  };
}

test('default mode calls runCreate with the injected page, trace off and /tmp artifacts', async () => {
  const restoreMode = withEnv('MDL_WORKER_MODE', undefined);
  const restoreOrigin = withEnv('MDL_STORE_ORIGIN', 'https://store.example');
  try {
    const message = buildMessage();
    const fake = fakePage();
    const { executor, calls } = fakeExecutor();
    const writes = store();

    const result = await worker.processMessage(message, fake.page, runOptions(executor, writes));

    assert.equal(result.kind, 'created');
    assert.equal(calls.create.length, 1);
    assert.equal(calls.dryRun.length, 0);
    assert.equal(calls.create[0].page, fake.page);
    assert.equal(calls.create[0].trace, false);
    assert.ok(calls.create[0].artifactsDir.startsWith('/tmp/'));
    assert.equal(writes.attempts.length, 1, 'the pre-click attempt is written');
    assert.equal(writes.outcomes.length, 1);
    assert.equal(writes.outcomes[0].status, 'created');
    assert.equal(writes.outcomes[0].shipmentId, '#EM123');
    assert.equal(writes.outcomes[0].finishedAt, CREATED_RESULT.finishedAt);
    assert.equal(writes.outcomes[0].durationMs, 1234);
    assert.equal(writes.outcomes[0].reportPath, CREATED_RESULT.reportPath);
    assert.equal(writes.outcomes[0].recordedBy, 'executor');
  } finally {
    restoreMode();
    restoreOrigin();
  }
});

test('queue status follows running then created without affecting the journey', async () => {
  const restoreMode = withEnv('MDL_WORKER_MODE', 'create');
  const restoreOrigin = withEnv('MDL_STORE_ORIGIN', 'https://store.example');
  try {
    const fake = fakePage();
    const { executor } = fakeExecutor();
    const writes = store();
    const queue = queueHarness();

    const result = await worker.processMessage(
      buildMessage(),
      fake.page,
      runOptions(executor, writes, { queueStore: queue.store }),
    );

    assert.equal(result.kind, 'created');
    assert.deepEqual(queue.updates, [
      { runId: 'run-w2-test', patch: { status: 'running' } },
      {
        runId: 'run-w2-test',
        patch: { status: 'created', shipmentId: '#EM123' },
      },
    ]);
  } finally {
    restoreMode();
    restoreOrigin();
  }
});

test('a failing queue update never changes the shipment result', async () => {
  const restoreMode = withEnv('MDL_WORKER_MODE', 'create');
  const restoreOrigin = withEnv('MDL_STORE_ORIGIN', 'https://store.example');
  try {
    const fake = fakePage();
    const { executor } = fakeExecutor();
    const writes = store();
    const queue = queueHarness();
    queue.failUpdates = true;

    const result = await worker.processMessage(
      buildMessage(),
      fake.page,
      runOptions(executor, writes, { queueStore: queue.store }),
    );

    assert.equal(result.kind, 'created');
    assert.equal(writes.outcomes.length, 1);
    assert.equal(writes.outcomes[0].status, 'created');
    assert.equal(writes.outcomes[0].shipmentId, '#EM123');
    assert.equal(queue.updates.length, 0);
  } finally {
    restoreMode();
    restoreOrigin();
  }
});

test('a pre-outcome store failure marks error and is rethrown for retry', async () => {
  const restoreMode = withEnv('MDL_WORKER_MODE', 'create');
  const restoreOrigin = withEnv('MDL_STORE_ORIGIN', 'https://store.example');
  try {
    const fake = fakePage();
    const { executor } = fakeExecutor();
    const writes = store();
    const queue = queueHarness();

    await assert.rejects(
      worker.processMessage(
        buildMessage(),
        fake.page,
        runOptions(executor, writes, {
          queueStore: queue.store,
          writeAttempt: async () => {
            throw new Error('attempt write failed for Ana Pérez');
          },
        }),
      ),
      /attempt write failed/,
    );

    assert.deepEqual(queue.updates.map((update) => update.patch.status), ['running', 'error']);
    assert.deepEqual(queue.updates[1], {
      runId: 'run-w2-test',
      patch: { status: 'error', detail: 'pre-outcome failure' },
    });
    assert.equal(JSON.stringify(queue.updates).includes('Ana Pérez'), false);
  } finally {
    restoreMode();
    restoreOrigin();
  }
});

test('dry-run mode calls runDryRun, logs the stop and writes no attempt or created outcome', async () => {
  const restoreMode = withEnv('MDL_WORKER_MODE', 'dry-run');
  const restoreOrigin = withEnv('MDL_STORE_ORIGIN', 'https://store.example');
  try {
    const fake = fakePage();
    const { executor, calls } = fakeExecutor();
    const writes = store();
    const logger = fakeLogger();

    const result = await worker.processMessage(buildMessage(), fake.page, runOptions(executor, writes, { logger }));

    assert.equal(result.kind, 'dry-run');
    assert.equal(calls.create.length, 0);
    assert.equal(calls.dryRun.length, 1);
    assert.equal(calls.dryRun[0].page, fake.page);
    assert.equal(calls.dryRun[0].trace, false);
    assert.equal(result.outcome, null, 'dry-run writes no outcome at all');
    assert.equal(writes.attempts.length, 0, 'a dry-run leaves no unresolved attempt');
    assert.equal(writes.outcomes.length, 0, 'a dry-run writes no created outcome');
    assert.ok(
      logger.lines.some((line) => line.includes('Dry run stopped at summary')),
      `expected the stop to be logged, got: ${logger.lines.join(' | ')}`,
    );
  } finally {
    restoreMode();
    restoreOrigin();
  }
});

test('a pre-click abort resolves as not-created and is consumed', async () => {
  const restoreMode = withEnv('MDL_WORKER_MODE', 'create');
  const restoreOrigin = withEnv('MDL_STORE_ORIGIN', 'https://store.example');
  try {
    const fake = fakePage();
    const { executor } = fakeExecutor({
      create: async () => {
        throw new PreClickAbortError('journey to the summary (screens 1-4)', 'panel drift', ['zipCode differs']);
      },
    });
    const writes = store();

    const result = await worker.processMessage(buildMessage(), fake.page, runOptions(executor, writes));

    assert.equal(result.kind, 'not-created');
    assert.equal(writes.outcomes.length, 1);
    assert.equal(writes.outcomes[0].status, 'not-created');
    assert.match(writes.outcomes[0].reason, /journey to the summary/);
    assert.equal(writes.outcomes[0].recordedBy, 'executor');
  } finally {
    restoreMode();
    restoreOrigin();
  }
});

test('a thrown post-click unknown is consumed without throwing', async () => {
  const restoreMode = withEnv('MDL_WORKER_MODE', 'create');
  const restoreOrigin = withEnv('MDL_STORE_ORIGIN', 'https://store.example');
  try {
    const fake = fakePage();
    const { executor } = fakeExecutor({
      create: async () => {
        throw new UnknownOutcomeError('unknown outcome after clicking "Crear envío"');
      },
    });
    const writes = store();

    const result = await worker.processMessage(buildMessage(), fake.page, runOptions(executor, writes));

    assert.equal(result.kind, 'unknown');
    assert.equal(writes.outcomes.length, 1);
    assert.equal(writes.outcomes[0].status, 'unknown');
    assert.equal(writes.outcomes[0].shipmentId, null);
    assert.equal(writes.outcomes[0].recordedBy, 'executor');
  } finally {
    restoreMode();
    restoreOrigin();
  }
});

test('a login URL after the click does not reclassify an unknown outcome', async () => {
  const restoreMode = withEnv('MDL_WORKER_MODE', 'create');
  const restoreOrigin = withEnv('MDL_STORE_ORIGIN', 'https://store.example');
  try {
    const fake = fakePage();
    const { executor } = fakeExecutor({
      create: async () => {
        // The click may already have happened; a login redirect after it must
        // never turn a possible shipment into a retryable session expiry.
        fake.page.url = () => 'https://store.example/auth/login?redirect=envionube';
        throw new UnknownOutcomeError('unknown outcome after clicking "Crear envío"');
      },
    });
    const writes = store();

    const result = await worker.processMessage(buildMessage(), fake.page, runOptions(executor, writes));

    assert.equal(result.kind, 'unknown');
    assert.equal(result.outcome.status, 'unknown');
    assert.equal(writes.outcomes[0].status, 'unknown');
    assert.equal(writes.outcomeWrites[0].options?.sessionExpired, undefined);
  } finally {
    restoreMode();
    restoreOrigin();
  }
});

test('an unknown result from the executor is consumed without throwing', async () => {
  const restoreMode = withEnv('MDL_WORKER_MODE', 'create');
  const restoreOrigin = withEnv('MDL_STORE_ORIGIN', 'https://store.example');
  try {
    const fake = fakePage();
    const { executor } = fakeExecutor({ create: async () => UNKNOWN_RESULT });
    const writes = store();

    const result = await worker.processMessage(buildMessage(), fake.page, runOptions(executor, writes));

    assert.equal(result.kind, 'unknown');
    assert.equal(writes.outcomes[0].status, 'unknown');
    assert.deepEqual(writes.outcomes[0].reconciliation, UNKNOWN_RESULT.reconciliation);
  } finally {
    restoreMode();
    restoreOrigin();
  }
});

test('a login redirect marks session-expired without running the journey', async () => {
  const restoreMode = withEnv('MDL_WORKER_MODE', 'create');
  const restoreOrigin = withEnv('MDL_STORE_ORIGIN', 'https://store.example');
  try {
    const fake = fakePage();
    fake.page.goto = async (target: string) => {
      fake.gotos.push(target);
      return null;
    };
    fake.page.url = () => 'https://store.example/auth/login?redirect=envionube';
    const { executor, calls } = fakeExecutor();
    const writes = store();

    const result = await worker.processMessage(buildMessage(), fake.page, runOptions(executor, writes));

    assert.equal(result.kind, 'session-expired');
    assert.equal(calls.create.length, 0, 'the executor never touches an expired session');
    assert.equal(writes.attempts.length, 1);
    assert.equal(writes.outcomes.length, 1);
    // The gate only accepts created/unknown/not-created. Session expiry is
    // resolved as not-created and marked separately on the attempt item.
    assert.equal(writes.outcomes[0].status, 'not-created');
    assert.equal(writes.outcomes[0].reason, 'the store session redirected to login');
    assert.equal('sessionExpired' in writes.outcomes[0], false, 'the marker is not an outcome field');
    assert.equal(writes.outcomeWrites[0].options?.sessionExpired, true);
  } finally {
    restoreMode();
    restoreOrigin();
  }
});

test('the duplicate window defaults to 0 and accepts only 0, 24 and 48', () => {
  assert.equal(worker.readDuplicateWindowHours(undefined), 0);
  assert.equal(worker.readDuplicateWindowHours(''), 0);
  assert.equal(worker.readDuplicateWindowHours('0'), 0);
  assert.equal(worker.readDuplicateWindowHours('24'), 24);
  assert.equal(worker.readDuplicateWindowHours('48'), 48);
  for (const invalid of ['1', '12', '24.0', '-24', 'abc']) {
    assert.throws(
      () => worker.readDuplicateWindowHours(invalid),
      /MDL_DUPLICATE_WINDOW_HOURS must be one of 0, 24, 48/,
    );
  }
});

test('with the default window a repeat is allowed after a created outcome', async () => {
  const restoreMode = withEnv('MDL_WORKER_MODE', 'create');
  const restoreOrigin = withEnv('MDL_STORE_ORIGIN', 'https://store.example');
  try {
    const fake = fakePage();
    const { executor, calls } = fakeExecutor();
    const writes = store();
    const created = priorRun({
      outcome: {
        status: 'created',
        finishedAt: new Date().toISOString(),
        shipmentId: '#EM1',
      },
    });

    const result = await worker.processMessage(
      buildMessage(),
      fake.page,
      runOptions(executor, writes, { loadRecords: async () => [created], windowHours: 0 }),
    );

    assert.equal(result.kind, 'created');
    assert.equal(writes.attempts.length, 1);
    assert.equal(calls.create.length, 1);
  } finally {
    restoreMode();
    restoreOrigin();
  }
});

test('with 24 h a repeat inside the window is refused before the click', async () => {
  const restoreMode = withEnv('MDL_WORKER_MODE', 'create');
  const restoreOrigin = withEnv('MDL_STORE_ORIGIN', 'https://store.example');
  try {
    const fake = fakePage();
    const { executor, calls } = fakeExecutor();
    const writes = store();
    const queue = queueHarness();
    const created = priorRun({
      outcome: {
        status: 'created',
        finishedAt: new Date().toISOString(),
        shipmentId: '#EM1',
      },
    });

    await assert.rejects(
      worker.processMessage(
        buildMessage(),
        fake.page,
        runOptions(executor, writes, {
          loadRecords: async () => [created],
          windowHours: 24,
          queueStore: queue.store,
        }),
      ),
      (error: unknown) => {
        assert.ok(error instanceof GateRefused);
        assert.match(error.message, /already created a shipment/);
        return true;
      },
    );

    assert.equal(writes.attempts.length, 0, 'the refusal happens before the attempt write');
    assert.equal(calls.create.length, 0, 'the executor never clicks');
    assert.equal(fake.gotos.length, 0, 'the panel is not opened');
    assert.deepEqual(queue.updates.map((update) => update.patch.status), ['running', 'refused']);
    assert.deepEqual(queue.updates[1], {
      runId: 'run-w2-test',
      patch: { status: 'refused', detail: 'duplicate-window refusal' },
    });
  } finally {
    restoreMode();
    restoreOrigin();
  }
});

test('a lost duplicate reservation marks refused without opening the panel', async () => {
  const restoreMode = withEnv('MDL_WORKER_MODE', 'create');
  const restoreOrigin = withEnv('MDL_STORE_ORIGIN', 'https://store.example');
  try {
    const fake = fakePage();
    const { executor, calls } = fakeExecutor();
    const writes = store();
    const queue = queueHarness();

    await assert.rejects(
      worker.processMessage(
        buildMessage(),
        fake.page,
        runOptions(executor, writes, {
          queueStore: queue.store,
          loadRecords: async () => [],
          windowHours: 0,
          writeAttempt: async () => {
            throw new GateRefused('the run record dynamodb:table/run-w2-test already exists', []);
          },
        }),
      ),
      /already exists$/,
    );

    assert.deepEqual(queue.updates.map((update) => update.patch.status), ['running', 'refused']);
    assert.deepEqual(queue.updates[1], {
      runId: 'run-w2-test',
      patch: { status: 'refused', detail: 'duplicate reservation' },
    });
    assert.equal(calls.create.length, 0);
    assert.equal(fake.gotos.length, 0);
  } finally {
    restoreMode();
    restoreOrigin();
  }
});

test('an unresolved attempt blocks whatever the duplicate window says', async () => {
  const restoreMode = withEnv('MDL_WORKER_MODE', 'create');
  const restoreOrigin = withEnv('MDL_STORE_ORIGIN', 'https://store.example');
  try {
    for (const windowHours of [0, 24, 48] as const) {
      const fake = fakePage();
      const { executor, calls } = fakeExecutor();
      const writes = store();
      const open = priorRun({ outcome: null });

      await assert.rejects(
        worker.processMessage(
          buildMessage(),
          fake.page,
          runOptions(executor, writes, { loadRecords: async () => [open], windowHours }),
        ),
        (error: unknown) => {
          assert.ok(error instanceof GateRefused);
          assert.match(error.message, /attempted-unresolved/);
          return true;
        },
      );

      assert.equal(writes.attempts.length, 0);
      assert.equal(calls.create.length, 0);
      assert.equal(fake.gotos.length, 0);
    }
  } finally {
    restoreMode();
    restoreOrigin();
  }
});

test('a duplicate window refusal is a consumed GateRefused, not a reservation error', () => {
  assert.equal(
    worker.isDuplicateWindowRefusal(
      new GateRefused('refused: a previous run for this message is attempted-unresolved', []),
    ),
    true,
  );
  assert.equal(
    worker.isDuplicateWindowRefusal(
      new GateRefused('the run record dynamodb:table/run already exists', []),
    ),
    false,
  );
});

test('a duplicate or in-flight reservation is consumed instead of retried', () => {
  assert.equal(
    worker.isDuplicateReservation(
      new GateRefused('the run record dynamodb:table/run already exists', []),
    ),
    true,
  );
  assert.equal(
    worker.isDuplicateReservation(new GateRefused('could not write the run record', [])),
    false,
  );
  assert.equal(worker.isDuplicateReservation(new Error('socket hang up')), false);
});

test('ingest does not block a retry after a session-expired attempt', async () => {
  ingestQueryItems = [
    {
      runId: 'run-expired',
      status: 'attempted-unresolved',
      outcome: {
        status: 'not-created',
        reason: 'the store session redirected to login',
      },
      sessionExpired: true,
    },
  ];
  ingestSent.length = 0;

  try {
    const message = buildMessage();
    const response = await ingest.handler({
      httpMethod: 'POST',
      body: JSON.stringify({
        message: message.message,
        form: message.form,
        modality: message.modality,
      }),
    });

    assert.equal(response.statusCode, 202);
    assert.equal(ingestSent.length, 1, 'the retry is queued');
  } finally {
    ingestQueryItems = [];
    ingestSent.length = 0;
  }
});

test('a missing or blank approval hash is refused before the browser opens', async () => {
  const restoreOrigin = withEnv('MDL_STORE_ORIGIN', 'https://store.example');
  try {
    for (const approvalHash of [undefined, null, '', '   ']) {
      const fake = fakePage();
      const { executor, calls } = fakeExecutor();
      const message = buildMessage({ approvalHash });

      await assert.rejects(
        worker.executeJourney(message, fake.page, { executor, logger: fakeLogger() }),
        /approval hash is required/,
      );
      assert.equal(fake.gotos.length, 0, 'the panel is not opened');
      assert.equal(calls.create.length, 0);
      assert.equal(calls.dryRun.length, 0);
    }
  } finally {
    restoreOrigin();
  }
});

test('handler marks running before opening AgentCore and created after the journey', async () => {
  const restoreMode = withEnv('MDL_WORKER_MODE', 'create');
  const restoreOrigin = withEnv('MDL_STORE_ORIGIN', 'https://store.example');
  try {
    const fake = fakePage();
    const { executor } = fakeExecutor();
    const queue = queueHarness();
    const events: string[] = [];
    const update = queue.store.update;
    queue.store.update = async (runId, patch) => {
      events.push(`queue:${patch.status}`);
      await update(runId, patch);
    };

    await worker.handler(
      { Records: [{ body: JSON.stringify(buildMessage()) }] },
      {
        queueStore: queue.store,
        mode: 'create',
        logger: fakeLogger(),
        executor,
        loadRecords: async () => [],
        writeAttempt: async () => {},
        writeOutcome: async () => {},
        openPage: async (job: (page: any) => Promise<unknown>) => {
          events.push('open');
          return job(fake.page);
        },
      },
    );

    assert.deepEqual(events, ['queue:running', 'open', 'queue:created']);
    assert.deepEqual(queue.updates.map((update) => update.patch.status), ['running', 'created']);
  } finally {
    restoreMode();
    restoreOrigin();
  }
});

test('handler marks a retryable pre-outcome failure error and rethrows', async () => {
  const restoreMode = withEnv('MDL_WORKER_MODE', 'create');
  const restoreOrigin = withEnv('MDL_STORE_ORIGIN', 'https://store.example');
  try {
    const queue = queueHarness();
    let statusesWhenBrowserOpened: unknown[] = [];

    await assert.rejects(
      worker.handler(
        { Records: [{ body: JSON.stringify(buildMessage()) }] },
        {
          queueStore: queue.store,
          mode: 'create',
          logger: fakeLogger(),
          openPage: async () => {
            statusesWhenBrowserOpened = queue.updates.map((update) => update.patch.status);
            throw new Error('AgentCore unavailable for Ana Pérez');
          },
        },
      ),
      /AgentCore unavailable/,
    );

    assert.deepEqual(statusesWhenBrowserOpened, ['running']);
    assert.deepEqual(queue.updates.map((update) => update.patch.status), ['running', 'error']);
    assert.deepEqual(queue.updates[1], {
      runId: 'run-w2-test',
      patch: { status: 'error', detail: 'pre-outcome failure' },
    });
    assert.equal(JSON.stringify(queue.updates).includes('Ana Pérez'), false);
  } finally {
    restoreMode();
    restoreOrigin();
  }
});

test('handler marks running before a later duplicate-gate refusal', async () => {
  const restoreMode = withEnv('MDL_WORKER_MODE', 'create');
  const restoreOrigin = withEnv('MDL_STORE_ORIGIN', 'https://store.example');
  try {
    const fake = fakePage();
    const { executor, calls } = fakeExecutor();
    const queue = queueHarness();
    const events: string[] = [];
    const update = queue.store.update;
    queue.store.update = async (runId, patch) => {
      events.push(`queue:${patch.status}`);
      await update(runId, patch);
    };
    let attempts = 0;
    const created = priorRun({
      outcome: {
        status: 'created',
        finishedAt: new Date().toISOString(),
        shipmentId: '#EM1',
      },
    });

    await worker.handler(
      { Records: [{ body: JSON.stringify(buildMessage()) }] },
      {
        queueStore: queue.store,
        mode: 'create',
        logger: fakeLogger(),
        executor,
        loadRecords: async () => [created],
        windowHours: 24,
        writeAttempt: async () => {
          attempts += 1;
        },
        openPage: async (job: (page: any) => Promise<unknown>) => {
          events.push('open');
          return job(fake.page);
        },
      },
    );

    assert.deepEqual(events, ['queue:running', 'open', 'queue:refused']);
    assert.deepEqual(queue.updates.map((update) => update.patch.status), ['running', 'refused']);
    assert.deepEqual(queue.updates[1], {
      runId: 'run-w2-test',
      patch: { status: 'refused', detail: 'duplicate-window refusal' },
    });
    assert.equal(attempts, 0, 'the duplicate refusal happens before the attempt write');
    assert.equal(calls.create.length, 0, 'the executor never clicks');
    assert.equal(fake.gotos.length, 0, 'the panel is not opened');
  } finally {
    restoreMode();
    restoreOrigin();
  }
});

test('an over-limit message is refused before the browser opens and the queue is marked refused', async () => {
  const restoreMode = withEnv('MDL_WORKER_MODE', 'create');
  const restoreOrigin = withEnv('MDL_STORE_ORIGIN', 'https://store.example');
  try {
    const queue = queueHarness();
    const valid = buildMessage();
    const message = buildMessage({ form: { ...valid.form, address: 'a'.repeat(101) } });
    let opened = 0;
    let attempts = 0;
    const { executor, calls } = fakeExecutor();

    await worker.handler(
      { Records: [{ body: JSON.stringify(message) }] },
      {
        queueStore: queue.store,
        mode: 'create',
        logger: fakeLogger(),
        executor,
        writeAttempt: async () => {
          attempts += 1;
        },
        openPage: async (job: (page: any) => Promise<unknown>) => {
          opened += 1;
          return job(fakePage().page);
        },
      },
    );

    assert.equal(opened, 0, 'no browser session is opened');
    assert.equal(attempts, 0);
    assert.equal(calls.create.length, 0);
    assert.deepEqual(queue.updates, [
      {
        runId: 'run-w2-test',
        patch: { status: 'refused', detail: 'the shipment form is not valid' },
      },
    ]);
    const serialized = JSON.stringify(queue.updates);
    assert.ok(!serialized.includes('juan'), 'the detail never carries the recipient');
    assert.ok(!serialized.includes('aaaa'), 'the detail never carries form values');
    assert.throws(() => worker.prepareShipment(message), /the shipment form is not valid/);
  } finally {
    restoreMode();
    restoreOrigin();
  }
});

test('handler writes no queue status for an unreadable message or one without runId', async () => {
  const queue = queueHarness();
  let opened = 0;
  const options = {
    queueStore: queue.store,
    openPage: async (job: (page: any) => Promise<unknown>) => {
      opened += 1;
      return job(fakePage().page);
    },
  };

  await worker.handler({ Records: [{ body: '{not json' }] }, options);
  await worker.handler({ Records: [{ body: JSON.stringify({ form: {} }) }] }, options);

  assert.equal(opened, 0);
  assert.equal(queue.updates.length, 0);
});

test('an approval hash mismatch is refused before the page is touched', async () => {
  const restoreOrigin = withEnv('MDL_STORE_ORIGIN', 'https://store.example');
  try {
    const fake = fakePage();
    const { executor, calls } = fakeExecutor();
    const message = buildMessage({ approvalHash: '0'.repeat(64) });

    await assert.rejects(
      worker.executeJourney(message, fake.page, { executor, logger: fakeLogger() }),
      /approval hash does not match/,
    );
    assert.equal(fake.gotos.length, 0, 'the panel is not opened');
    assert.equal(calls.create.length, 0);
    assert.equal(calls.dryRun.length, 0);
  } finally {
    restoreOrigin();
  }
});