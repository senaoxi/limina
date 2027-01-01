import { workflowMode } from '#utils/workflow-mode';
import { types } from 'node:util';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import { ArchivedNativeSnapshot } from '../build-graph/native-analysis-payload';
import {
  privateNativeFacts,
  publishDecoded,
} from '../build-graph/native-archive-facts';
import {
  freezeOwnedImportRecord,
  type ImportRecord,
} from '../import-analysis/records';
import { isBoundedQueryIdentity } from '../typescript-semantic/bounded-resolution-queries';
import {
  isLiveNativeInventory,
  type NativeContextInventory,
} from '../typescript-semantic/native-context-inventory';
import { isNativeProgramOccurrence } from '../typescript-semantic/native-program-records';
import {
  compressedEvidencePage,
  type CompressedEvidencePage,
  decodeEvidencePage,
} from './compressed-evidence-page';
import type { AnalysisSnapshot } from './contracts';

export type ProjectGroup = 'queries' | 'importers' | 'contexts' | 'projects';
export type ProjectRows = Pick<AnalysisSnapshot, ProjectGroup>;
export type ProjectRow = ProjectRows[ProjectGroup][string];
export interface PackedInvocationData extends CompressedEvidencePage {
  anchors: unknown[];
}

export interface PackedProjectRows extends PackedInvocationData {
  factArchive?: ArchivedNativeSnapshot;
  inventorySlot?: number;
}

export class NonDataCacheRecordError extends TypeError {}

class ArchivedInventory {
  readonly #page: CompressedEvidencePage;
  #current: WeakRef<NativeContextInventory>;

  constructor(inventory: NativeContextInventory) {
    this.#page = compressedEvidencePage(inventory);
    this.#current = new WeakRef(inventory);
  }

  read(shouldReadTransient?: true): NativeContextInventory {
    const inventory = this.#current.deref();
    if (inventory !== undefined) return inventory;
    const decoded = publishDecoded(
      decodeEvidencePage<NativeContextInventory>(this.#page),
      new WeakMap(),
    );
    if (!shouldReadTransient) this.#current = new WeakRef(decoded);
    return decoded;
  }
}

type DependencyRun = readonly object[];

const dependencyRuns = new WeakMap<object, WeakRef<DependencyRun>>();
const sealedRuns = new WeakMap<
  PackedInvocationData,
  Map<number, DependencyRun>
>();
const runSize = 64;

function isDependencyAnchor(value: unknown): value is object {
  return (
    typeof value === 'object' &&
    value !== null &&
    !types.isProxy(value) &&
    Object.hasOwn(value, 'inputId') &&
    Object.hasOwn(value, 'expectedVersion') &&
    Object.isFrozen(value)
  );
}

function compactAnchors(page: PackedProjectRows): void {
  const { anchors } = page;
  const runs = new Map<number, DependencyRun>();
  sealedRuns.set(page, runs);
  page.inventorySlot = undefined;
  if (anchors.length < runSize) return;
  const result: unknown[] = [];
  let start = 0;
  for (let index = 0; index < anchors.length; index++) {
    const anchor = anchors[index];
    if (!isDependencyAnchor(anchor)) {
      result.push(...anchors.slice(start, index), anchor);
      start = index + 1;
      continue;
    }
    const prior = dependencyRuns.get(anchor)?.deref();
    if (prior?.every((item, offset) => item === anchors[index + offset])) {
      result.push(...anchors.slice(start, index), null);
      runs.set(result.length - 1, prior);
      index += runSize - 1;
      start = index + 1;
    } else if (index + 1 - start === runSize) {
      const run = Object.freeze(anchors.slice(start, index + 1) as object[]);
      dependencyRuns.set(run[0]!, new WeakRef(run));
      result.push(null);
      runs.set(result.length - 1, run);
      start = index + 1;
    }
  }
  if (runs.size === 0) return;
  result.push(...anchors.slice(start));
  page.anchors = result;
}

const publishedPages = new WeakSet<PackedProjectRows>();
const denseArrayPages = new WeakSet<PackedInvocationData>();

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
  if (index === -1 || isPublishedProjectRowPage(page) || sealedRuns.has(page))
    return undefined;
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
  if (page.inventorySlot !== undefined) {
    const inventory = page.anchors[
      page.inventorySlot
    ] as NativeContextInventory;
    if (isLiveNativeInventory(inventory))
      page.anchors[page.inventorySlot] = new ArchivedInventory(inventory);
  }
  if (transfer !== undefined) {
    page.factArchive = archive;
    // packInvocationData uses tokens only for reference values. A numeric
    // anchor therefore unambiguously addresses a fact in the shared archive.
    for (const [ordinal, slot] of transfer.indices.entries())
      page.anchors[slot] = ordinal;
  }
  page.anchors[index] = archive;
  if (workflowMode() === 'active') compactAnchors(page);
  return archive;
}

function sharedFields(group: ProjectGroup, row: ProjectRow): unknown[] {
  switch (group) {
    case 'queries': {
      const { request } = row as ProjectRows['queries'][string];
      return workflowMode() === 'active' && isBoundedQueryIdentity(request)
        ? []
        : [request];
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
): PackedProjectRows {
  const page: PackedProjectRows = packInvocationData(
    entries.map((entry) => entry.row),
    new Set(entries.flatMap(({ group, row }) => sharedFields(group, row))),
  );
  if (workflowMode() === 'active') {
    const context = entries.find((entry) => entry.group === 'contexts')?.row as
      | ProjectRows['contexts'][string]
      | undefined;
    const inventory = context?.native?.inventory;
    if (inventory !== undefined)
      page.inventorySlot = page.anchors.indexOf(inventory);
  }
  return page;
}

export function packInvocationData(
  data: unknown,
  shared?: ReadonlySet<unknown>,
): PackedInvocationData {
  const anchors: unknown[] = [];
  const tokens: object[] = [];
  const occurrences: ImportRecord[] = [];
  const seen = new Map<object, object>();
  let hasOnlyDenseArrays = true;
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
      if (
        shared !== undefined &&
        isNativeProgramOccurrence(value) &&
        !shared.has(value)
      ) {
        seen.set(value, value);
        occurrences.push(value);
        return value;
      }
      const token = {};
      anchors.push(value);
      tokens.push(token);
      seen.set(value, token);
      return token;
    }
    if (Object.getOwnPropertySymbols(value).length > 0)
      throw new NonDataCacheRecordError('Non-data cache record');
    const names = Object.getOwnPropertyNames(value);
    const result: object = isArray ? [] : {};
    if (isArray && Array.isArray(result)) {
      const length = value.length;
      result.length = length;
      if (
        hasOnlyDenseArrays &&
        (names.length !== length + 1 ||
          (length > 0 && names[length - 1] !== String(length - 1)))
      ) {
        hasOnlyDenseArrays = false;
      }
    }
    seen.set(value, result);
    const record = result as Record<string, unknown>;
    for (const key of names) {
      if (isArray && key === 'length') continue;
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (
        property === undefined ||
        !('value' in property) ||
        !property.enumerable ||
        !property.writable ||
        !property.configurable
      )
        throw new NonDataCacheRecordError('Non-data cache record');
      const raw = property.value;
      const packed =
        raw === null || (typeof raw !== 'object' && typeof raw !== 'function')
          ? raw
          : pack(raw);
      if (key === '__proto__') {
        Object.defineProperty(result, key, {
          value: packed,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        record[key] = packed;
      }
    }
    return result;
  }
  const root = pack(data);
  const page: PackedInvocationData = {
    ...compressedEvidencePage(
      { root, tokens, occurrences },
      { trustedPlain: hasOnlyDenseArrays },
    ),
    anchors,
  };
  if (hasOnlyDenseArrays) denseArrayPages.add(page);
  return page;
}

type Projection = ReturnType<ArchivedNativeSnapshot['projectFacts']>;
type InvocationAnchor =
  | ArchivedInventory
  | {
      archive: ArchivedNativeSnapshot;
      value: 'snapshot' | 'project' | number;
    };
export type InvocationAnchors = Map<unknown, InvocationAnchor>;

export class InvocationPage {
  readonly #page: PackedInvocationData;
  readonly #references = new Map<number, InvocationAnchor>();
  readonly #restored = new WeakMap<object, unknown[]>();

  constructor(data: object, borrowed?: InvocationAnchors) {
    this.#page = packInvocationData(data);
    if (borrowed === undefined) return;
    for (const [index, anchor] of this.#page.anchors.entries()) {
      const reference = borrowed.get(anchor);
      if (reference === undefined) continue;
      this.#references.set(index, reference);
      this.#page.anchors[index] = undefined;
    }
  }

  read<T extends object>(): T {
    if (this.#references.size === 0) return unpackInvocationData<T>(this.#page);
    const projects = new Map<ArchivedNativeSnapshot, Projection>();
    const anchors = [...this.#page.anchors];
    for (const [index, reference] of this.#references) {
      if (reference instanceof ArchivedInventory) {
        anchors[index] = reference.read(true);
        continue;
      }
      const { archive, value } = reference;
      if (value === 'snapshot') {
        anchors[index] = archive.readTransient();
        continue;
      }
      const project = projects.get(archive) ?? archive.projectFacts(true);
      projects.set(archive, project);
      anchors[index] =
        value === 'project'
          ? project.snapshot
          : project.facts[value]!.nativeEvidence;
    }
    const rows = unpackInvocationData<T>({ ...this.#page, anchors });
    this.#restored.set(rows, anchors);
    return rows;
  }

  publish(rows: object): void {
    if (this.#references.size === 0) return;
    this.#page.anchors = this.#restored.get(rows)!;
    this.#references.clear();
  }
}

export function unpackProjectRows(
  page: PackedProjectRows,
  shouldReadTransient?: true,
  borrowed?: InvocationAnchors,
): ProjectRow[] {
  return unpackInvocationData<ProjectRow[]>(
    page,
    readProjectAnchor(page, shouldReadTransient, borrowed),
  );
}

function readProjectAnchor(
  page: PackedProjectRows,
  shouldReadTransient?: true,
  borrowed?: InvocationAnchors,
) {
  const archive = page.factArchive;
  let project: ReturnType<ArchivedNativeSnapshot['projectFacts']> | undefined;
  return (anchor: unknown): unknown => {
    if (
      archive !== undefined &&
      (anchor === archive || typeof anchor === 'number')
    ) {
      project ??= archive.projectFacts(shouldReadTransient);
      if (typeof anchor === 'number') {
        const fact = project.facts[anchor]!;
        borrowed?.set(fact.nativeEvidence, { archive, value: anchor });
        return fact;
      }
      borrowed?.set(project.snapshot, { archive, value: 'project' });
      return project.snapshot;
    }
    if (anchor instanceof ArchivedInventory) {
      const inventory = anchor.read(shouldReadTransient);
      borrowed?.set(inventory, anchor);
      return inventory;
    }
    if (!(anchor instanceof ArchivedNativeSnapshot)) return anchor;
    const snapshot = shouldReadTransient
      ? anchor.readTransient()
      : anchor.read();
    borrowed?.set(snapshot, { archive: anchor, value: 'snapshot' });
    return snapshot;
  };
}

export function unpackInvocationData<T>(
  page: PackedInvocationData,
  readAnchor?: (anchor: unknown) => unknown,
): T {
  const { root, tokens, occurrences } = decodeEvidencePage<{
    root: unknown;
    occurrences: ImportRecord[];
    tokens: object[];
  }>(page);
  const anchors = new Map<object, unknown>();
  const runs = sealedRuns.get(page);
  let index = 0;
  for (const [slot, anchor] of page.anchors.entries()) {
    if (anchor === null) {
      const run = runs?.get(slot);
      if (run === undefined) throw new Error('Unbound dependency run.');
      for (const item of run) anchors.set(tokens[index++]!, item);
    } else anchors.set(tokens[index++]!, anchor);
  }
  if (index !== tokens.length)
    throw new Error('Incomplete cache page anchors.');
  const seen = new Set<object>();
  const hasOnlyDenseArrays = denseArrayPages.has(page);
  for (const occurrence of occurrences)
    seen.add(freezeOwnedImportRecord(occurrence));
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
      return value;
    }
    if (types.isSet(value)) {
      const restored = [...value].map(unpack);
      value.clear();
      for (const item of restored) value.add(item);
      return value;
    }
    if (hasOnlyDenseArrays && Array.isArray(value)) {
      for (let slot = 0; slot < value.length; slot += 1) {
        const item = value[slot];
        if (typeof item === 'object' && item !== null) {
          value[slot] = unpack(item);
        }
      }
      return value;
    }
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      const item = record[key];
      if (typeof item === 'object' && item !== null) {
        record[key] = unpack(item);
      }
    }
    return value;
  }
  return unpack(root) as T;
}
