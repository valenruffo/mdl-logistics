/**
 * Ambient declarations for the maintenance console.
 *
 * `tsconfig.json` compiles with `lib: ["ES2022"]` and `types: []`, so neither
 * `lib.dom` nor `@types/node` is in scope. `src/executor/globals.d.ts` already
 * declares the globals the executor uses and `src/ui/node-http.d.ts` declares
 * `node:http`; neither may be widened by this task, so everything the console
 * needs beyond them is declared here, and nothing more.
 *
 * Two entries are *merges* of declarations that already exist:
 *
 * - `interface NodeProcess` gains the process facts the runtime panel prints;
 * - `interface Stats` in `node:fs` gains `mtimeMs`, so the existing `statSync`
 *   reports the modification time the session and artifact panels show.
 *
 * Keep this list minimal: every entry weakens type safety for one call.
 */

interface NodeProcess {
  /** OS process id, printed by the runtime panel. */
  pid: number;
  /** `process.version`, printed by the runtime panel. */
  version: string;
  /** `process.platform`, used to compare paths case-insensitively on Windows. */
  platform: string;
  /** The Node binary the UI runs on; the session check is spawned with it. */
  execPath: string;
  /** Seconds since this process started. */
  uptime(): number;
  cwd(): string;
  /**
   * Signals a process or — with a negative pid — a whole process group. The
   * session check uses this to stop the Chromium the check started, not only the
   * script.
   */
  kill(pid: number, signal?: string): boolean;
}

declare module 'node:fs' {
  export interface Stats {
    /** Milliseconds since the epoch: the modification time the panels print. */
    mtimeMs: number;
  }

  export const constants: {
    readonly F_OK: number;
    readonly R_OK: number;
    readonly W_OK: number;
  };

  /** Used to derive whether the artifacts directory is writable. */
  export function accessSync(path: string, mode?: number): void;

  /** True when the path exists: a renewal seeds its browser only when there is a file to seed. */
  export function existsSync(path: string): boolean;
}

/**
 * One extra `node:fs/promises` export the queue needs, merged into the ambient
 * module declaration `src/executor/globals.d.ts` already provides. The queue
 * writes each entry file through a temp file plus an atomic rename, so a
 * concurrent `/api/queue` snapshot can never read a half-written entry.
 */
declare module 'node:fs/promises' {
  export function rename(from: string, to: string): Promise<void>;

  /**
   * The same `writeFile`, with the creation mode the session save needs.
   *
   * Declaration merging makes this an overload, tried only when the first
   * signature rejects the options object: `{ encoding, mode }` is not assignable
   * to `{ encoding?: string }` for an object literal, so a call that names a mode
   * lands here and a call that does not keeps the original signature.
   *
   * Why it earns its place: `session-login.ts` writes the renewed store session
   * to a temp file in its own directory, then chmods it to `600` and renames it
   * over the configured path. Creating it at `600` means the credential material
   * is never briefly world-readable between the write and the chmod.
   */
  export function writeFile(
    path: string,
    data: string,
    options?: { encoding?: string; mode?: number },
  ): Promise<void>;

  /**
   * Sets the mode of a file already written. Used once, on the session temp file,
   * so the exact mode does not depend on the process umask.
   */
  export function chmod(path: string, mode: number): Promise<void>;

  /**
   * Removes one file. Used by the session renewal for two things it would rather
   * not do any other way: dropping the backup of the previous session once the new
   * one passed its check, and removing the file the renewal wrote before renaming
   * that backup back. It never deletes a directory here, and the only paths it is
   * given are the configured session file and the backup the same code created.
   */
  export function unlink(path: string): Promise<void>;
}

declare module 'node:child_process' {
  export interface ChildOutput {
    setEncoding(encoding: string): void;
    on(event: 'data', listener: (chunk: string) => void): unknown;
  }

  export interface ChildProcessHandle {
    /** `undefined` when the spawn never produced a process. */
    pid?: number | undefined;
    stdout: ChildOutput | null;
    stderr: ChildOutput | null;
    /** Overloads are declared as separate members, which TypeScript accepts. */
    on(event: 'close', listener: (code: number | null) => void): unknown;
    on(event: 'error', listener: (error: unknown) => void): unknown;
    kill(signal?: string): boolean;
  }

  export function spawn(
    command: string,
    args: readonly string[],
    options?: {
      cwd?: string;
      env?: Record<string, string | undefined>;
      /**
       * Puts the child in its own process group, so a timeout can signal the
       * script *and* the browser it started.
       */
      detached?: boolean;
    },
  ): ChildProcessHandle;
}
