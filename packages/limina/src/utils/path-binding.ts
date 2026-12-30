import { normalizeAbsolutePath, normalizedParentDirectory } from '#utils/path';
import {
  PhysicalFileReplay,
  readReplayLstat,
  resolvePhysicalPath,
} from '#utils/physical-file-identity';
import { workflowMode } from '#utils/workflow-mode';
import { AsyncLocalStorage } from 'node:async_hooks';
import { type BigIntStats, lstatSync, readlinkSync, type Stats } from 'node:fs';

type LinkBindings = [string, string][];
const emptyLinks = Object.freeze([]);
interface BindingRound {
  ancestors: Map<string, LinkBindings>;
  leaves?: Map<string, string | readonly unknown[]>;
  leafHashes?: Map<string, string>;
}
const bindingRounds = new AsyncLocalStorage<BindingRound>();

/**
Ancestor link observations live for one input replay, never across effects.
*/
export class PathBindingReplay {
  readonly #round: BindingRound;
  readonly #physical: PhysicalFileReplay | undefined;

  constructor(
    options: {
      reuseLeafBindings?: boolean;
      reuseAbsentListings?: boolean;
    } = {},
  ) {
    this.#round = {
      ancestors: new Map(),
      leaves: options.reuseLeafBindings ? new Map() : undefined,
      leafHashes: options.reuseLeafBindings ? new Map() : undefined,
    };
    this.#physical = options.reuseLeafBindings
      ? new PhysicalFileReplay({
          reuseAbsentListings: options.reuseAbsentListings,
        })
      : undefined;
  }

  isActive(): boolean {
    return (
      bindingRounds.getStore() === this.#round &&
      (this.#physical === undefined || this.#physical.isActive())
    );
  }

  run<T>(operation: () => T): T {
    const run = () => bindingRounds.run(this.#round, operation);
    return this.#physical === undefined ? run() : this.#physical.run(run);
  }
}

export function hasActivePathBindingReplay(
  shouldReuseLeafBindings = false,
): boolean {
  const store = bindingRounds.getStore();
  return (
    store !== undefined &&
    (!shouldReuseLeafBindings || store.leaves !== undefined)
  );
}

export function optionalLstat(file: string): Stats | undefined {
  try {
    return lstatSync(file, { throwIfNoEntry: false });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}
export function entryKind(
  stat: Pick<Stats, 'isSymbolicLink' | 'isDirectory' | 'isFile'>,
): string {
  if (stat.isSymbolicLink()) return 'link';
  if (stat.isDirectory()) return 'directory';
  return stat.isFile() ? 'file' : 'other';
}
function recordLink(file: string, links: [string, string][]): void {
  if (readReplayLstat(file)?.isSymbolicLink())
    links.push([file, readlinkSync(file)]);
}
function pathLinkBindingsWithStat(
  file: string,
  stat: BigIntStats | undefined,
): LinkBindings {
  const cursor = normalizeAbsolutePath(file);
  const parent = normalizedParentDirectory(cursor);
  if (cursor === file) {
    const ownLinks: LinkBindings = stat?.isSymbolicLink()
      ? [[cursor, readlinkSync(cursor)]]
      : [];
    if (parent === cursor) return ownLinks;
    const inherited = parentBindings(parent);
    return ownLinks.length === 0 ? inherited : [...ownLinks, ...inherited];
  }
  const links: LinkBindings = [];
  recordLink(cursor, links);
  return parent === cursor ? links : [...links, ...parentBindings(parent)];
}
export function pathLinkBindings(file: string): LinkBindings {
  const cursor = normalizeAbsolutePath(file);
  const links: LinkBindings = [];
  recordLink(cursor, links);
  const parent = normalizedParentDirectory(cursor);
  return parent === cursor ? links : [...links, ...parentBindings(parent)];
}
function parentBindings(file: string): LinkBindings {
  const bindings = bindingRounds.getStore()?.ancestors;
  if (bindings === undefined) return collectParentBindings(file);
  const previous = bindings.get(file);
  if (previous !== undefined) return previous;
  const links = collectParentBindings(file);
  bindings.set(file, links);
  return links;
}
function collectParentBindings(file: string): LinkBindings {
  const links: LinkBindings = [];
  recordLink(file, links);
  const parent = normalizedParentDirectory(file);
  if (parent !== file) {
    const inherited = parentBindings(parent);
    if (links.length === 0) return inherited;
    if (inherited.length > 0) links.push(...inherited);
  }
  return links;
}
function physicalBindingFromStat(
  file: string,
  stat: BigIntStats | undefined,
): [string, string | null] {
  return stat === undefined
    ? ['missing', null]
    : [entryKind(stat), realBinding(file, stat.isSymbolicLink())];
}
function realBinding(file: string, isLink: boolean): string | null {
  try {
    return resolvePhysicalPath(file, isLink);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}
// A fresh POSIX realpath equal to the normalized input already proves
// that the path contains no symlinks, including in its ancestors.
export function canonicalFileBinding(file: string): unknown {
  return [file, 'file', file, emptyLinks];
}

function seedCanonicalAncestorLinks(file: string): void {
  const ancestors = bindingRounds.getStore()?.ancestors;
  if (ancestors === undefined) return;
  let cursor = normalizedParentDirectory(file);
  while (cursor !== file) {
    if (ancestors.has(cursor)) break;
    ancestors.set(cursor, emptyLinks as unknown as LinkBindings);
    const next = normalizedParentDirectory(cursor);
    if (next === cursor) break;
    cursor = next;
  }
}

export function pathBinding(file: string): unknown {
  const leaves = bindingRounds.getStore()?.leaves;
  const previous = leaves?.get(file);
  if (typeof previous === 'string')
    return Object.freeze([
      file,
      previous,
      previous === 'missing' ? null : file,
      emptyLinks,
    ]);
  if (previous !== undefined) return previous;
  const stat = readReplayLstat(file);
  const physical = physicalBindingFromStat(file, stat);
  const isCanonicalPosixPath =
    process.platform !== 'win32' &&
    stat !== undefined &&
    !stat.isSymbolicLink() &&
    physical[1] === file &&
    file === normalizeAbsolutePath(file);
  let links: LinkBindings;
  if (isCanonicalPosixPath) {
    seedCanonicalAncestorLinks(file);
    links = emptyLinks as unknown as LinkBindings;
  } else {
    links = pathLinkBindingsWithStat(file, stat);
  }
  const value = [
    file,
    physical[0],
    physical[1],
    links.length === 0 ? (leaves === undefined ? [] : emptyLinks) : links,
  ];
  if (leaves !== undefined) {
    if (links.length > 0) {
      for (const link of links) Object.freeze(link);
      Object.freeze(links);
    }
    Object.freeze(value);
    // With no links, these bindings can be reproduced from the map key
    // and kind alone. Keep aliases and every observed link intact.
    const canCompact =
      workflowMode() === 'active' &&
      links.length === 0 &&
      (physical[0] === 'missing' || physical[1] === file);
    leaves.set(file, canCompact ? physical[0] : value);
  }
  return value;
}

export function pathBindingHash(
  file: string,
  hash: (value: unknown) => string,
): string {
  const hashes = bindingRounds.getStore()?.leafHashes;
  const cached = hashes?.get(file);
  if (cached !== undefined) return cached;
  const digest = hash(pathBinding(file));
  hashes?.set(file, digest);
  return digest;
}
