/**
 * The production storage choice, read once from the environment.
 *
 * `MDL_RUN_STORE` is deliberately narrow: absent or `file` keeps the original
 * `artifacts/run-records` path (the caller passes `null` to the stores, so every
 * legacy file path stays in force), and `dynamodb` builds the table backend.
 * The function reads only its three own variables and never touches
 * `process.env` itself: the caller hands it the object, which keeps it offline
 * and deterministic.
 *
 * A wrong value is loud. There is no silent fallback to the files, because a
 * typo must not make production read a second, empty truth.
 */
import { dynamoRunStore } from './dynamoRunStore';
import type { RunStore } from './runStore';

export const RUN_STORE_VARIABLE = 'MDL_RUN_STORE';
export const RUN_STORE_TABLE_VARIABLE = 'MDL_RUN_STORE_TABLE';
export const RUN_STORE_REGION_VARIABLE = 'MDL_RUN_STORE_REGION';

/** The environment shape this selector reads: only its three named keys. */
export type RunStoreEnv = Record<string, string | undefined>;

/**
 * The store in force for `recordDir`.
 *
 * - absent / `file`: `null`, meaning the existing legacy file functions over
 *   `recordDir` stay in force;
 * - `dynamodb`: the table backend, which requires `MDL_RUN_STORE_TABLE` and
 *   accepts an optional `MDL_RUN_STORE_REGION`;
 * - anything else, or a missing table: throws.
 */
export function runStoreFromEnv(env: RunStoreEnv, recordDir: string): RunStore | null {
  const configured = env[RUN_STORE_VARIABLE];
  if (configured === undefined) return null;

  const selected = configured.trim();
  if (selected === 'file') return null;

  if (selected === 'dynamodb') {
    const tableName = (env[RUN_STORE_TABLE_VARIABLE] ?? '').trim();
    if (tableName === '') {
      throw new Error(
        `${RUN_STORE_TABLE_VARIABLE} is required when ${RUN_STORE_VARIABLE}=dynamodb`,
      );
    }

    const region = (env[RUN_STORE_REGION_VARIABLE] ?? '').trim();
    return dynamoRunStore(
      region === '' ? { tableName } : { tableName, region },
    );
  }

  // `recordDir` belongs to the file path, which this selector intentionally
  // does not instantiate: a returned `null` lets the caller keep the legacy
  // functions and their exact semantics.
  void recordDir;
  throw new Error(
    `${RUN_STORE_VARIABLE}=${JSON.stringify(selected)} is not supported: use "file" (the default) or "dynamodb"`,
  );
}