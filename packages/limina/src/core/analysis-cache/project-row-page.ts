import { types } from 'node:util';
import { deserialize, serialize } from 'node:v8';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import { ArchivedNativeSnapshot } from '../build-graph/native-analysis-payload';
import { privateNativeFacts } from '../build-graph/native-archive-facts';
import type { AnalysisSnapshot } from './contracts';

export type ProjectGroup = 'queries' | 'importers' | 'contexts' | 'projects';
export type ProjectRows = Pick<AnalysisSnapshot, ProjectGroup>;
export type ProjectRow = ProjectRows[ProjectGroup][string];
export interface PackedInvocationData {
  bytes: Buffer;
  anchors: unknown[];
}

export interface PackedProjectRows extends PackedInvocationData {
  factArchive?: ArchivedNativeSnapshot;
}

const publishedPages = new WeakSet<PackedProjectRows>();

export function isPublishedProjectRowPage(page: PackedProjectRows): boolean {
  return publishedPages.has(page);
}

// A caller can keep a proof child after dropping the row or snapshot wrapper.
// Retain the canonical root for a page that has escaped.
export function publishProjectRowPage(page: PackedProjectRows): void {
  if (publishedPages.has(page)) return;
  const restore = readProjectAnchor(page);
  for (const [index, anchor] of page.anchors.entries())
    page.anchors[index] = restore(anchor);
  page.factArchive = undefined;
  publishedPages.add(page);
}

export function archiveProjectRowProof(
  page: PackedProjectRows,
  snapshot: NativeEvidenceSnapshot,
  options: { aliases?: readonly unknown[]; privateImporters: boolean },
): ArchivedNativeSnapshot | undefined {
  const index = page.anchors.indexOf(snapshot);
  if (index === -1 || isPublishedProjectRowPage(page)) return undefined;
  const transfer = options.privateImporters
    ? privateNativeFacts(snapshot, page.anchors)
    : undefined;
  const transferred = new Set(transfer?.indices);
  const anchors = page.anchors.filter((_, slot) => !transferred.has(slot));
  const archive = ArchivedNativeSnapshot.capture(
    snapshot,
    [...anchors, ...(options.aliases ?? [])],
    transfer?.facts,
  );
  if (archive === undefined) return undefined;
  if (transfer !== undefined) {
    page.factArchive = archive;
    // packInvocationData uses tokens only for reference values. A numeric
    // anchor therefore unambiguously addresses a fact in the shared archive.
    for (const [ordinal, slot] of transfer.indices.entries())
      page.anchors[slot] = ordinal;
  }
  page.anchors[index] = archive;
  return archive;
}

function sharedFields(group: ProjectGroup, row: ProjectRow): unknown[] {
  switch (group) {
    case 'queries': {
      return [(row as ProjectRows['queries'][string]).request];
    }
    case 'projects': {
      return [(row as ProjectRows['projects'][string]).references];
    }
    case 'contexts': {
      const context = row as ProjectRows['contexts'][string];
      return [
        context.project,
        context.native?.snapshot,
        context.native?.inventory,
      ];
    }
    default: {
      return [];
    }
  }
}

/** The private in-process page borrows shared DTOs without rebranding frozen
 * evidence, and preserves undefined, array holes, aliases, and property order. */
export function packProjectRows(
  entries: { group: ProjectGroup; row: ProjectRow }[],
): PackedInvocationData {
  return packInvocationData(
    entries.map((entry) => entry.row),
    new Set(entries.flatMap(({ group, row }) => sharedFields(group, row))),
  );
}

export function packInvocationData(
  data: unknown,
  shared?: ReadonlySet<unknown>,
): PackedInvocationData {
  const anchors: unknown[] = [];
  const tokens: object[] = [];
  const seen = new Map<object, object>();
  function pack(value: unknown): unknown {
    if (
      value === null ||
      (typeof value !== 'object' && typeof value !== 'function')
    )
      return value;
    const cached = seen.get(value);
    if (cached !== undefined) return cached;
    if (shared === undefined && types.isMap(value)) {
      const result = new Map<unknown, unknown>();
      seen.set(value, result);
      for (const [key, item] of value) result.set(pack(key), pack(item));
      return result;
    }
    if (shared === undefined && types.isSet(value)) {
      const result = new Set<unknown>();
      seen.set(value, result);
      for (const item of value) result.add(pack(item));
      return result;
    }
    const isArray = Array.isArray(value);
    if (
      shared?.has(value) ||
      Object.isFrozen(value) ||
      (!isArray && Object.getPrototypeOf(value) !== Object.prototype)
    ) {
      const token = {};
      anchors.push(value);
      tokens.push(token);
      seen.set(value, token);
      return token;
    }
    const result: object = isArray ? [] : {};
    if (isArray && Array.isArray(result)) result.length = value.length;
    seen.set(value, result);
    for (const key of Object.keys(value)) {
      const property = Object.getOwnPropertyDescriptor(value, key)!;
      if (
        !('value' in property) ||
        !property.writable ||
        !property.configurable
      )
        throw new TypeError('Non-data cache record');
      Object.defineProperty(result, key, {
        ...property,
        value: pack(property.value),
      });
    }
    if (
      Reflect.ownKeys(value).length !==
      Object.keys(value).length + (isArray ? 1 : 0)
    )
      throw new TypeError('Non-data cache record');
    return result;
  }
  const root = pack(data);
  return {
    bytes: deflateRawSync(serialize({ root, tokens }), { level: 1 }),
    anchors,
  };
}

export function unpackProjectRows(
  page: PackedProjectRows,
  shouldReadTransient?: true,
): ProjectRow[] {
  return unpackInvocationData<ProjectRow[]>(
    page,
    readProjectAnchor(page, shouldReadTransient),
  );
}

function readProjectAnchor(
  page: PackedProjectRows,
  shouldReadTransient?: true,
) {
  const archive = page.factArchive;
  let project: ReturnType<ArchivedNativeSnapshot['projectFacts']> | undefined;
  return (anchor: unknown): unknown => {
    if (
      archive !== undefined &&
      (anchor === archive || typeof anchor === 'number')
    ) {
      project ??= archive.projectFacts(shouldReadTransient);
      return typeof anchor === 'number'
        ? project.facts[anchor]
        : project.snapshot;
    }
    if (!(anchor instanceof ArchivedNativeSnapshot)) return anchor;
    return shouldReadTransient ? anchor.readTransient() : anchor.read();
  };
}

export function unpackInvocationData<T>(
  page: PackedInvocationData,
  readAnchor?: (anchor: unknown) => unknown,
): T {
  const { root, tokens } = deserialize(inflateRawSync(page.bytes)) as {
    root: unknown;
    tokens: object[];
  };
  const anchors = new Map(
    tokens.map((token, index) => [token, page.anchors[index]]),
  );
  const seen = new Set<object>();
  function unpack(value: unknown): unknown {
    if (typeof value !== 'object' || value === null) return value;
    if (anchors.has(value)) {
      const anchor = anchors.get(value);
      if (readAnchor === undefined) return anchor;
      const restored = readAnchor(anchor);
      if (restored !== anchor) anchors.set(value, restored);
      return restored;
    }
    if (seen.has(value)) return value;
    seen.add(value);
    if (types.isMap(value)) {
      const entries = [...value];
      value.clear();
      for (const [key, item] of entries) value.set(unpack(key), unpack(item));
    } else if (types.isSet(value)) {
      const restored = [...value].map(unpack);
      value.clear();
      for (const item of restored) value.add(item);
    }
    for (const key of Object.keys(value)) {
      const record = value as Record<string, unknown>;
      record[key] = unpack(record[key]);
    }
    return value;
  }
  return unpack(root) as T;
}
