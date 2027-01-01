import { randomUUID } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'pathe';
import {
  isMatchesRecordSchema,
  isNonEmptyString,
  isPositiveInteger,
  isString,
} from '../validation/record-schema';
import {
  CrossProcessLeaseCorruptError,
  type CrossProcessLeaseOwner,
} from './cross-process-lease-types';

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

interface HolderRecord {
  fileName: string;
  owner: CrossProcessLeaseOwner;
}

const OWNER_READ_RETRY_DELAYS_MS = [5, 25, 100] as const;

function ownerFileName(owner: CrossProcessLeaseOwner): string {
  return `owner-${encodeURIComponent(owner.token)}.json`;
}

export function createLeaseOwner(): CrossProcessLeaseOwner {
  return {
    hostname: hostname(),
    pid: process.pid,
    startedAt: new Date().toISOString(),
    token: randomUUID(),
  };
}

function isOwner(value: unknown): value is CrossProcessLeaseOwner {
  return isMatchesRecordSchema(value, {
    hostname: isString,
    pid: isPositiveInteger,
    startedAt: isString,
    token: isNonEmptyString,
  });
}

function throwOwnerReadError(error: unknown, holderPath: string): never {
  if (hasCode(error, 'ENOENT')) throw error;
  throw new CrossProcessLeaseCorruptError(
    `Cross-process lease owner is corrupt at ${holderPath}: ${String(error)}`,
  );
}

async function readOwnerText(file: string): Promise<string> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readFile(file, 'utf8');
    } catch (error) {
      const delayMs = OWNER_READ_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined || !isRetryableHolderAccessError(error))
        throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

async function readOwner(holderPath: string): Promise<HolderRecord | null> {
  try {
    const names = await readdir(holderPath);
    return names.length === 0 ? null : await readOwnerRecord(holderPath, names);
  } catch (error) {
    return throwOwnerReadError(error, holderPath);
  }
}

async function readOwnerRecord(
  holderPath: string,
  names: string[],
): Promise<HolderRecord> {
  if (names.length !== 1) throw new Error('ambiguous owner record');
  const fileName = names[0]!;
  const value: unknown = JSON.parse(
    await readOwnerText(path.join(holderPath, fileName)),
  );
  if (!isOwner(value)) throw new Error('invalid owner shape');
  assertOwnerFileName(fileName, value);
  return { fileName, owner: value };
}

function assertOwnerFileName(
  fileName: string,
  owner: CrossProcessLeaseOwner,
): void {
  // Legacy records can be retired, but are never published by this protocol.
  if (fileName === 'owner.json') return;
  if (fileName === ownerFileName(owner)) return;
  throw new Error('owner token does not match its record path');
}

function isLocalProcessSignalResult(error: unknown): boolean {
  if (hasCode(error, 'ESRCH')) return false;
  if (hasCode(error, 'EPERM')) return true;
  throw error;
}

function isLocalProcessAlive(owner: CrossProcessLeaseOwner): boolean | null {
  return owner.hostname === hostname() ? isLocalPidAlive(owner.pid) : null;
}

export function isLocalPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isLocalProcessSignalResult(error);
  }
}

async function readPresentOwner(
  holderPath: string,
): Promise<HolderRecord | null> {
  try {
    return await readOwner(holderPath);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return null;
    throw error;
  }
}

export async function isRemoveDeadHolder(holderPath: string): Promise<boolean> {
  const record = await readPresentOwner(holderPath);
  return record === null
    ? isRemoveEmptyHolder(holderPath)
    : isLocalProcessAlive(record.owner) === false &&
        isRemoveHolderRecord(holderPath, record.fileName);
}

const retryableHolderAccessCodes = new Set(['EACCES', 'EBUSY', 'EPERM']);

function isRetryableHolderAccessError(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    retryableHolderAccessCodes.has(String(error.code))
  );
}

function isDefiniteHolderCollision(error: unknown): boolean {
  // These errors already prove that rename collided with another holder.
  // That holder may finish before the follow-up read, so its continued
  // existence cannot be required to retry the acquisition.
  return hasCode(error, 'EEXIST') || hasCode(error, 'ENOTEMPTY');
}

async function isHolderSlotPresent(holderPath: string): Promise<boolean> {
  try {
    // An empty directory can still block rename during release on Windows.
    await readOwner(holderPath);
    return true;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return false;
    throw error;
  }
}

async function isPublishCandidate(
  candidatePath: string,
  holderPath: string,
): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(candidatePath, holderPath);
      return true;
    } catch (error) {
      if (isDefiniteHolderCollision(error)) return false;
      if (!isRetryableHolderAccessError(error)) throw error;
      if (await isHolderSlotPresent(holderPath)) return false;
      // A Windows contender can release before inspection. Probe once with
      // the same intact candidate so a persistent permission error escapes.
      if (attempt > 0) throw error;
    }
  }
}

export async function isPublishHolder(options: {
  holderPath: string;
  owner: CrossProcessLeaseOwner;
  rootPath: string;
}): Promise<boolean> {
  const candidatePath = path.join(
    options.rootPath,
    `.candidate-${options.owner.token}`,
  );
  await mkdir(candidatePath, { recursive: false });
  let isPublished = false;
  try {
    await writeFile(
      path.join(candidatePath, ownerFileName(options.owner)),
      `${JSON.stringify(options.owner, null, 2)}\n`,
      { flag: 'wx' },
    );
    isPublished = await isPublishCandidate(candidatePath, options.holderPath);
    return isPublished;
  } finally {
    if (!isPublished) await rm(candidatePath, { force: true, recursive: true });
  }
}

export async function releaseOwnedHolder(
  holderPath: string,
  owner: CrossProcessLeaseOwner,
): Promise<void> {
  const current = await readOwner(holderPath);
  if (current?.owner.token !== owner.token) {
    throw new CrossProcessLeaseCorruptError(
      `Cross-process lease ownership changed before release: ${holderPath}.`,
    );
  }
  await isRemoveHolderRecord(holderPath, current.fileName);
}

async function isRemoveHolderRecord(
  holderPath: string,
  fileName: string,
): Promise<boolean> {
  try {
    await unlink(path.join(holderPath, fileName));
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
  return isRemoveEmptyHolder(holderPath);
}

async function isRemoveEmptyHolder(holderPath: string): Promise<boolean> {
  // Another publisher may have replaced the empty slot. Never recursively
  // remove it: the new holder's token record makes rmdir fail harmlessly.
  try {
    await rmdir(holderPath);
    return true;
  } catch (error) {
    return isHandleHolderRemovalError(error);
  }
}

function isHandleHolderRemovalError(error: unknown): boolean {
  if (hasCode(error, 'ENOENT')) return true;
  if (isNonEmptyHolderError(error)) return false;
  throw error;
}

function isNonEmptyHolderError(error: unknown): boolean {
  return hasCode(error, 'ENOTEMPTY') || hasCode(error, 'EEXIST');
}
