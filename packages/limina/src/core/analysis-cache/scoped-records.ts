import { workflowMode } from '#utils/workflow-mode';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import { ArchivedNativeSnapshot } from '../build-graph/native-analysis-payload';
import {
  isAnalysisRecord,
  isPagedAnalysisTable,
  readAnalysisRecord,
} from './analysis-record-origin';
import type { NativeContextArchiveLocator } from './context-records';
import type { AnalysisSnapshot } from './contracts';
import {
  archiveProjectRowProof,
  type InvocationAnchors,
  NonDataCacheRecordError,
  type PackedProjectRows,
  packProjectRows,
  type ProjectGroup,
  type ProjectRow,
  type ProjectRows,
  publishProjectRowPage,
  unpackProjectRows,
} from './project-row-page';
import { registerAnalysisRecordScan } from './record-iteration';

const groups = ['queries', 'importers', 'contexts', 'projects'] as const;
abstract class RowBinding {
  abstract readonly contextId: string;
}
class ResidentRow extends RowBinding {
  readonly contextId: string;
  readonly row: ProjectRow;
  readonly canPack: boolean;
  constructor(contextId: string, row: ProjectRow, canPack: boolean) {
    super();
    this.contextId = contextId;
    this.row = row;
    this.canPack = canPack;
  }
}
class PreviousScope extends RowBinding {
  readonly contextId: string;
  readonly table: Record<string, ProjectRow>;
  constructor(contextId: string, table: Record<string, ProjectRow>) {
    super();
    this.contextId = contextId;
    this.table = table;
  }
}
type ProjectPage = PackedProjectRows & { contextId: string; scope: string };
class PackedRow extends RowBinding {
  readonly page: ProjectPage;
  readonly index: number;
  constructor(page: ProjectPage, index: number) {
    super();
    this.page = page;
    this.index = index;
  }
  get contextId(): string {
    return this.page.contextId;
  }
}
class PackedGroup extends PackedRow {
  readonly #keys: string[];
  readonly #positions = new WeakMap<ProjectRow[], Map<string, number>>();
  constructor(page: ProjectPage, index: number, keys: string[]) {
    super(page, index);
    this.#keys = keys;
  }
  position(rows: ProjectRow[], id: string): number {
    let positions = this.#positions.get(rows);
    if (positions === undefined) {
      positions = new Map();
      for (const [offset, key] of this.#keys.entries())
        positions.set(key, this.index + offset);
      this.#positions.set(rows, positions);
    }
    const position = positions.get(id);
    if (position === undefined) throw new Error('Missing sealed record key.');
    return position;
  }
}

function packedRow(
  slot: PackedRow,
  rows: ProjectRow[],
  id: string,
): ProjectRow {
  const position =
    slot instanceof PackedGroup ? slot.position(rows, id) : slot.index;
  return rows[position]!;
}
type Binding = ResidentRow | PreviousScope | PackedRow;
interface PublicBinding {
  group: ProjectGroup;
  id: string;
  binding: Binding;
}
type ScopeIndex = Map<string | null, Map<ProjectGroup, string[]>>;

function setRow(
  table: Record<string, ProjectRow>,
  id: string,
  row: ProjectRow,
): void {
  Object.defineProperty(table, id, {
    value: row,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/** Current mutable public rows keep their original object on first access.
 * Internal collectors borrow finalized rows; scans consume a scope at a time. */
export class ScopedAnalysisRecords {
  readonly #previous?: AnalysisSnapshot;
  readonly #priorProofs = new WeakMap<NativeEvidenceSnapshot, PreviousScope>();
  readonly #origins = new WeakMap<
    ProjectRow,
    { slot: PackedRow; id: string }
  >();
  readonly #slots = new WeakMap<() => unknown, PublicBinding>();
  readonly #previousScopes = new WeakMap<
    Record<string, ProjectRow>,
    Map<string, PreviousScope>
  >();
  readonly #pending = new Map<string, Map<ProjectGroup, Set<string>>>();
  readonly #contexts = new Map<string, { scope: string; evidence?: string }>();
  readonly #completed = new Set<string>();
  readonly #publishedScopes = new Set<string | null>();
  #active?: { page: ProjectPage; rows: ProjectRow[] };
  #scopeIndex?: ScopeIndex;

  readonly #exposed = new Set<ProjectGroup>();
  // Unexposed keys hold their slot directly. Only a caller that obtains a
  // mutable dictionary needs public property accessors for that group.
  readonly #tables: Record<ProjectGroup, Record<string, ProjectRow | Binding>> =
    {
      queries: {},
      importers: {},
      projects: {},
      contexts: {},
    };
  readonly rows: ProjectRows;
  readonly borrowed: ProjectRows;
  constructor(previous?: AnalysisSnapshot) {
    this.#previous = previous;
    const rows = {} as ProjectRows;
    for (const group of groups)
      Object.defineProperty(rows, group, {
        enumerable: true,
        get: () => this.#publicTable(group),
      });
    this.rows = rows;
    this.borrowed = Object.fromEntries(
      groups.map((group) => {
        const table = this.#tables[group] as Record<string, ProjectRow>;
        registerAnalysisRecordScan(table, () => this.#entries(group));
        const view = new Proxy(table, {
          get: (target, key) =>
            typeof key === 'string' && Object.hasOwn(target, key)
              ? this.#peek(group, key)
              : Reflect.get(target, key),
        });
        registerAnalysisRecordScan(view, () => this.#entries(group));
        return [group, view];
      }),
    ) as ProjectRows;
  }

  #slot(group: ProjectGroup, id: string): Binding | undefined {
    const descriptor = Object.getOwnPropertyDescriptor(this.#tables[group], id);
    if (descriptor?.value instanceof RowBinding)
      return descriptor.value as Binding;
    const owner = descriptor?.get && this.#slots.get(descriptor.get);
    return owner?.group === group && owner.id === id
      ? owner.binding
      : undefined;
  }

  #priorScope(
    table: Record<string, ProjectRow>,
    contextId: string,
  ): PreviousScope {
    let scopes = this.#previousScopes.get(table);
    if (scopes === undefined) {
      scopes = new Map();
      this.#previousScopes.set(table, scopes);
    }
    let scope = scopes.get(contextId);
    if (scope === undefined) {
      scope = new PreviousScope(contextId, table);
      scopes.set(contextId, scope);
    }
    return scope;
  }

  #trackPriorProof(slot: PreviousScope, row: ProjectRow): void {
    if (slot.table !== this.#previous?.contexts) return;
    const proof = (row as ProjectRows['contexts'][string]).native?.snapshot;
    if (proof !== undefined) this.#priorProofs.set(proof, slot);
  }

  #read(slot: Binding, id: string, shouldTrack: boolean): ProjectRow {
    if (slot instanceof ResidentRow) return slot.row;
    if (slot instanceof PreviousScope) {
      const row = readAnalysisRecord(slot.table, id)!;
      this.#trackPriorProof(slot, row);
      return row;
    }
    if (this.#active?.page !== slot.page)
      this.#active = { page: slot.page, rows: unpackProjectRows(slot.page) };
    const row = packedRow(slot, this.#active.rows, id);
    if (shouldTrack) this.#origins.set(row, { slot, id });
    return row;
  }
  #peek(group: ProjectGroup, id: string, shouldTrack = true): ProjectRow {
    const slot = this.#slot(group, id);
    return slot === undefined
      ? (this.#tables[group][id] as ProjectRow)
      : this.#read(slot, id, shouldTrack);
  }
  *#entries(group: ProjectGroup): Iterable<readonly [string, ProjectRow]> {
    const ids = Object.keys(this.#tables[group]);
    for (const id of ids) yield [id, this.#peek(group, id, false)];
  }

  #seal(contextId: string, scope: string): void {
    const pending = this.#pending.get(contextId);
    if (!pending) return;
    this.#pending.delete(contextId);
    const entries: {
      id: string;
      slot: ResidentRow;
      group: ProjectGroup;
      row: ProjectRow;
    }[] = [];
    for (const [group, ids] of pending)
      for (const id of ids) {
        const slot = this.#slot(group, id);
        if (
          slot instanceof ResidentRow &&
          slot.canPack &&
          slot.contextId === contextId
        )
          entries.push({ id, slot, group, row: slot.row });
      }
    if (entries.length === 0) return;
    let page: ProjectPage;
    try {
      page = Object.assign(packProjectRows(entries), { contextId, scope });
    } catch (error) {
      if (
        workflowMode() === 'active' &&
        !(error instanceof NonDataCacheRecordError)
      )
        throw error;
      return;
    }
    const shared = new Map<ProjectGroup, PackedGroup>();
    if (workflowMode() === 'active') {
      let start = 0;
      const byGroup = Map.groupBy(entries, (item) => item.group);
      for (const [group, members] of byGroup) {
        if (
          (group === 'queries' || group === 'importers') &&
          !this.#exposed.has(group) &&
          members.length > 1
        )
          shared.set(
            group,
            new PackedGroup(
              page,
              start,
              members.map((item) => item.id),
            ),
          );
        start += members.length;
      }
    }
    for (const [index, { id, group, slot }] of entries.entries()) {
      const table = this.#tables[group];
      const descriptor = Object.getOwnPropertyDescriptor(table, id);
      if (descriptor?.value === slot)
        table[id] = shared.get(group) ?? new PackedRow(page, index);
      else if (descriptor?.get !== undefined) {
        const owner = this.#slots.get(descriptor.get);
        if (owner?.binding === slot) owner.binding = new PackedRow(page, index);
      }
    }
  }

  #accessor(
    table: Record<string, ProjectRow>,
    group: ProjectGroup,
    id: string,
    binding: Binding,
  ): void {
    const owner = { group, id, binding };
    const expose = (item: ProjectRow) => {
      this.#scopeIndex = undefined;
      setRow(table, id, item);
      return item;
    };
    const get = () => {
      if (owner.binding instanceof PackedRow)
        publishProjectRowPage(owner.binding.page);
      return expose(
        owner.binding instanceof PreviousScope
          ? owner.binding.table[id]!
          : this.#read(owner.binding, id, false),
      );
    };
    this.#slots.set(get, owner);
    Object.defineProperty(table, id, {
      enumerable: true,
      configurable: true,
      get,
      set: expose,
    });
  }

  #publicTable(group: ProjectGroup): Record<string, ProjectRow> {
    const table = this.#tables[group] as Record<string, ProjectRow>;
    if (!this.#exposed.has(group)) {
      this.#exposed.add(group);
      for (const id of Object.keys(table)) {
        const slot = this.#slot(group, id);
        if (slot !== undefined) this.#accessor(table, group, id, slot);
      }
    }
    return table;
  }

  matches(group: ProjectGroup, id: string, row: ProjectRow): boolean {
    const slot = this.#slot(group, id);
    if (!slot)
      return (
        Object.getOwnPropertyDescriptor(this.#tables[group], id)?.value === row
      );
    if (slot instanceof ResidentRow) return slot.row === row;
    if (slot instanceof PreviousScope)
      return isAnalysisRecord(slot.table, id, row);
    const origin = this.#origins.get(row);
    return origin?.slot === slot && origin.id === id;
  }

  /** The producer transfers ownership of new rows. A replay can also present
   * a borrowed row; only a recorded binding permits paging that value. */
  write<G extends ProjectGroup>(
    group: G,
    id: string,
    value: ProjectRows[G][string],
    isBorrowed?: true,
  ): void {
    const row = value as ProjectRow;
    const contextId = 'contextId' in row ? row.contextId : id;
    const table = this.#tables[group] as Record<string, ProjectRow>;
    if (this.matches(group, id, row)) return;
    this.#scopeIndex = undefined;
    const prior = this.#previous?.[group] as
      | Record<string, ProjectRow>
      | undefined;
    const isPrior = isAnalysisRecord(prior, id, row);
    if (isBorrowed && !isPrior) {
      setRow(table, id, row);
      return;
    }
    if (group === 'contexts') {
      this.#completed.delete(id);
      const context = row as ProjectRows['contexts'][string];
      this.#contexts.set(id, {
        scope: context.project.configPath,
        evidence: context.complete
          ? context.native?.snapshot.contexts[0]?.id
          : undefined,
      });
    }

    const slot =
      isPrior && prior !== undefined && isPagedAnalysisTable(prior)
        ? this.#priorScope(prior, contextId)
        : new ResidentRow(contextId, row, !isPrior);
    if (slot instanceof PreviousScope) this.#trackPriorProof(slot, row);
    if (this.#exposed.has(group)) this.#accessor(table, group, id, slot);
    else
      Object.defineProperty(table, id, {
        value: slot,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    if (isPrior) return;
    const context =
      this.#pending.get(contextId) ?? new Map<ProjectGroup, Set<string>>();
    const keys = context.get(group) ?? new Set<string>();
    keys.add(id);
    context.set(group, keys);
    this.#pending.set(contextId, context);
  }

  complete(scope: string): string[] {
    const ids: string[] = [];
    for (const [id, context] of this.#contexts) {
      if (context.scope !== scope) continue;
      this.#seal(id, scope);
      this.#completed.add(id);
      if (
        context.evidence !== undefined &&
        this.hasArchivedContext(id, context.evidence)
      )
        ids.push(id);
    }
    this.#active = undefined;
    return ids;
  }

  hasArchivedContext(id: string, evidence: string): boolean {
    if (!this.#completed.has(id)) return false;
    const slot = this.#slot('contexts', id);
    return (
      (slot instanceof PackedRow || slot instanceof PreviousScope) &&
      this.#contexts.get(id)?.evidence === evidence
    );
  }

  archiveNativeSnapshot(
    { recordId, evidenceContextId }: NativeContextArchiveLocator,
    snapshot: NativeEvidenceSnapshot,
    additionalAliases?: readonly unknown[],
  ): ArchivedNativeSnapshot | undefined {
    const scope = this.#contexts.get(recordId)?.scope;
    if (
      scope === undefined ||
      snapshot.contexts[0]?.id !== evidenceContextId ||
      this.#publishedScopes.has(scope) ||
      this.#exposed.has('contexts') ||
      !this.hasArchivedContext(recordId, evidenceContextId)
    )
      return undefined;
    const slot = this.#slot('contexts', recordId);
    if (
      workflowMode() === 'active' &&
      slot instanceof PreviousScope &&
      this.#priorProofs.get(snapshot) === slot
    )
      return ArchivedNativeSnapshot.capture(snapshot, additionalAliases ?? []);
    if (!(slot instanceof PackedRow)) return undefined;
    const { page } = slot;
    const archived = archiveProjectRowProof(page, snapshot, {
      aliases: additionalAliases,
      privateImporters: !this.#exposed.has('importers'),
    });
    if (archived === undefined) return undefined;
    if (
      this.#active?.page === page ||
      (workflowMode() === 'active' &&
        this.#active?.page.scope === snapshot.contexts[0].inputs.sourceConfig)
    )
      this.#active = undefined;
    return archived;
  }

  publishCurrentScopes(): void {
    for (const context of this.#contexts.values())
      this.#publishedScopes.add(context.scope);
    this.#publishedScopes.add(null);
  }

  scopes(): Iterable<string | null> {
    const index: ScopeIndex = new Map();
    for (const group of groups) {
      const ids = Object.keys(this.#tables[group]);
      for (const id of ids) {
        const slot = this.#slot(group, id);
        const row = slot === undefined ? this.#peek(group, id) : undefined;
        const contextId =
          slot?.contextId ?? (row && 'contextId' in row ? row.contextId : id);
        const scope =
          this.#slot('contexts', contextId) === undefined
            ? ((
                this.#peek('contexts', contextId) as
                  | ProjectRows['contexts'][string]
                  | undefined
              )?.project.configPath ?? null)
            : (this.#contexts.get(contextId)?.scope ?? null);
        const bucket = index.get(scope) ?? new Map<ProjectGroup, string[]>();
        const keys = bucket.get(group) ?? [];
        keys.push(id);
        bucket.set(group, keys);
        index.set(scope, bucket);
      }
    }
    this.#scopeIndex = index;
    return index.keys();
  }
  scopeRecords(
    scope: string | null,
    shouldReadTransient?: true,
    borrowed?: InvocationAnchors,
  ): ProjectRows {
    if (!this.#scopeIndex) this.scopes();
    const bucket = this.#scopeIndex!.get(scope);
    if (!shouldReadTransient && bucket !== undefined)
      this.#publishedScopes.add(scope);
    const pages = new Map<PackedProjectRows, ProjectRow[]>();
    const result = {} as ProjectRows;
    for (const group of groups) {
      const table = {};
      const ids = bucket?.get(group) ?? [];
      for (const id of ids)
        Object.defineProperty(table, id, {
          enumerable: true,
          get: () => {
            const slot = this.#slot(group, id);
            if (!(slot instanceof PackedRow)) return this.#peek(group, id);
            const { page } = slot;
            if (this.#publishedScopes.has(scope)) publishProjectRowPage(page);
            let rows = pages.get(page);
            if (rows === undefined) {
              rows = unpackProjectRows(page, shouldReadTransient, borrowed);
              pages.set(page, rows);
            }
            return packedRow(slot, rows, id);
          },
        });
      Object.defineProperty(result, group, { enumerable: true, value: table });
    }
    return result;
  }
}
