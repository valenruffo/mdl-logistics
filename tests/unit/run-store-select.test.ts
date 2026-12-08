/**
 * `MDL_RUN_STORE` selects the one store the gate, the console and the writes
 * use. The selector is offline: it receives the environment object, reads only
 * its own three names, and builds no client connection until a store operation
 * runs.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  RUN_STORE_REGION_VARIABLE,
  RUN_STORE_TABLE_VARIABLE,
  RUN_STORE_VARIABLE,
  runStoreFromEnv,
} from '../../src/cli/runStoreSelect';

const RECORD_DIR = 'artifacts/run-records';

test('an absent MDL_RUN_STORE keeps the legacy file path', () => {
  assert.equal(runStoreFromEnv({}, RECORD_DIR), null);
});

test('MDL_RUN_STORE=file keeps the legacy file path', () => {
  assert.equal(runStoreFromEnv({ [RUN_STORE_VARIABLE]: 'file' }, RECORD_DIR), null);
});

test('MDL_RUN_STORE=dynamodb builds the table backend with its table name', () => {
  const store = runStoreFromEnv(
    {
      [RUN_STORE_VARIABLE]: 'dynamodb',
      [RUN_STORE_TABLE_VARIABLE]: 'mdl-shipment-attempts',
    },
    RECORD_DIR,
  );

  assert.ok(store !== null);
  assert.deepEqual(store.describe('run-1'), {
    record: 'dynamodb:mdl-shipment-attempts/run-1',
    outcome: 'dynamodb:mdl-shipment-attempts/run-1 (outcome)',
  });
});

test('the region is optional and is passed when present', () => {
  const withRegion = runStoreFromEnv(
    {
      [RUN_STORE_VARIABLE]: 'dynamodb',
      [RUN_STORE_TABLE_VARIABLE]: 'mdl-shipment-attempts',
      [RUN_STORE_REGION_VARIABLE]: 'us-east-2',
    },
    RECORD_DIR,
  );
  assert.ok(withRegion !== null);
  assert.deepEqual(withRegion.describe('run-2').record, 'dynamodb:mdl-shipment-attempts/run-2');
});

test('a missing table is loud', () => {
  assert.throws(
    () => runStoreFromEnv({ [RUN_STORE_VARIABLE]: 'dynamodb' }, RECORD_DIR),
    new RegExp(RUN_STORE_TABLE_VARIABLE),
  );
});

test('an unknown store is loud and names the variable', () => {
  assert.throws(
    () => runStoreFromEnv({ [RUN_STORE_VARIABLE]: 's3' }, RECORD_DIR),
    new RegExp(RUN_STORE_VARIABLE),
  );
});