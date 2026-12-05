/**
 * The agent's settings: one JSON file under `artifacts/`, read on demand,
 * defaults in code (S2, S3, S4).
 *
 * The file is a convenience, never a dependency. A missing file, a corrupt one,
 * an unknown key, a window outside the three the operator may choose, a newer
 * `version`, or a read that fails for any other reason all resolve to
 * `DEFAULT_SETTINGS`, whose window is **disabled** (S2). Nothing here throws
 * into a request path: the worst a broken file can do is leave the duplicate rule
 * off, and an unreconciled run keeps blocking on its own (S2b).
 *
 * Reading happens on every call — no cache and no state kept between runs — so
 * toggling the window takes effect on the next run, without a rebuild and
 * without recreating the container (S4). `saveSettings` is the only writer: it
 * validates before writing, and it replaces the file atomically (a temp file in
 * the same directory, then a rename), so a reader never sees half a file and an
 * unusable value never reaches the disk.
 *
 * This module holds no credential of any kind (S7): the session stays a
 * human-seeded file elsewhere.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Where the settings live. Fixed: no environment variable, no flag. */
export const SETTINGS_PATH = 'artifacts/settings.json';

/** The shape this module reads and writes. A file with any other version is not trusted. */
export const SETTINGS_VERSION = 1;

/**
 * The duplicate window, in hours: inside it a repeat of a message that already
 * **created** a shipment is refused; `0` means that rule is disabled (S2, S3). An
 * unreconciled run is not time-bounded and blocks whatever this says (S2b).
 */
export type DuplicateWindowHours = 0 | 24 | 48;

/** The three choices the operator has, in the order the panel should offer them (S3). */
export const DUPLICATE_WINDOW_HOURS: readonly DuplicateWindowHours[] = [0, 24, 48];

/** The agent's settings, exactly as they live on disk. */
export interface AgentSettings {
  version: typeof SETTINGS_VERSION;
  duplicateWindowHours: DuplicateWindowHours;
}

/** What a missing or unusable file resolves to: the window is off (S2). */
export const DEFAULT_SETTINGS: AgentSettings = { version: SETTINGS_VERSION, duplicateWindowHours: 0 };

/** Raised only by `saveSettings`, never by a read: an unwritable value is a caller bug. */
export class SettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettingsError';
  }
}

const SETTINGS_KEYS: readonly string[] = ['version', 'duplicateWindowHours'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True for the three windows the operator may choose (`0`, `24`, `48`). */
export function isDuplicateWindowHours(value: unknown): value is DuplicateWindowHours {
  return typeof value === 'number' && DUPLICATE_WINDOW_HOURS.includes(value as DuplicateWindowHours);
}

type Checked = { ok: true; settings: AgentSettings } | { ok: false; problems: string[] };

/**
 * Validates a candidate settings object. Strict on purpose: an unknown key means
 * the file was written by something this module does not know, so the whole file
 * is not trusted — a partial read would silently invent rules.
 */
function check(candidate: unknown): Checked {
  if (!isPlainObject(candidate)) {
    return { ok: false, problems: ['expected a JSON object'] };
  }

  const problems: string[] = [];
  const unknownKeys = Object.keys(candidate).filter((key) => !SETTINGS_KEYS.includes(key));
  if (unknownKeys.length > 0) {
    problems.push(`unknown key(s): ${unknownKeys.join(', ')}`);
  }

  if (candidate['version'] !== SETTINGS_VERSION) {
    problems.push(`version: expected ${SETTINGS_VERSION}, received ${JSON.stringify(candidate['version'] ?? null)}`);
  }

  const hours = candidate['duplicateWindowHours'];
  if (!isDuplicateWindowHours(hours)) {
    problems.push(
      `duplicateWindowHours: expected one of ${DUPLICATE_WINDOW_HOURS.join(', ')}, received ${JSON.stringify(hours ?? null)}`,
    );
  }

  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, settings: { version: SETTINGS_VERSION, duplicateWindowHours: hours as DuplicateWindowHours } };
}

/** A fresh copy: callers may hand the result anywhere without touching the shared default. */
function defaults(): AgentSettings {
  return { ...DEFAULT_SETTINGS };
}

/**
 * Reads the settings, resolving every unreadable shape to the defaults.
 *
 * Never throws: this runs inside a create attempt, and a file that cannot be read
 * must mean "no rule", not "no shipment".
 */
export async function loadSettings(settingsPath: string = SETTINGS_PATH): Promise<AgentSettings> {
  let raw: string;
  try {
    raw = await readFile(settingsPath, { encoding: 'utf8' });
  } catch {
    return defaults();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return defaults();
  }

  const checked = check(parsed);
  return checked.ok ? checked.settings : defaults();
}

/**
 * Validates, then replaces the file atomically, and returns what was written.
 *
 * The temp file lives in the target's own directory so the rename stays a rename
 * (a rename across devices is a copy). Throws `SettingsError` on an unusable
 * value, before anything is written.
 */
export async function saveSettings(
  settings: AgentSettings,
  settingsPath: string = SETTINGS_PATH,
): Promise<AgentSettings> {
  const checked = check(settings);
  if (!checked.ok) {
    throw new SettingsError(`the settings were not written: ${checked.problems.join('; ')}`);
  }

  const body = `${JSON.stringify(checked.settings, null, 2)}\n`;
  await mkdir(dirname(settingsPath), { recursive: true });

  const temporary = `${settingsPath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  await writeFile(temporary, body, { encoding: 'utf8' });
  await rename(temporary, settingsPath);

  return checked.settings;
}

/**
 * Resolves an **injected** settings path, which is the only way a caller that may
 * run outside the repository gets one.
 *
 * An absent path means the in-code defaults — the disabled window — and reads
 * nothing at all: this store never falls back to `SETTINGS_PATH` relative to
 * whatever the process's working directory happens to be. So a test that injects
 * no path cannot pick up a file from the repository it was started in, and
 * production is unaffected because `src/ui/main.ts` always wires the real path.
 */
export async function loadSettingsAt(settingsPath: string | undefined): Promise<AgentSettings> {
  return settingsPath === undefined ? defaults() : loadSettings(settingsPath);
}
