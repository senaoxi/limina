import { normalizeAbsolutePath } from '#utils/path';
import { descriptorStamp } from './descriptor-stamp';

type Stamps = ReadonlyMap<string, string | undefined>;
interface SourceIsland {
  readonly descriptorStamps: Stamps;
  readonly sourceCandidates: readonly string[];
}

// Keep the names collected by descriptor discovery in-process. Serializing a
// workspace context must not send every source file to each rule consumer.
const inventories = new WeakMap<Stamps, ReadonlyMap<string, SourceIsland>>();

export function isSourceCandidate(name: string): boolean {
  return /\.(?:[cm]?ts|tsx|vue|astro|svelte)$/u.test(name);
}

export function registerSourceInventory(
  stamps: Stamps,
  islands: readonly (readonly [string, SourceIsland])[],
): void {
  const index = new Map<string, SourceIsland>();
  for (const [root, { descriptorStamps, sourceCandidates }] of islands) {
    index.set(normalizeAbsolutePath(root), {
      descriptorStamps,
      sourceCandidates,
    });
  }
  inventories.set(stamps, index);
}

export function cloneDescriptorStamps(
  stamps: Stamps,
): Map<string, string | undefined> {
  const copy = new Map(stamps);
  const inventory = inventories.get(stamps);
  if (inventory) inventories.set(copy, inventory);
  return copy;
}

export function findSourceInventory(
  stamps: Stamps | undefined,
  root: string,
): SourceIsland | undefined {
  return stamps ? inventories.get(stamps)?.get(root) : undefined;
}

export function areDescriptorStampsCurrent(stamps: Stamps): boolean {
  for (const [file, stamp] of stamps)
    if (stamp === undefined || descriptorStamp(file) !== stamp) return false;
  return true;
}
