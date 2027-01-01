import { normalizeAbsolutePath } from '#utils/path';
import type { WorkspaceSelection } from '../package-discovery';
import { descriptorStamp } from './descriptor-stamp';
import type { DirectoryReplay } from './descriptors/types';
import type { ValidatedWorkspaceContext } from './types';

type Stamps = ReadonlyMap<string, string | undefined>;
interface SourceIsland {
  readonly descriptorStamps: Stamps;
  readonly sourceCandidates: readonly string[];
  readonly sourceDirectories: readonly string[];
}

// Keep the names collected by descriptor discovery in-process. Serializing a
// workspace context must not send every source file to each rule consumer.
type SourceInventory = ReadonlyMap<string, SourceIsland>;
const inventories = new WeakMap<Stamps, SourceInventory>();
const selections = new WeakMap<SourceInventory, WorkspaceSelection>();
const listings = new WeakMap<SourceInventory, DirectoryReplay['current']>();

export function boundDirectoryListings(
  stamps?: Stamps,
): DirectoryReplay['previous'] {
  const inventory = stamps && inventories.get(stamps);
  return inventory && listings.get(inventory);
}

// Clones of a validated context share the in-process inventory, never a
// serialized or inferred workspace selection from a previous invocation.
export function bindWorkspaceSelection(
  context: ValidatedWorkspaceContext,
): WorkspaceSelection {
  const inventory =
    context.descriptorStamps && inventories.get(context.descriptorStamps);
  if (!inventory) throw new Error('Missing validated workspace inventory.');
  const selection = {
    rootDir: context.governanceRoot.rootDir,
    packages: context.rawPackages,
    active: new Set(context.packages.map((package_) => package_.directory)),
  };
  selections.set(inventory, selection);
  return selection;
}

export function boundWorkspaceSelection(
  stamps?: Stamps,
): WorkspaceSelection | undefined {
  const inventory = stamps && inventories.get(stamps);
  return inventory && selections.get(inventory);
}

export function isJavaScriptCandidate(name: string): boolean {
  return /\.(?:[cm]?js|jsx)$/iu.test(name);
}

export function isSourceCandidate(name: string): boolean {
  return /\.(?:[cm]?ts|tsx|vue|astro|svelte)$/u.test(name);
}

export function registerSourceInventory(
  stamps: Stamps,
  islands: readonly (readonly [string, SourceIsland])[],
  replay?: DirectoryReplay,
): void {
  const index = new Map<string, SourceIsland>();
  for (const [
    root,
    { descriptorStamps, sourceCandidates, sourceDirectories },
  ] of islands) {
    index.set(normalizeAbsolutePath(root), {
      descriptorStamps,
      sourceCandidates,
      sourceDirectories,
    });
  }
  inventories.set(stamps, index);
  if (replay) listings.set(index, replay.current);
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
