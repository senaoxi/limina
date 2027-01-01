import type { DetachedCachePublicationPayload } from '../preflight/analysis-cache-store';

const chunkBytes = 4 * 1024 * 1024;
const maxBlocks = 128;

export interface PublicationRead {
  readonly snapshotId: string;
  readonly digests: readonly string[];
  readonly offset: number;
}

// Only the foreground can publish. A superseded writer will never need the
// bytes. Preserve index order so each read can release the preceding page.
export function publicationForTransfer(
  publication: DetachedCachePublicationPayload | undefined,
): DetachedCachePublicationPayload | undefined {
  if (publication?.kind !== 'write') return publication;
  let size = 0;
  for (const block of publication.blocks.values()) size += block.byteLength;
  if (size <= chunkBytes) return publication;
  const batches: string[][] = [];
  let current: string[] = [];
  size = 0;
  for (const { digest, bytes } of publication.index.storage.blocks) {
    if (!publication.blocks.has(digest)) continue;
    if (current.length === maxBlocks || size + bytes > chunkBytes) {
      current = [];
      size = 0;
    }
    if (current.length === 0) batches.push(current);
    current.push(digest);
    size += bytes;
  }
  return { ...publication, blocks: new Map(), deferred: batches };
}

export function publicationChunk(
  publication: DetachedCachePublicationPayload | undefined,
  { digests, offset }: PublicationRead,
): readonly Uint8Array[] {
  if (
    publication?.kind !== 'write' ||
    !Array.isArray(digests) ||
    digests.length > maxBlocks ||
    digests.length === 0 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    (offset !== 0 && digests.length !== 1)
  )
    throw new Error('Unavailable daemon publication.');
  let remaining = chunkBytes;
  return digests.map((digest) => {
    const bytes = publication.blocks.get(digest);
    if (
      !bytes ||
      offset >= bytes.byteLength ||
      (bytes.byteLength > remaining && digests.length > 1)
    )
      throw new Error('Unavailable daemon publication block.');
    remaining -= bytes.byteLength;
    return bytes.subarray(offset, offset + chunkBytes);
  });
}

type ReadPage = (request: PublicationRead) => Promise<readonly Uint8Array[]>;

export function publicationReader(
  snapshotId: string,
  batches: readonly (readonly string[])[],
  read: ReadPage,
): (digest: string, size: number) => Promise<Buffer> {
  const groups = new Map<string, readonly string[]>();
  for (const batch of batches) for (const key of batch) groups.set(key, batch);
  type Page = Map<string, Uint8Array>;
  const pending = new Map<readonly string[], Promise<Page>>();
  let latestPage: Page = new Map();

  async function readPage(digests: readonly string[]): Promise<Page> {
    const page: Page = new Map();
    latestPage = page;
    const chunks = await read({ snapshotId, digests, offset: 0 });
    if (chunks.length !== digests.length)
      throw new Error('Incomplete daemon publication.');
    for (const [index, key] of digests.entries()) page.set(key, chunks[index]!);
    return page;
  }

  async function loadPage(digests: readonly string[]): Promise<Page> {
    const existing = pending.get(digests);
    if (existing) return existing;
    const request = readPage(digests);
    pending.set(digests, request);
    try {
      return await request;
    } finally {
      pending.delete(digests);
    }
  }

  return async (digest, size) => {
    const digests = groups.get(digest);
    if (!digests) throw new Error('Missing staged publication block.');
    if (size > chunkBytes) {
      const data = Buffer.allocUnsafe(size);
      for (let offset = 0; offset < size; offset += chunkBytes) {
        const [chunk] = await read({ snapshotId, digests: [digest], offset });
        if (chunk?.byteLength !== Math.min(chunkBytes, size - offset))
          throw new Error('Invalid daemon publication block length.');
        data.set(chunk, offset);
      }
      return data;
    }
    const bytes =
      latestPage.get(digest) ?? (await loadPage(digests)).get(digest)!;
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  };
}
