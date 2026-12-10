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
    if (process.platform === 'win32' && process.env.SystemRoot !== undefined) {
      const registry = execFileSync(
        path.join(process.env.SystemRoot, 'System32', 'reg.exe'),
        [
          'query',
          String.raw`HKLM\SOFTWARE\Microsoft\Cryptography`,
          '/v',
          'MachineGuid',
        ],
        { encoding: 'utf8', timeout: 1000, windowsHide: true },
      );
      return /MachineGuid\s+REG_SZ\s+([\da-f-]+)/i.exec(registry)?.[1] ?? null;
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

function removeLeaseHolder(slot: string, ownerFile?: string): void {
  if (ownerFile !== undefined) {
    try {
      unlinkSync(path.join(slot, ownerFile));
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
    }
  }
  try {
    rmdirSync(slot);
  } catch (error) {
    if (!hasCode(error, 'ENOENT', 'ENOTEMPTY', 'EEXIST')) throw error;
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
    const deadline = performance.now() + 5000;
    let ambiguousRenameError: unknown;
    do {
      const retired = retiredWriterFile(scope, slot);
      if (retired !== undefined) removeLeaseHolder(slot, retired ?? undefined);
      try {
        renameSync(stage, slot);
      } catch (error) {
        // Windows can report EPERM for a competing writer that has already
        // released the slot by the time we can inspect it.
        if (hasCode(error, 'ENOTEMPTY', 'EEXIST'))
          ambiguousRenameError = undefined;
        else if (hasCode(error, 'EACCES', 'EPERM', 'EBUSY'))
          ambiguousRenameError = error;
        else throw error;
        Atomics.wait(waitSlot, 0, 0, 10);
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
      ambiguousRenameError ??
      new Error('Timed out acquiring the private evidence writer.')
    );
  } finally {
    removeLeaseHolder(isPublished ? slot : stage, ownerFile);
  }
}
