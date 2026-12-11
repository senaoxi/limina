import {
  EVIDENCE_DISK_BYTES,
  EvidenceBudgetError,
  reserveEvidenceBytes,
} from '#utils/evidence-budget';
import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'pathe';
import { isRecord } from '../../utils/validation/record-schema';
import {
  currentSpoolOwner,
  hasCode,
  hashFile,
  isDeadOwner,
  isProcessOwner,
  physicalIdentity,
  privateDirectoryIdentity,
  privateFileOptions,
  privateFileStat,
  readSmallFile,
  type SpoolDomain,
  spoolDomain,
  uuid,
  withPrivateFile,
  withSpoolWriter,
} from './evidence-spool-io';

interface ArchiveRegistration {
  readonly name: string;
  readonly domainIdentity: string;
  readonly identity: string;
  readonly owner: ReturnType<typeof currentSpoolOwner>;
}

export interface SpoolArchive {
  readonly directory: string;
  readonly scope: SpoolDomain;
  readonly registration: ArchiveRegistration;
  readonly reservation: ReturnType<typeof reserveEvidenceBytes>;
  readonly files: Map<string, string>;
  allocatedBytes: number;
  reservedBytes: number;
}

const allocationStep = 4 * 1024 ** 2;
const archivePattern = new RegExp(`^spool-${uuid}$`);
const shardPattern = new RegExp(
  String.raw`^shard-${uuid}-([0-9a-f]{64})\.bin$`,
);

function registrationPath(scope: SpoolDomain, name: string): string {
  return path.join(scope.root, `${name}.owner`);
}

function ownerMarker(registration: ArchiveRegistration): string {
  return `owner-${registration.owner.token}.json`;
}

function readRegistration(
  scope: SpoolDomain,
  name: string,
): ArchiveRegistration {
  const value: unknown = JSON.parse(
    readSmallFile(registrationPath(scope, name)),
  );
  if (
    !isRecord(value) ||
    value.name !== name ||
    value.domainIdentity !== scope.identity ||
    typeof value.identity !== 'string' ||
    !isProcessOwner(value.owner)
  )
    throw new Error('Invalid private evidence archive registration.');
  return {
    name,
    domainIdentity: value.domainIdentity,
    identity: value.identity,
    owner: value.owner,
  };
}

function assertRegisteredArchive(
  scope: SpoolDomain,
  directory: string,
  registration: ArchiveRegistration,
): void {
  const registered = JSON.stringify(registration);
  if (
    privateDirectoryIdentity(scope.root) !== scope.identity ||
    privateDirectoryIdentity(directory) !== registration.identity ||
    readSmallFile(registrationPath(scope, registration.name)) !== registered ||
    readSmallFile(path.join(directory, ownerMarker(registration))) !==
      registered
  )
    throw new Error('Private evidence archive identity changed.');
}

export function assertSpoolArchive(archive: SpoolArchive): void {
  if (
    privateDirectoryIdentity(archive.scope.root) !== archive.scope.identity ||
    privateDirectoryIdentity(archive.directory) !==
      archive.registration.identity
  )
    throw new Error('Private evidence archive was replaced.');
}

function archiveFiles(
  directory: string,
  registration: ArchiveRegistration,
  shouldVerifyPayloads: boolean,
): Map<string, string> {
  const marker = ownerMarker(registration);
  const files = new Map<string, string>();
  for (const file of readdirSync(directory)) {
    if (file === marker || file === 'quota') continue;
    const digest = shardPattern.exec(file)?.[1];
    if (digest === undefined)
      throw new Error('Unexpected private evidence archive entry.');
    const filePath = path.join(directory, file);
    const stat = privateFileStat(filePath);
    if (stat.size > BigInt(EVIDENCE_DISK_BYTES))
      throw new Error('Private evidence shard exceeds the disk limit.');
    if (shouldVerifyPayloads) {
      const actual = withPrivateFile(filePath, (descriptor, current) => {
        if (
          current.size !== stat.size ||
          physicalIdentity(current) !== physicalIdentity(stat)
        )
          throw new Error(
            'Private evidence shard changed before verification.',
          );
        return hashFile(descriptor, Number(stat.size));
      });
      if (actual !== digest) throw new Error('Corrupt private evidence shard.');
    }
    files.set(file, physicalIdentity(stat));
  }
  readQuota(directory);
  return files;
}

function retireArchive(
  scope: SpoolDomain,
  directory: string,
  registration: ArchiveRegistration,
  removal:
    | { kind: 'disposed'; files: ReadonlyMap<string, string> }
    | { kind: 'dead'; retirement: string | undefined },
): void {
  assertRegisteredArchive(scope, directory, registration);
  const files = archiveFiles(directory, registration, removal.kind === 'dead');
  if (removal.kind === 'disposed') assertSameArchiveFiles(removal.files, files);
  const retirement =
    removal.kind === 'dead' && removal.retirement !== undefined
      ? removal.retirement
      : mkdtempSync(path.join(scope.root, '.retired-'));
  const retirementIdentity = privateDirectoryIdentity(retirement);
  const isolated = path.join(retirement, registration.name);
  if (isolated !== directory) renameSync(directory, isolated);
  if (privateDirectoryIdentity(retirement) !== retirementIdentity)
    throw new Error('Private evidence retirement directory was replaced.');
  assertRegisteredArchive(scope, isolated, registration);
  if (removal.kind === 'dead' && !isDeadOwner(registration.owner))
    throw new Error(
      'Private evidence archive owner is no longer known to be dead.',
    );
  assertSameArchiveFiles(files, archiveFiles(isolated, registration, false));
  for (const file of files.keys()) unlinkSync(path.join(isolated, file));
  unlinkSync(path.join(isolated, 'quota'));
  unlinkSync(path.join(isolated, ownerMarker(registration)));
  rmdirSync(isolated);
  rmdirSync(retirement);
  unlinkSync(registrationPath(scope, registration.name));
}

function assertSameArchiveFiles(
  expected: ReadonlyMap<string, string>,
  actual: ReadonlyMap<string, string>,
): void {
  if (
    actual.size !== expected.size ||
    Array.from(expected).some(
      ([file, identity]) => actual.get(file) !== identity,
    )
  )
    throw new Error('Private evidence archive contents changed.');
}

function reclaimDeadArchives(scope: SpoolDomain): void {
  for (const entry of readdirSync(scope.root)) {
    try {
      const entryPath = path.join(scope.root, entry);
      if (archivePattern.test(entry))
        reclaimDeadArchive(scope, entryPath, entry);
      if (entry.startsWith('.retired-')) {
        privateDirectoryIdentity(entryPath);
        const names = readdirSync(entryPath);
        if (names.length === 1 && archivePattern.test(names[0]!))
          reclaimDeadArchive(
            scope,
            path.join(entryPath, names[0]!),
            names[0]!,
            entryPath,
          );
      }
    } catch {
      continue;
    }
  }
}

function reclaimDeadArchive(
  scope: SpoolDomain,
  directory: string,
  name: string,
  retirement?: string,
): void {
  const registration = readRegistration(scope, name);
  if (isDeadOwner(registration.owner))
    retireArchive(scope, directory, registration, { kind: 'dead', retirement });
}

function readQuota(directory: string): number {
  const value = readSmallFile(path.join(directory, 'quota'));
  const bytes = Number(value);
  if (
    !Number.isSafeInteger(bytes) ||
    bytes <= 0 ||
    bytes > EVIDENCE_DISK_BYTES ||
    String(bytes) !== value
  )
    throw new Error('Invalid private evidence disk reservation.');
  return bytes;
}

function treeBytes(root: string, blockBytes: number): number {
  const pending = [root];
  let bytes = 0;
  while (pending.length > 0) {
    const entry = pending.pop()!;
    const stat = lstatSync(entry, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) continue;
    const size = Math.max(Number(stat.size), Number(stat.blocks) * 512);
    bytes += chargeBytes(size, blockBytes);
    if (stat.isDirectory()) {
      try {
        pending.push(
          ...readdirSync(entry).map((name) => path.join(entry, name)),
        );
      } catch (error) {
        if (!hasCode(error, 'ENOENT')) throw error;
      }
    }
  }
  return bytes;
}

function accountedBytes(scope: SpoolDomain, exclude?: string): number {
  let total = 64 * scope.blockBytes;
  for (const name of readdirSync(scope.root)) {
    if (name === exclude) continue;
    const entry = path.join(scope.root, name);
    if (archivePattern.test(name)) {
      try {
        const registration = readRegistration(scope, name);
        assertRegisteredArchive(scope, entry, registration);
        total += readQuota(entry);
        continue;
      } catch {
        total += treeBytes(entry, scope.blockBytes);
      }
      continue;
    }
    total += treeBytes(entry, scope.blockBytes);
  }
  return total;
}

function chargeBytes(bytes: number, blockBytes: number): number {
  return Math.ceil(bytes / blockBytes) * blockBytes + blockBytes;
}

function availableBytes(
  scope: SpoolDomain,
  required: number,
  exclude?: string,
): number {
  let free = EVIDENCE_DISK_BYTES - accountedBytes(scope, exclude);
  if (exclude !== undefined && required > free) {
    reclaimDeadArchives(scope);
    free = EVIDENCE_DISK_BYTES - accountedBytes(scope, exclude);
  }
  if (required > free)
    throw new EvidenceBudgetError('disk', required, Math.max(0, free));
  return Math.min(free, Math.ceil(required / allocationStep) * allocationStep);
}

function publishArchive(scope: SpoolDomain, required: number): SpoolArchive {
  const name = `spool-${randomUUID()}`;
  const allocatedBytes = 16 * scope.blockBytes;
  const reservedBytes = availableBytes(scope, allocatedBytes + required);
  const reservation = reserveEvidenceBytes('disk', reservedBytes);
  try {
    const stage = path.join(scope.root, `.staging-${name}`);
    const directory = path.join(scope.root, name);
    const publishedOwner = registrationPath(scope, name);
    const owner = currentSpoolOwner();
    writeFileSync(
      publishedOwner,
      JSON.stringify({ name, domainIdentity: scope.identity, owner }),
      privateFileOptions,
    );
    mkdirSync(stage, { mode: 0o700 });
    const registration = {
      name,
      domainIdentity: scope.identity,
      identity: privateDirectoryIdentity(stage),
      owner,
    };
    const ownerBytes = JSON.stringify(registration);
    writeFileSync(
      path.join(stage, ownerMarker(registration)),
      ownerBytes,
      privateFileOptions,
    );
    writeFileSync(
      path.join(stage, 'quota'),
      String(reservedBytes),
      privateFileOptions,
    );
    const boundOwner = path.join(stage, 'registration');
    writeFileSync(boundOwner, ownerBytes, privateFileOptions);
    renameSync(boundOwner, publishedOwner);
    renameSync(stage, directory);
    return {
      scope,
      directory,
      registration,
      reservation,
      files: new Map(),
      allocatedBytes,
      reservedBytes,
    };
  } catch (error) {
    reservation.release();
    throw error;
  }
}

export function reserveSpoolBytes(
  current: SpoolArchive | undefined,
  byteLength: number,
): SpoolArchive {
  const scope = current?.scope ?? spoolDomain();
  const additional = chargeBytes(byteLength, scope.blockBytes);
  if (current === undefined) {
    return withSpoolWriter(scope, () => {
      reclaimDeadArchives(scope);
      const archive = publishArchive(scope, additional);
      archive.allocatedBytes += additional;
      return archive;
    });
  }
  const required = current.allocatedBytes + additional;
  if (required > current.reservedBytes) {
    withSpoolWriter(scope, () => {
      assertRegisteredArchive(scope, current.directory, current.registration);
      if (readQuota(current.directory) !== current.reservedBytes)
        throw new Error('Private evidence disk reservation changed.');
      const reservedBytes = availableBytes(
        scope,
        required,
        current.registration.name,
      );
      current.reservation.resize(reservedBytes);
      const next = path.join(current.directory, `quota-${randomUUID()}`);
      try {
        writeFileSync(next, String(reservedBytes), privateFileOptions);
        renameSync(next, path.join(current.directory, 'quota'));
        current.reservedBytes = reservedBytes;
      } catch (error) {
        current.reservation.resize(current.reservedBytes);
        throw error;
      }
    });
  }
  current.allocatedBytes = required;
  return current;
}

export function closeSpoolArchive(archive: SpoolArchive): void {
  withSpoolWriter(archive.scope, () => {
    retireArchive(archive.scope, archive.directory, archive.registration, {
      kind: 'disposed',
      files: archive.files,
    });
    archive.reservation.release();
  });
}
