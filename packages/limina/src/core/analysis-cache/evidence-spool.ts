import {
  EVIDENCE_DISK_BYTES,
  EvidenceBudgetError,
  reserveSpoolMemoryBytes,
} from '#utils/evidence-budget';
import { residentAnalysis } from '#utils/resident-analysis';
import { createHash, randomUUID } from 'node:crypto';
import { fstatSync, lstatSync, writeFileSync } from 'node:fs';
import path from 'pathe';
import {
  assertSpoolArchive,
  closeSpoolArchive,
  reserveSpoolBytes,
  type SpoolArchive,
} from './evidence-spool-domain';
import {
  hashFile,
  physicalIdentity,
  privateFileOptions,
  readExactly,
  withPrivateFile,
} from './evidence-spool-io';

export interface EvidenceShard {
  readonly byteLength: number;
  read(): Buffer;
  verify(): void;
  borrow(): () => void;
}

interface FileShard {
  readonly archive: SpoolArchive;
  readonly file: string;
  readonly identity: string;
  readonly digest: string;
  readonly byteLength: number;
}

interface BufferedShard {
  readonly byteLength: number;
  readonly digest: string;
  readonly release: () => void;
  bytes: Buffer | undefined;
}

type StoredShard = FileShard | BufferedShard;

function digestBytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function accessFile(
  { archive, file, identity, digest, byteLength }: FileShard,
  shouldRead: boolean,
): Buffer | undefined {
  assertSpoolArchive(archive);
  return withPrivateFile(file, (descriptor, stat) => {
    if (physicalIdentity(stat) !== identity || stat.size !== BigInt(byteLength))
      throw new Error('Private evidence shard identity or length changed.');
    const value = shouldRead ? Buffer.allocUnsafe(byteLength) : undefined;
    if (value) readExactly(descriptor, value);
    const actual = value
      ? digestBytes(value)
      : hashFile(descriptor, byteLength);
    if (
      actual !== digest ||
      fstatSync(descriptor, { bigint: true }).size !== stat.size
    )
      throw new Error('Private evidence shard digest changed.');
    return value;
  });
}

function bufferShard(
  bytes: Buffer,
  digest: string,
  shouldAllowMemoryBuffer = false,
): BufferedShard | undefined {
  const resident = residentAnalysis();
  const release = resident
    ? resident.reserveTemporaryBytes(bytes.length)
    : shouldAllowMemoryBuffer
      ? reserveSpoolMemoryBytes(bytes.length)
      : undefined;
  if (!release) return undefined;
  try {
    // A pooled slice would pin an uncharged backing store. Keep the private
    // copy unreachable by both the writer and every subsequent reader.
    const owned = Buffer.allocUnsafeSlow(bytes.length);
    bytes.copy(owned);
    return { bytes: owned, digest, byteLength: owned.length, release };
  } catch (error) {
    release();
    throw error;
  }
}

export class EvidenceSpool {
  readonly #stored = new Map<string, StoredShard>();
  #archive: SpoolArchive | undefined;
  #closed = false;
  #borrowers = 0;

  #closeIfDrained(): void {
    if (!this.#closed || this.#borrowers !== 0) return;
    for (const shard of this.#stored.values()) {
      if (!('bytes' in shard)) {
        continue;
      }

      shard.bytes = undefined;
      shard.release();
    }
    this.#stored.clear();
    if (this.#archive === undefined) return;
    closeSpoolArchive(this.#archive);
    this.#archive = undefined;
  }

  #issue(shard: StoredShard): EvidenceShard {
    let borrowers = 0;
    const access = (shouldRead: boolean) => {
      if (borrowers === 0 && this.#closed)
        throw new Error('Private evidence shard is closed.');
      if (!('bytes' in shard)) return accessFile(shard, shouldRead);
      if (!shard.bytes || digestBytes(shard.bytes) !== shard.digest)
        throw new Error('Private evidence shard digest changed.');
      return shouldRead ? Buffer.from(shard.bytes) : undefined;
    };
    return Object.freeze({
      byteLength: shard.byteLength,
      read: () => access(true)!,
      verify: () => {
        access(false);
      },
      borrow: () => {
        if (this.#closed) throw new Error('Private evidence spool is closed.');
        borrowers += 1;
        this.#borrowers += 1;
        let isReleased = false;
        return () => {
          if (isReleased) return;
          isReleased = true;
          borrowers -= 1;
          this.#borrowers -= 1;
          this.#closeIfDrained();
        };
      },
    });
  }

  write(
    bytes: Buffer,
    options?: { readonly allowMemoryBuffer?: boolean },
  ): EvidenceShard {
    if (this.#closed) throw new Error('Private evidence spool is closed.');
    const byteLength = bytes.length;
    if (byteLength >= EVIDENCE_DISK_BYTES)
      throw new EvidenceBudgetError(
        'disk',
        byteLength,
        EVIDENCE_DISK_BYTES - 1,
      );
    const digest = digestBytes(bytes);
    const key = `${byteLength}:${digest}`;
    const existing = this.#stored.get(key);
    if (existing !== undefined) {
      const shard = this.#issue(existing);
      shard.verify();
      return shard;
    }
    const buffered = bufferShard(bytes, digest, options?.allowMemoryBuffer);
    if (buffered) {
      this.#stored.set(key, buffered);
      return this.#issue(buffered);
    }
    const archive = reserveSpoolBytes(this.#archive, byteLength);
    this.#archive = archive;
    assertSpoolArchive(archive);
    const name = `shard-${randomUUID()}-${digest}.bin`;
    const file = path.join(archive.directory, name);
    writeFileSync(file, bytes, privateFileOptions);
    const identity = physicalIdentity(lstatSync(file, { bigint: true }));
    archive.files.set(name, identity);
    const stored = { archive, file, identity, digest, byteLength };
    this.#stored.set(key, stored);
    return this.#issue(stored);
  }

  dispose(): void {
    this.#closed = true;
    this.#closeIfDrained();
  }
}
