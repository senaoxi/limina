import { lstatSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export class InvalidRuntimeDirectory extends Error {}

export function privateRuntimeDirectory(shouldCreate = true): string {
  const isWindows = process.platform === 'win32';
  const uid = process.getuid?.();
  const directory = isWindows
    ? path.join(homedir(), '.limina-runtime')
    : `/tmp/limina-${String(uid)}`;
  if (shouldCreate) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (
    stat &&
    (!stat.isDirectory() ||
      (!isWindows && (stat.uid !== uid || (stat.mode & 0o077) !== 0)))
  )
    throw new InvalidRuntimeDirectory(
      'Limina requires a private runtime directory.',
    );
  return directory;
}
