import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statfsSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import path from 'pathe';
import { isRecord } from '../../utils/validation/record-schema';

interface ProcessOwner {
  readonly host: string | null;
  readonly pid: number;
  readonly token: string;
}

export interface SpoolDomain {
  readonly root: string;
  readonly identity: string;
  readonly blockBytes: number;
}

export const privateFileOptions = { flag: 'wx', mode: 0o600 } as const;
export const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const tokenPattern = new RegExp(`^${uuid}$`);
const uid = process.getuid?.();
const waitSlot = new Int32Array(new SharedArrayBuffer(4));
const runtime: { domain?: SpoolDomain; owner?: ProcessOwner } = {};

export function hasCode(error: unknown, ...codes: string[]): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    codes.includes(String(error.code))
  );
}

function bootIdentity(): string | null {
  try {
    if (process.platform === 'linux') {
      const boot = readFileSync(
        '/proc/sys/kernel/random/boot_id',
        'utf8',
      ).trim();
      return tokenPattern.test(boot)
        ? `${boot}:${readlinkSync('/proc/self/ns/pid')}`
        : null;
    }
    if (process.platform === 'darwin') {
      const boot = execFileSync(
        '/usr/sbin/sysctl',
        ['-n', 'kern.bootsessionuuid'],
        {
          encoding: 'utf8',
          timeout: 1000,
        },
      )
        .trim()
        .toLowerCase();
      return tokenPattern.test(boot) ? boot : null;
    }
    if (process.platform === 'win32') {
      const systemRoot =
        process.env.SystemRoot ??
        Object.entries(process.env).find(
          ([key]) => key.toUpperCase() === 'SYSTEMROOT',
        )?.[1];
      if (systemRoot !== undefined) {
        const registry = execFileSync(
          path.join(systemRoot, 'System32', 'reg.exe'),
          [
            'query',
            String.raw`HKLM\SOFTWARE\Microsoft\Cryptography`,
            '/v',
            'MachineGuid',
          ],
          { encoding: 'utf8', timeout: 1000, windowsHide: true },
        );
        return (
          /MachineGuid\s+REG_SZ\s+([\da-f-]+)/i.exec(registry)?.[1] ?? null
        );
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function currentSpoolOwner(): ProcessOwner {
  if (runtime.owner !== undefined) return runtime.owner;
  const boot = bootIdentity();
  runtime.owner = {
    host: boot === null ? null : `${hostname()}:${boot}`,
    pid: process.pid,
    token: randomUUID(),
  };
  return runtime.owner;
}

export function isProcessOwner(value: unknown): value is ProcessOwner {
  return (
    isRecord(value) &&
    (value.host === null ||
      (typeof value.host === 'string' && value.host.length > 0)) &&
    typeof value.pid === 'number' &&
    Number.isSafeInteger(value.pid) &&
    value.pid > 0 &&
    value.pid <= 0x7f_ff_ff_ff &&
    typeof value.token === 'string' &&
    tokenPattern.test(value.token)
  );
}

export function isDeadOwner(owner: ProcessOwner): boolean {
  if (
    owner.host === null ||
    owner.host !== currentSpoolOwner().host ||
    owner.pid === process.pid
  )
    return false;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (error) {
    return hasCode(error, 'ESRCH');
  }
}

export function physicalIdentity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function isPrivate(stat: BigIntStats): boolean {
  return (
    uid === undefined ||
    (stat.uid === BigInt(uid) && (stat.mode & 0o077n) === 0n)
  );
}

export function privateDirectoryIdentity(directory: string): string {
  const stat = lstatSync(directory, { bigint: true });
  if (!stat.isDirectory() || !isPrivate(stat) || stat.ino === 0n)
    throw new Error(`Invalid private evidence directory at ${directory}.`);
  return physicalIdentity(stat);
}

export function spoolDomain(): SpoolDomain {
  if (runtime.domain !== undefined) return runtime.domain;
  const root = path.join(
    realpathSync(tmpdir()),
    `limina-evidence-v1-${uid ?? 'user'}`,
  );
  try {
    mkdirSync(root, { mode: 0o700 });
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) throw error;
  }
  const identity = privateDirectoryIdentity(root);
  const blockBytes = Math.max(4096, statfsSync(root).bsize);
  runtime.domain = { root, identity, blockBytes };
  return runtime.domain;
}

export function privateFileStat(file: string): BigIntStats {
  const entry = lstatSync(file, { bigint: true });
  if (!entry.isFile() || entry.nlink !== 1n || !isPrivate(entry))
    throw new Error(`Invalid private evidence file at ${file}.`);
  return entry;
}

export function withPrivateFile<T>(
  file: string,
  use: (descriptor: number, stat: BigIntStats) => T,
): T {
  const entry = privateFileStat(file);
  const descriptor = openSync(
    file,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = fstatSync(descriptor, { bigint: true });
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      physicalIdentity(entry) !== physicalIdentity(stat)
    )
      throw new Error(`Private evidence file changed before read at ${file}.`);
    return use(descriptor, stat);
  } finally {
    closeSync(descriptor);
  }
}

export function readExactly(descriptor: number, bytes: Buffer): void {
  for (let offset = 0; offset < bytes.length; ) {
    const count = readSync(
      descriptor,
      bytes,
      offset,
      bytes.length - offset,
      null,
    );
    if (count === 0) throw new Error('Private evidence file was truncated.');
    offset += count;
  }
}

export function readSmallFile(file: string): string {
  return withPrivateFile(file, (descriptor, stat) => {
    if (stat.size > 4096n)
      throw new Error(`Invalid private evidence record at ${file}.`);
    const bytes = Buffer.allocUnsafe(Number(stat.size));
    readExactly(descriptor, bytes);
    return bytes.toString('utf8');
  });
}

export function hashFile(descriptor: number, byteLength: number): string {
  const hash = createHash('sha256');
  const scratch = Buffer.allocUnsafe(Math.min(byteLength, 64 * 1024));
  for (let remaining = byteLength; remaining > 0; ) {
    const bytes = scratch.subarray(0, Math.min(remaining, scratch.length));
    readExactly(descriptor, bytes);
    hash.update(bytes);
    remaining -= bytes.length;
  }
  return hash.digest('hex');
}

const leaseWaitTimeoutMs = 5000;
const leaseStagingCleanupTimeoutMs = 500;
const leaseRetryDelayMs = 10;

type LeaseDirectoryState =
  | { readonly kind: 'missing' }
  | { readonly kind: 'present'; readonly identity: string }
  | { readonly kind: 'retryable'; readonly error: unknown };

function isRetryableLeaseError(error: unknown): boolean {
  return hasCode(error, 'EACCES', 'EPERM', 'EBUSY');
}

function inspectLeaseDirectory(directory: string): LeaseDirectoryState {
  try {
    return {
      kind: 'present',
      identity: physicalIdentity(lstatSync(directory, { bigint: true })),
    };
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return { kind: 'missing' };
    if (isRetryableLeaseError(error)) return { kind: 'retryable', error };
    throw error;
  }
}

function checkLeaseDirectoryOwnership(
  directory: string,
  expectedIdentity: string,
): { readonly isGoneOrReplaced: boolean; readonly retryError?: unknown } {
  const state = inspectLeaseDirectory(directory);
  if (state.kind === 'missing') return { isGoneOrReplaced: true };
  return state.kind === 'present'
    ? { isGoneOrReplaced: state.identity !== expectedIdentity }
    : { isGoneOrReplaced: false, retryError: state.error };
}

function hasForeignLeaseEntry(directory: string, ownerFile: string): boolean {
  try {
    return readdirSync(directory).some((file) => file !== ownerFile);
  } catch (error) {
    if (hasCode(error, 'ENOENT') || isRetryableLeaseError(error)) return false;
    throw error;
  }
}

function removeRetiredLeaseHolder(slot: string, ownerFile?: string): unknown {
  if (ownerFile !== undefined) {
    try {
      unlinkSync(path.join(slot, ownerFile));
    } catch (error) {
      if (isRetryableLeaseError(error)) return error;
      if (!hasCode(error, 'ENOENT')) throw error;
    }
  }
  try {
    rmdirSync(slot);
    return undefined;
  } catch (error) {
    if (hasCode(error, 'ENOENT', 'ENOTEMPTY', 'EEXIST')) return undefined;
    if (isRetryableLeaseError(error)) return error;
    throw error;
  }
}

function waitForOwnedLeaseDirectory(
  directory: string,
  expectedIdentity: string,
  deadline: number,
): 'proceed' | 'done' | 'retry' {
  const ownership = checkLeaseDirectoryOwnership(directory, expectedIdentity);
  if (ownership.isGoneOrReplaced) return 'done';
  if (ownership.retryError === undefined) return 'proceed';
  if (performance.now() >= deadline) throw ownership.retryError;
  Atomics.wait(waitSlot, 0, 0, leaseRetryDelayMs);
  return 'retry';
}

function unlinkOwnedLeaseFile(
  directory: string,
  ownerFile: string,
  expectedIdentity: string,
  deadline: number,
): 'remove-directory' | 'done' {
  const file = path.join(directory, ownerFile);
  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 0) {
      const state = waitForOwnedLeaseDirectory(
        directory,
        expectedIdentity,
        deadline,
      );
      if (state === 'done') return 'done';
      if (state === 'retry') continue;
    }
    try {
      unlinkSync(file);
      return 'remove-directory';
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return 'remove-directory';
      if (!isRetryableLeaseError(error)) throw error;
      if (
        checkLeaseDirectoryOwnership(directory, expectedIdentity)
          .isGoneOrReplaced
      )
        return 'done';
      if (performance.now() >= deadline) throw error;
      Atomics.wait(waitSlot, 0, 0, leaseRetryDelayMs);
    }
  }
}

function releaseLeaseHolder(
  directory: string,
  ownerFile: string,
  expectedIdentity: string,
  timeoutMs = leaseWaitTimeoutMs,
): void {
  const deadline = performance.now() + timeoutMs;
  if (
    unlinkOwnedLeaseFile(directory, ownerFile, expectedIdentity, deadline) ===
    'done'
  )
    return;
  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 0) {
      const state = waitForOwnedLeaseDirectory(
        directory,
        expectedIdentity,
        deadline,
      );
      if (state === 'done') return;
      if (state === 'retry') continue;
    }
    try {
      rmdirSync(directory);
      return;
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return;
      if (hasCode(error, 'ENOTEMPTY', 'EEXIST')) {
        const ownership = checkLeaseDirectoryOwnership(
          directory,
          expectedIdentity,
        );
        if (
          ownership.isGoneOrReplaced ||
          (ownership.retryError === undefined &&
            hasForeignLeaseEntry(directory, ownerFile)) ||
          performance.now() >= deadline
        )
          return;
        Atomics.wait(waitSlot, 0, 0, leaseRetryDelayMs);
        continue;
      }
      if (!isRetryableLeaseError(error)) throw error;
      if (
        checkLeaseDirectoryOwnership(directory, expectedIdentity)
          .isGoneOrReplaced
      )
        return;
      if (performance.now() >= deadline) throw error;
      Atomics.wait(waitSlot, 0, 0, leaseRetryDelayMs);
    }
  }
}

function retiredWriterFile(
  scope: SpoolDomain,
  slot: string,
): string | null | undefined {
  try {
    privateDirectoryIdentity(slot);
    const files = readdirSync(slot);
    if (files.length === 0) return null;
    if (files.length !== 1) return undefined;
    const ownerFile = files[0]!;
    const owner: unknown = JSON.parse(
      readSmallFile(path.join(slot, ownerFile)),
    );
    if (
      isRecord(owner) &&
      owner.domain === scope.identity &&
      isProcessOwner(owner) &&
      ownerFile === `owner-${owner.token}` &&
      isDeadOwner(owner)
    )
      return ownerFile;
  } catch {
    return undefined;
  }
  return undefined;
}

export function withSpoolWriter<T>(scope: SpoolDomain, use: () => T): T {
  if (privateDirectoryIdentity(scope.root) !== scope.identity)
    throw new Error('Private evidence domain was replaced.');
  const slot = path.join(scope.root, 'writer');
  const owner = {
    ...currentSpoolOwner(),
    token: randomUUID(),
    domain: scope.identity,
  };
  const ownerFile = `owner-${owner.token}`;
  const stage = mkdtempSync(path.join(scope.root, '.lease-'));
  const writerIdentity = privateDirectoryIdentity(stage);
  let isPublished = false;
  try {
    writeFileSync(
      path.join(stage, ownerFile),
      JSON.stringify(owner),
      privateFileOptions,
    );
    const deadline = performance.now() + leaseWaitTimeoutMs;
    let ambiguousError: unknown;
    do {
      const retired = retiredWriterFile(scope, slot);
      if (retired !== undefined) {
        // Windows can report EPERM/EBUSY when retiring an empty or dead slot
        // concurrently with its releaser or another contender.
        const retryError = removeRetiredLeaseHolder(slot, retired ?? undefined);
        if (retryError !== undefined) {
          ambiguousError = retryError;
          Atomics.wait(waitSlot, 0, 0, leaseRetryDelayMs);
          continue;
        }
      }
      try {
        renameSync(stage, slot);
      } catch (error) {
        // Windows can report EPERM for a competing writer that has already
        // released the slot by the time we can inspect it.
        if (hasCode(error, 'ENOTEMPTY', 'EEXIST')) ambiguousError = undefined;
        else if (isRetryableLeaseError(error)) ambiguousError = error;
        else throw error;
        Atomics.wait(waitSlot, 0, 0, leaseRetryDelayMs);
        continue;
      }
      isPublished = true;
      if (
        privateDirectoryIdentity(scope.root) !== scope.identity ||
        privateDirectoryIdentity(slot) !== writerIdentity
      )
        throw new Error('Private evidence writer identity changed.');
      return use();
    } while (performance.now() < deadline);
    throw (
      ambiguousError ??
      new Error('Timed out acquiring the private evidence writer.')
    );
  } finally {
    if (isPublished) {
      releaseLeaseHolder(slot, ownerFile, writerIdentity);
    } else {
      try {
        releaseLeaseHolder(
          stage,
          ownerFile,
          writerIdentity,
          leaseStagingCleanupTimeoutMs,
        );
      } catch {
        // Acquisition already failed; keep its error if staging cleanup fails.
      }
    }
  }
}
