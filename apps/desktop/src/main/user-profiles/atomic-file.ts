import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';

export function backupOf(file: string): string {
  return `${file}.bak`;
}

/**
 * Replaces a file in one step: the text goes to a temporary file that is flushed to disk and
 * then renamed over the target, so a crash leaves either the old content or the new one. With
 * `backup`, the content being replaced is kept next to the file as `<file>.bak`. Between the
 * two renames the file is absent for a moment; a reader falls back to the backup.
 */
export function writeFileAtomic(file: string, text: string, options: { backup?: boolean } = {}): void {
  const temporary = `${file}.${process.pid}.tmp`;
  const handle = openSync(temporary, 'w', 0o600);
  try {
    writeSync(handle, text);
    fsyncSync(handle);
  } catch (error) {
    closeSync(handle);
    rmSync(temporary, { force: true });
    throw error;
  }
  closeSync(handle);
  try {
    if (options.backup && existsSync(file)) renameSync(file, backupOf(file));
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

export function writeJsonAtomic(file: string, value: unknown, options: { backup?: boolean } = {}): void {
  writeFileAtomic(file, JSON.stringify(value, null, 2), options);
}

export type JsonSource = 'main' | 'backup';

/**
 * Reads a JSON file through a validator, falling back to its backup when the file is missing,
 * cut short or does not pass. `exists` says whether either file was there at all, so a caller
 * can tell "never written" from "written and unreadable".
 */
export function readJsonWithBackup<T>(file: string, validate: (value: unknown) => T | null): { value: T | null; source: JsonSource | null; exists: boolean } {
  let exists = false;
  for (const [path, source] of [
    [file, 'main'],
    [backupOf(file), 'backup'],
  ] as const) {
    if (!existsSync(path)) continue;
    exists = true;
    try {
      const value = validate(JSON.parse(readFileSync(path, 'utf8')));
      if (value !== null) return { value, source, exists };
    } catch {
      /* unreadable: try the next copy */
    }
  }
  return { value: null, source: null, exists };
}
