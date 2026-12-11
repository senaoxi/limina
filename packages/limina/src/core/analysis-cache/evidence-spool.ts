import {
  EVIDENCE_DISK_BYTES,
  EvidenceBudgetError,
} from '#utils/evidence-budget';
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

interface StoredShard {
  readonly archive: SpoolArchive;
  readonly file: string;
  readonly identity: string;
  readonly digest: string;
  readonly byteLength: number;
}

function digestBytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export class EvidenceSpool {
  readonly #stored = new Map<string, StoredShard>();
  #archive: SpoolArchive | undefined;
  #closed = false;
  #borrowers = 0;

  #closeIfDrained(): void {
    if (!this.#closed || this.#borrowers !== 0 || this.#archive === undefined)
      return;
    closeSpoolArchive(this.#archive);
    this.#archive = undefined;
  }

  #issue({
    archive,
    file,
    identity,
    digest,
    byteLength,
  }: StoredShard): EvidenceShard {
    let borrowers = 0;
    const verifyOrRead = <T>(
      read: (descriptor: number) => { digest: string; value: T },
    ): T => {
      if (borrowers === 0 && this.#closed)
        throw new Error('Private evidence shard is closed.');
      assertSpoolArchive(archive);
      return withPrivateFile(file, (descriptor, stat) => {
        if (
          physicalIdentity(stat) !== identity ||
          stat.size !== BigInt(byteLength)
        )
          throw new Error('Private evidence shard identity or length changed.');
        const result = read(descriptor);
        if (
          result.digest !== digest ||
          fstatSync(descriptor, { bigint: true }).size !== stat.size
        )
          throw new Error('Private evidence shard digest changed.');
        return result.value;
      });
    };
    return Object.freeze({
      byteLength,
      read: () =>
        verifyOrRead((descriptor) => {
          const value = Buffer.allocUnsafe(byteLength);
          readExactly(descriptor, value);
          return { digest: digestBytes(value), value };
        }),
      verify: () =>
        verifyOrRead((descriptor) => ({
          digest: hashFile(descriptor, byteLength),
          value: undefined,
        })),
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

  write(bytes: Buffer): EvidenceShard {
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
    this.#stored.clear();
    this.#closeIfDrained();
  }
}
