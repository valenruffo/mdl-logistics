/**
 * The agent's settings (S2–S4): one validated JSON under `artifacts/`, defaults
 * in code.
 *
 * The file is a convenience, never a dependency. What these tests pin:
 *
 * - with no file — and with a corrupt one, an unknown key, an out-of-range
 *   window, a newer version or a read that fails — the duplicate window is
 *   **disabled** (S2), and reading never throws into the caller's path;
 * - the three windows the operator may choose round-trip through the file, and
 *   every read reflects the disk, so a change takes effect on the next run (S4);
 * - a save validates before it writes and replaces the file atomically, so a
 *   reader never sees half a file and an invalid value never reaches the disk.
 *
 * Everything is offline and fictional (R11): a throw-away temp directory, no
 * browser, no panel, no network, nothing inside the repository.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  DEFAULT_SETTINGS,
  DUPLICATE_WINDOW_HOURS,
  SETTINGS_PATH,
  SettingsError,
  loadSettings,
  loadSettingsAt,
  saveSettings,
} from '../../src/ui/settings';

async function scratchDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'mdl-settings-'));
}

/** The settings file a scratch directory would hold. */
function settingsFile(root: string): string {
  return path.join(root, 'artifacts', 'settings.json');
}

// --------------------------------------------------------------- read: defaults

test('a missing settings file leaves the duplicate window disabled, with no exception', async () => {
  const root = await scratchDir();

  try {
    const settings = await loadSettings(settingsFile(root));

    assert.deepEqual(settings, { version: 1, duplicateWindowHours: 0 });
    assert.deepEqual(settings, DEFAULT_SETTINGS, 'the defaults live in code, not on disk');
    assert.equal(DEFAULT_SETTINGS.duplicateWindowHours, 0, 'the shipped default is "disabled" (S2)');
    assert.equal(SETTINGS_PATH, 'artifacts/settings.json', 'the file lives under the artifacts directory');
    assert.deepEqual([...DUPLICATE_WINDOW_HOURS], [0, 24, 48], 'the three windows the operator may choose (S3)');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** Every shape the store must refuse to trust, as the file would hold it. */
const UNREADABLE_FILES: ReadonlyArray<readonly [string, string]> = [
  ['a corrupt file', '{ "version": 1, '],
  ['an empty file', ''],
  ['JSON that is not an object', '"24"'],
  ['an unknown key', JSON.stringify({ version: 1, duplicateWindowHours: 24, retries: 3 })],
  ['a missing version', JSON.stringify({ duplicateWindowHours: 24 })],
  ['a newer version', JSON.stringify({ version: 2, duplicateWindowHours: 24 })],
  ['a window outside the choices', JSON.stringify({ version: 1, duplicateWindowHours: 12 })],
  ['a negative window', JSON.stringify({ version: 1, duplicateWindowHours: -24 })],
  ['a window that is not a number', JSON.stringify({ version: 1, duplicateWindowHours: '24' })],
  ['a missing window', JSON.stringify({ version: 1 })],
];

test('every unreadable file resolves to the defaults instead of throwing', async () => {
  for (const [label, contents] of UNREADABLE_FILES) {
    const root = await scratchDir();
    const file = settingsFile(root);

    try {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, contents, { encoding: 'utf8' });

      assert.deepEqual(await loadSettings(file), DEFAULT_SETTINGS, `${label} must fall back to the defaults (S2)`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('a read that fails for any other reason resolves to the defaults', async () => {
  const root = await scratchDir();
  const file = settingsFile(root);

  try {
    // A directory where the file should be: readable path, unreadable file.
    await mkdir(file, { recursive: true });

    assert.deepEqual(await loadSettings(file), DEFAULT_SETTINGS);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an absent injected path means the in-code defaults and reads no file at all', async () => {
  // Not `SETTINGS_PATH` relative to the working directory: a caller that injects
  // nothing (a test, say) must never pick up settings from wherever it runs.
  const settings = await loadSettingsAt(undefined);

  assert.deepEqual(settings, DEFAULT_SETTINGS);
  assert.notEqual(settings, DEFAULT_SETTINGS, 'a fresh copy, so no caller can mutate the shared default');
  assert.equal(settings.duplicateWindowHours, 0);
});

// ---------------------------------------------------------- read: the windows

test('each of the three windows round-trips through the file', async () => {
  const root = await scratchDir();
  const file = settingsFile(root);

  try {
    for (const hours of DUPLICATE_WINDOW_HOURS) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ version: 1, duplicateWindowHours: hours }), { encoding: 'utf8' });

      assert.equal((await loadSettings(file)).duplicateWindowHours, hours, `${hours} hours must be read back`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('every read reflects the disk, so a change applies to the next run (S4)', async () => {
  const root = await scratchDir();
  const file = settingsFile(root);

  try {
    await saveSettings({ version: 1, duplicateWindowHours: 24 }, file);
    assert.equal((await loadSettings(file)).duplicateWindowHours, 24);

    await saveSettings({ version: 1, duplicateWindowHours: 48 }, file);
    assert.equal((await loadSettings(file)).duplicateWindowHours, 48, 'no cached value survives a save');

    await writeFile(file, JSON.stringify({ version: 1, duplicateWindowHours: 0 }), { encoding: 'utf8' });
    assert.equal((await loadSettings(file)).duplicateWindowHours, 0, 'no cached value survives an outside edit');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------- write

test('a save creates the artifacts directory and leaves exactly one valid file', async () => {
  const root = await scratchDir();
  const file = settingsFile(root);

  try {
    const saved = await saveSettings({ version: 1, duplicateWindowHours: 24 }, file);

    assert.deepEqual(saved, { version: 1, duplicateWindowHours: 24 });
    assert.deepEqual(
      await readdir(path.dirname(file)),
      ['settings.json'],
      'the atomic write leaves no temp file behind',
    );
    assert.deepEqual(
      JSON.parse(await readFile(file, { encoding: 'utf8' })),
      { version: 1, duplicateWindowHours: 24 },
      'the file on disk is the validated shape',
    );
    assert.equal((await loadSettings(file)).duplicateWindowHours, 24);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a save validates first: an unusable value is refused and the previous file stays', async () => {
  const root = await scratchDir();
  const file = settingsFile(root);

  try {
    await saveSettings({ version: 1, duplicateWindowHours: 24 }, file);

    await assert.rejects(
      () => saveSettings({ version: 1, duplicateWindowHours: 12 } as never, file),
      (error: unknown) => error instanceof SettingsError && /12|24|48|hours|window/i.test(error.message),
      'an out-of-range window never reaches the disk',
    );

    assert.deepEqual(
      JSON.parse(await readFile(file, { encoding: 'utf8' })),
      { version: 1, duplicateWindowHours: 24 },
      'the previous, valid file is untouched',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
