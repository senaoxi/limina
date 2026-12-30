import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { privateRuntimeDirectory } from '../runtime-directory';
import {
  isMatchesRecordSchema,
  isNonEmptyString,
  isPositiveInteger,
  isStringArray,
} from '../validation/record-schema';
import { acquireCrossProcessWriteLease } from './cross-process-lease';

export interface ActiveWriter {
  hostname: string;
  namespaces: string[];
  paths: string[];
  pid: number;
  token: string;
}

export interface ManagedCheckerWriterScope {
  readonly buildInfo?: string;
  readonly declarationVersion?: string;
  readonly outputRoot: string;
  readonly producer: string;
}

interface WriterState {
  active: ActiveWriter[];
  completed: ManagedCheckerWriterScope[];
}

function isActiveWriter(value: unknown): value is ActiveWriter {
  return isMatchesRecordSchema(value, {
    hostname: isNonEmptyString,
    namespaces: isStringArray,
    paths: isStringArray,
    pid: isPositiveInteger,
    token: (token) =>
      typeof token === 'string' && /^[a-f\d-]{36}$/u.test(token),
  });
}

function isManagedCheckerWriterScope(
  value: unknown,
): value is ManagedCheckerWriterScope {
  return isMatchesRecordSchema(value, {
    buildInfo: (item) => item === undefined || isNonEmptyString(item),
    declarationVersion: (item) => item === undefined || isNonEmptyString(item),
    outputRoot: isNonEmptyString,
    producer: isNonEmptyString,
  });
}

function isWriterState(value: unknown): value is WriterState {
  return isMatchesRecordSchema(value, {
    active: (items) => Array.isArray(items) && items.every(isActiveWriter),
    completed: (items) =>
      Array.isArray(items) && items.every(isManagedCheckerWriterScope),
  });
}

function readRecord(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function publishRecord(file: string, value: unknown): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value), {
      flag: 'wx',
      mode: 0o600,
    });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function processFile(directory: string, token: string): string {
  return path.join(directory, `checker-writer-${token}.pid`);
}

export function registerWriterProcess(
  directory: string,
  token: string,
  pid: number,
): void {
  if (!isPositiveInteger(pid))
    throw new Error('Checker process has no valid PID.');
  publishRecord(processFile(directory, token), pid);
}

export function readWriterProcess(
  directory: string,
  token: string,
): number | undefined {
  const value = readRecord(processFile(directory, token));
  if (value === undefined) return undefined;
  if (isPositiveInteger(value)) return value;
  throw new Error('Invalid Checker writer process record.');
}

export function removeWriterProcess(directory: string, token: string): void {
  rmSync(processFile(directory, token), { force: true });
}

function statePath(directory: string): string {
  return path.join(directory, 'checker-writers-v1.json');
}

export function readWriterState(directory: string): WriterState {
  const value = readRecord(statePath(directory));
  if (value === undefined) return { active: [], completed: [] };
  if (isWriterState(value)) return value;
  throw new Error('Invalid Checker writer registry.');
}

export async function updateWriterState<T>(
  action: (state: WriterState, directory: string) => T,
): Promise<T> {
  const directory = privateRuntimeDirectory();
  const lease = await acquireCrossProcessWriteLease(directory, {
    leaseName: 'checker-writers',
  });
  try {
    const state = readWriterState(directory);
    const value = action(state, directory);
    publishRecord(statePath(directory), state);
    return value;
  } finally {
    await lease.release();
  }
}
