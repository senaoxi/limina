import { PathBindingReplay } from '#utils/path-binding';
import { readPhysicalTypeScriptContent } from '#utils/typescript-bom';
import { workflowMode } from '#utils/workflow-mode';
import ts from 'typescript';
import { currentProfile } from '../../application/analysis/observability';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import type { ArchivedNativeSnapshot } from '../build-graph/native-analysis-payload';
import type { ImportRecord } from '../import-analysis/records';
import { getSourceFileKind } from '../import-analysis/typescript-imports';
import { nativeHostContract } from '../typescript-semantic/compiler-path-key';
import type {
  TypeScriptSemanticDependencyContext,
  TypeScriptSemanticProject,
} from '../typescript-semantic/contracts';
import {
  extractFileDependencyFacts,
  type FileDependencyFacts,
  type FileDependencyFactsReader,
  freezeOwnedFileDependencyFacts,
} from '../typescript-semantic/file-dependency-facts';
import {
  nativeFingerprint,
  nativeSourceTextVersion,
} from '../typescript-semantic/native-file-identity';
import { canReuseNativeContext } from '../typescript-semantic/native-program-api';
import type { WorkspaceRegionPathIndex } from '../workspace/validated-context';
import { isAnalysisRecord, readAnalysisRecord } from './analysis-record-origin';
import { AstroContextCache } from './astro-context-cache';
import { emptyMetrics } from './cache-metrics';
import {
  type NativeContextArchiveLocator,
  NativeContextRecords,
} from './context-records';
import type {
  AnalysisCacheMetrics,
  AnalysisSnapshot,
  ConfigModuleSnapshot,
  NativeContextRecord,
  ResolutionRecord,
  SourceConfigAuthority,
} from './contracts';
import { AnalysisInputDriftError } from './contracts';
import { DeclarationCandidateCache } from './declaration-candidate-cache';
import { type EpochInputReplay, EpochInputs } from './epoch-inputs';
import { nativeContextId } from './identity';
import { AnalysisInputs } from './inputs';
import { AnalysisInvalidation } from './invalidation';
import { InvocationConfigReads } from './invocation-config-reads';
import { DirectoryChildrenReplay } from './negative-probe';
import { capturePackageScopes } from './package-scopes';
import { materializePagedAnalysisSnapshot } from './paged-analysis-records';
import {
  activeCacheDecision,
  type CacheDecisionReference,
  type CacheOrigin,
  keepCacheDecision,
  profileSnapshot,
  recordCacheHit,
  recordCacheMiss,
} from './profile-decisions';
import type { InvocationAnchors, ProjectRows } from './project-row-page';
import { effectiveAnalysisRecords } from './record-iteration';
import { canProject } from './resident-projection';
import { ResolutionQueries, type ResolutionQuery } from './resolution-queries';
import { ScopedAnalysisRecords } from './scoped-records';
import {
  type ConfigCacheOptions,
  configCacheState,
  currentSnapshotRecords,
  emptySnapshot,
  isUnchangedCache,
  newSnapshot,
} from './snapshot-records';
import { hasStoredNativeBindings } from './snapshot-schema';
import { SourceConfigProjectionCache } from './source-config-projection';
import { replaySourceQueries } from './source-query-history';
import type { StoredSourceScopeSummary } from './stored-scope-summary';
import { VueAnalysisRecords } from './vue-records';
import { observePreviousVueBytes } from './vue-toolchain-inputs';

const storedSyntaxFingerprints = new WeakMap<FileDependencyFacts, string>();

// The standalone parser uses Latest and parses all JSDoc. Earlier targets
// can split Unicode identifiers differently. Module detection and Node format
// can reparse top-level await in scripts, so only reuse explicit modules.
function canReuseSourcePreview(file: string, source: ts.SourceFile): boolean {
  return (
    canReuseNativeContext(ts) &&
    source.fileName === file &&
    source.languageVersion >= ts.ScriptTarget.ES2015 &&
    source.languageVersion <= ts.ScriptTarget.Latest &&
    !source.isDeclarationFile &&
    ts.isExternalModule(source) &&
    'scriptKind' in source &&
    source.scriptKind === getSourceFileKind(file) &&
    'jsDocParsingMode' in source &&
    source.jsDocParsingMode === ts.JSDocParsingMode.ParseAll
  );
}

function measuredSnapshot(cache: NativeAnalysisCache): AnalysisSnapshot {
  const start = performance.now();
  try {
    return newSnapshot(cache);
  } finally {
    cache.metrics.snapshotCopyMs =
      (cache.metrics.snapshotCopyMs ?? 0) + performance.now() - start;
  }
}
export class NativeAnalysisCache {
  readonly #fileSyntax = new Map<string, FileDependencyFacts>();
  #sourcePreviews?: Map<string, FileDependencyFacts>;
  readonly #invalidatedSources = new Set<string>();
  readonly #hasSourceHistory: boolean;
  readonly #rebuiltSyntax = new Map<string, Map<string, FileDependencyFacts>>();
  readonly #syntaxWitnesses = new Map<string, Map<string, string>>();
  readonly #syntaxProofs = new Map<string, string>();
  readonly #records: ScopedAnalysisRecords;
  readonly #resolutions: ResolutionQueries;
  readonly #runtimeResolutions: ResolutionQueries;
  readonly #runtimeMetrics: AnalysisCacheMetrics;
  readonly #contexts: NativeContextRecords;
  #snapshotDecision?: CacheDecisionReference;
  readonly #executableContexts = new Set<string>();
  readonly #incompleteCollections = new Set<string>();
  readonly epoch: EpochInputs;
  readonly metrics: AnalysisCacheMetrics = emptyMetrics();
  readonly configReads: InvocationConfigReads;
  readonly sourceConfigProjections: SourceConfigProjectionCache;
  readonly inputs: AnalysisInputs;
  packageScopes: AnalysisSnapshot['header']['packageScopes'] = {
    manifests: {},
    configs: {},
  };
  readonly invalidation: AnalysisInvalidation;
  readonly runtimeQueries: Record<string, ResolutionRecord>;
  readonly retainedQueryIds: ReadonlySet<string>;
  readonly moduleProjections: AnalysisSnapshot['moduleProjections'] = {};
  readonly files: AnalysisSnapshot['files'] = {};
  readonly vue: VueAnalysisRecords;
  readonly astro: AstroContextCache;
  readonly declarationCandidates: DeclarationCandidateCache;
  readonly configClosures: Map<string, readonly string[]> = new Map();
  readonly identity: string;
  readonly configVersion: string | undefined;
  readonly allowResidentReuse: boolean;
  readonly configModules: ConfigModuleSnapshot;
  readonly previous: AnalysisSnapshot | undefined;
  readonly previousOrigin: CacheOrigin;

  constructor(
    identity: string,
    previous?: AnalysisSnapshot,
    options?: string | ConfigCacheOptions,
  ) {
    this.identity = identity;
    const config = configCacheState(identity, previous, options);
    this.configVersion = config.configVersion;
    this.allowResidentReuse =
      config.allowResidentReuse === true && config.configModules.complete;
    this.configModules = config.configModules;
    this.previous = config.previous;
    const startup =
      config.startup?.snapshot === this.previous ? config.startup : undefined;
    this.#records = new ScopedAnalysisRecords(this.previous);
    this.previousOrigin = config.previousOrigin ?? 'unknown';
    const queries = this.allowResidentReuse ? config.sourceQueries : undefined;
    this.#hasSourceHistory = queries !== undefined;
    this.sourceConfigProjections = new SourceConfigProjectionCache({
      previous: this.previous
        ? {
            packageScopes: this.previous.header.packageScopes,
            sourceConfigs: this.previous.sourceConfigs,
          }
        : (queries?.discovery ?? config.discoveryHistory),
      previousOrigin: this.previousOrigin,
      packageScopes: () => this.packageScopes,
      invalidate: (file) => this.invalidateSourceConfig(file),
    });
    this.configReads = new InvocationConfigReads(
      this.metrics,
      this.sourceConfigProjections,
    );
    const state = this.previous ?? emptySnapshot(identity, this.configVersion);
    const baselineTime = this.previous?.header.baselineTime;
    this.inputs = new AnalysisInputs(
      state.inputs,
      this.metrics,
      baselineTime === undefined
        ? undefined
        : { baselineTime, generation: state.header.revision },
      config.liveConfigTimes,
      this.allowResidentReuse ? startup?.residentContentCutoff : undefined,
    );
    this.epoch = new EpochInputs(this.inputs);
    const changed = new DirectoryChildrenReplay().run(() =>
      new PathBindingReplay({
        reuseLeafBindings: true,
        reuseAbsentListings: true,
      }).run(() => {
        observePreviousVueBytes(state, this.inputs, startup?.vueToolCandidates);
        return profileSnapshot('snapshot.observe-inputs', () =>
          this.inputs.validatePrevious(),
        );
      }),
    );
    currentProfile()?.metric(
      'snapshot.changed-inputs',
      ['invocation'],
      'calls',
      changed.size,
    );
    this.invalidation = profileSnapshot(
      'snapshot.invalidation',
      () =>
        new AnalysisInvalidation(
          this.previous,
          this.inputs,
          changed,
          startup?.importerVersions,
        ),
    );
    const replayModule =
      queries && replaySourceQueries(this, queries, this.#invalidatedSources);
    this.#resolutions = new ResolutionQueries({
      records: this.#records.borrowed.queries,
      write: (id, value, isBorrowed) =>
        this.#records.write('queries', id, value, isBorrowed),
      inputs: this.inputs,
      metrics: this.metrics,
      previous: state.queries,
      replayModule,
      previousReceipt: (id, key) =>
        readAnalysisRecord(state.contexts, id)?.native?.queryReceipts?.[key],
      dirty: this.invalidation.resolutionDirty,
      origin: this.previousOrigin,
    });
    this.#runtimeMetrics = emptyMetrics();
    this.#runtimeResolutions = new ResolutionQueries({
      inputs: this.inputs,
      metrics: this.#runtimeMetrics,
      previous: state.runtimeQueries,
      replayModule,
      dirty: this.invalidation.runtimeResolutionDirty,
      origin: this.previousOrigin,
    });
    this.runtimeQueries = this.#runtimeResolutions.records;
    this.retainedQueryIds = this.#resolutions.retained;
    this.#contexts = new NativeContextRecords(this);
    this.vue = new VueAnalysisRecords(this, startup?.vueModuleContexts);
    this.astro = new AstroContextCache(this.previous);
    this.declarationCandidates = new DeclarationCandidateCache(this.previous);
  }

  #physicalProject(project: TypeScriptSemanticProject): boolean {
    return (project.virtualFiles?.size ?? 0) === 0;
  }

  #syntaxMemo(
    project: TypeScriptSemanticProject | undefined,
  ): Map<string, FileDependencyFacts> {
    if (project === undefined) return this.#fileSyntax;
    const owner = project.sourceConfigPath ?? project.configPath;
    if (
      !this.#invalidatedSources.has(owner) &&
      !this.invalidation.contextDirty.has(nativeContextId(project))
    )
      return this.#fileSyntax;
    let fresh = this.#rebuiltSyntax.get(owner);
    if (fresh === undefined) {
      fresh = new Map<string, FileDependencyFacts>();
      this.#rebuiltSyntax.set(owner, fresh);
    }
    return fresh;
  }

  #syntaxFingerprint(facts: FileDependencyFacts): string {
    const known = storedSyntaxFingerprints.get(facts);
    if (known !== undefined) return known;
    const digest = nativeFingerprint(facts);
    // Only the exact, recursively frozen row of a validated snapshot can
    // survive another request. Mutable compiler data is always rehashed.
    if (
      canProject(this) &&
      this.previous &&
      hasStoredNativeBindings(this.previous) &&
      isAnalysisRecord(this.previous.files, facts.filePath, facts) &&
      Object.isFrozen(facts)
    )
      storedSyntaxFingerprints.set(facts, digest);
    return digest;
  }

  get queries(): AnalysisSnapshot['queries'] {
    return this.#records.rows.queries;
  }
  get importers(): AnalysisSnapshot['importers'] {
    return this.#records.rows.importers;
  }
  get projects(): AnalysisSnapshot['projects'] {
    return this.#records.rows.projects;
  }
  get contexts(): AnalysisSnapshot['contexts'] {
    return this.#records.rows.contexts;
  }
  get borrowedProjectRecords(): ProjectRows {
    return this.#records.borrowed;
  }
  writeProjectRecord<G extends 'contexts' | 'projects' | 'importers'>(
    group: G,
    id: string,
    row: AnalysisSnapshot[G][string],
  ): void {
    this.#records.write(group, id, row);
  }
  finishProjectRecords(configPath: string): void {
    const archived = this.#records.complete(configPath);
    if (archived.length > 0 && workflowMode() === 'active')
      this.#resolutions.complete(archived);
    for (const id of archived) this.#contexts.releaseRestored(id);
  }
  hasCurrentContextRecord(id: string, record: NativeContextRecord): boolean {
    return this.#records.matches('contexts', id, record);
  }
  hasArchivedContext(id: string, evidenceContextId: string): boolean {
    return this.#records.hasArchivedContext(id, evidenceContextId);
  }
  archiveNativeSnapshot(
    locator: NativeContextArchiveLocator,
    snapshot: NativeEvidenceSnapshot,
    additionalAliases?: readonly unknown[],
  ): ArchivedNativeSnapshot | undefined {
    return this.#records.archiveNativeSnapshot(
      locator,
      snapshot,
      additionalAliases,
    );
  }
  currentRecordScopes(): Iterable<string | null> {
    return this.#records.scopes();
  }
  matchesPreviousScope(
    scope: string,
    summary: StoredSourceScopeSummary,
  ): boolean {
    return this.#records.matchesPreviousScope(scope, summary);
  }
  allContextsMatchPrevious(scope: string | null): boolean {
    return this.#records.allGroupMatchesPrevious('contexts', scope);
  }
  currentScopeRecords(
    scope: string | null,
    borrowed?: InvocationAnchors,
  ): ProjectRows {
    return this.#records.scopeRecords(scope, true, borrowed);
  }

  get snapshotDecision(): string | undefined {
    return activeCacheDecision(this.#snapshotDecision);
  }

  set snapshotDecision(decision: string | undefined) {
    this.#snapshotDecision = keepCacheDecision(decision);
  }

  observePackageScopes(
    regions: WorkspaceRegionPathIndex,
    sources: Iterable<string>,
    solutions: Iterable<string>,
  ): void {
    const current = capturePackageScopes(
      this.inputs,
      regions,
      sources,
      solutions,
    );
    this.sourceConfigProjections.observeScopes(current);
    this.packageScopes = current;
  }

  recordSourceConfigAuthority(
    input: SourceConfigAuthority & { configPath: string },
  ): void {
    const { configPath, ...authority } = input;
    const isReusable = this.sourceConfigProjections.recordAuthority(
      configPath,
      authority,
    );
    if (!isReusable && (this.previous !== undefined || this.#hasSourceHistory))
      this.invalidateSourceConfig(configPath);
  }

  recordBundledSourceConfigAuthority(
    input: Pick<SourceConfigAuthority, 'source'> & {
      configPath: string;
      family: 'typescript';
    },
  ): void {
    this.recordSourceConfigAuthority({
      ...input,
      provider: 'native-typescript',
      toolchain: nativeHostContract(),
    });
  }

  invalidateSourceConfig(configPath: string): void {
    this.invalidateSourceConfigs([configPath]);
  }

  // A package or history gap can dirty many projects at once. Walk shared
  // context and query tables once for the whole set of invalidations.
  invalidateSourceConfigs(paths: Iterable<string>): void {
    const configs = new Set<string>();
    for (const configPath of paths) {
      if (this.#invalidatedSources.has(configPath)) continue;
      configs.add(configPath);
      this.#invalidatedSources.add(configPath);
      this.#rebuiltSyntax.delete(configPath);
      this.vue.invalidateSource(configPath);
      this.astro.invalidate(configPath);
      this.declarationCandidates.invalidateSource(configPath);
    }
    if (configs.size === 0) return;
    const contexts = () =>
      effectiveAnalysisRecords(
        this.#records.borrowed.contexts,
        this.previous?.contexts,
      );
    const owners = new Set<string>();
    for (const [id, { project }] of contexts()) {
      if (
        configs.has(project.configPath) ||
        (project.sourceConfigPath !== undefined &&
          configs.has(project.sourceConfigPath))
      )
        owners.add(id);
    }
    if (owners.size === 0) return;
    for (const id of owners) this.invalidation.invalidateContext(id);
    const stale = new Set<string>();
    const queries = effectiveAnalysisRecords(
      this.#records.borrowed.queries,
      this.previous?.queries,
    );
    for (const [id, query] of queries) {
      if (!owners.has(query.contextId)) continue;
      this.invalidation.resolutionDirty.add(id);
      this.#resolutions.evict(id);
      stale.add(id);
    }
    for (const [id, record] of contexts()) {
      if (!owners.has(id) && record.queryIds.every((key) => !stale.has(key)))
        continue;
      this.#contexts.evict(id);
      this.#syntaxWitnesses.delete(id);
      if (owners.has(id)) {
        for (const file of Object.keys(record.sources))
          this.#syntaxProofs.delete(file);
      }
      for (const importer of Object.values(record.sources)) {
        if (importer !== null)
          delete this.#records.borrowed.importers[importer];
      }
      delete this.#records.borrowed.projects[id];
      delete this.#records.borrowed.contexts[id];
    }
  }

  previousFileSyntax(
    project: TypeScriptSemanticProject,
    file: string,
  ): FileDependencyFacts | undefined {
    const id = nativeContextId(project);
    if (this.invalidation.contextDirty.has(id)) return undefined;
    const facts = readAnalysisRecord(this.previous?.files, file);
    if (facts === undefined) return undefined;
    let witnesses = this.#syntaxWitnesses.get(id);
    if (witnesses === undefined) {
      witnesses = new Map(
        readAnalysisRecord(
          this.previous?.contexts,
          id,
        )?.native?.inventory.syntax.map((witness) => [
          witness.file,
          witness.fingerprint,
        ]),
      );
      this.#syntaxWitnesses.set(id, witnesses);
    }
    return witnesses.get(file) === this.#syntaxFingerprint(facts)
      ? facts
      : undefined;
  }

  readFileSyntax(
    file: string,
    text: string,
    project?: TypeScriptSemanticProject,
    sourceFile?: ts.SourceFile,
  ): FileDependencyFacts {
    return structuredClone(
      this.captureFileSyntax(file, text, project, sourceFile),
    );
  }

  withSourcePreviews<T>(compare: (preview: FileDependencyFactsReader) => T): T {
    const previous = this.#sourcePreviews;
    const previews = new Map<string, FileDependencyFacts>();
    this.#sourcePreviews = previews;
    try {
      return compare((file, text) => {
        const facts = extractFileDependencyFacts(
          file,
          text,
          nativeSourceTextVersion(text),
        );
        if (facts.externalModule && !facts.declaration)
          previews.set(file, freezeOwnedFileDependencyFacts(facts));
        return facts;
      });
    } finally {
      this.#sourcePreviews = previous;
    }
  }

  captureFileSyntax(
    file: string,
    text: string,
    project?: TypeScriptSemanticProject,
    sourceFile?: ts.SourceFile,
  ): FileDependencyFacts {
    const version = nativeSourceTextVersion(text, sourceFile);
    const physicalVersion =
      project === undefined
        ? undefined
        : this.inputs.observe(file, 'content').expectedVersion;
    const memo = this.#syntaxMemo(project);
    let facts = memo.get(file);
    const isInMemory = facts !== undefined;
    if (
      facts === undefined &&
      project !== undefined &&
      memo === this.#fileSyntax
    )
      facts = this.previousFileSyntax(project, file);
    if (
      facts?.sourceVersion !== version ||
      facts.physicalVersion !== physicalVersion ||
      facts.compilerVersion !== ts.version
    ) {
      recordCacheMiss(
        'native-syntax',
        facts === undefined
          ? 'syntax-witness-or-record-absent'
          : facts.sourceVersion === version
            ? facts.physicalVersion === physicalVersion
              ? 'syntax-compiler-changed'
              : 'syntax-physical-input-changed'
            : 'syntax-text-changed',
        { file, absent: facts === undefined || undefined },
      );
      if (physicalVersion !== undefined) {
        const witnessed = this.inputs.sourceTextVersion(
          file,
          'typescript-content',
        );
        const isWitnessed =
          witnessed === undefined
            ? readPhysicalTypeScriptContent(file) === text
            : witnessed === version;
        if (!isWitnessed) throw new AnalysisInputDriftError(file);
      }
      const preview = this.#sourcePreviews?.get(file);
      facts =
        physicalVersion !== undefined &&
        memo === this.#fileSyntax &&
        preview?.sourceVersion === version &&
        preview.compilerVersion === ts.version &&
        sourceFile?.text === text &&
        canReuseSourcePreview(file, sourceFile)
          ? { ...preview }
          : extractFileDependencyFacts(file, text, version, sourceFile);
      if (physicalVersion !== undefined)
        facts.physicalVersion = physicalVersion;
      freezeOwnedFileDependencyFacts(facts);
      this.increment('syntaxFactBuilds');
    } else {
      if (!isInMemory)
        facts = freezeOwnedFileDependencyFacts(structuredClone(facts));
      this.increment('syntaxFactHits');
      recordCacheHit(
        'native-syntax',
        isInMemory ? 'invocation-memory' : this.previousOrigin,
        file,
      );
    }
    memo.set(file, facts);
    // Only neutral text facts cross contexts. Current Programs still own their
    // requests, resolutions and proof.
    return facts;
  }

  retainSyntax(facts: FileDependencyFacts, fingerprint: string): void {
    if (this.#syntaxFingerprint(facts) !== fingerprint) return;
    // Rebuilding one project can recapture a shared declaration. Preserve
    // the stored row for untouched source blocks when both syntax witnesses
    // match. The codec omits optional fields whose value is undefined.
    const file = facts.filePath;
    const current = this.files[file];
    const shouldRetain =
      current === facts ||
      (current !== undefined &&
        isAnalysisRecord(this.previous?.files, file, current) &&
        this.#syntaxFingerprint(current) === fingerprint);
    if (!shouldRetain) this.files[file] = facts;
    this.#syntaxProofs.set(file, fingerprint);
  }
  readFileDependencyFacts(file: string): FileDependencyFacts | undefined {
    const facts = this.files[file];
    if (facts === undefined || facts.compilerVersion !== ts.version) {
      return undefined;
    }
    if (this.#syntaxProofs.get(file) !== this.#syntaxFingerprint(facts)) {
      return undefined;
    }
    return this.inputs.observe(file, 'content').expectedVersion ===
      facts.physicalVersion
      ? structuredClone(facts)
      : undefined;
  }
  readSourceSyntax(file: string): ImportRecord[] | undefined {
    const facts = this.files[file];
    if (facts === undefined || facts.compilerVersion !== ts.version) {
      recordCacheMiss(
        'native-source-syntax',
        facts === undefined
          ? 'source-syntax-record-absent'
          : 'syntax-compiler-changed',
        { file, absent: facts === undefined || undefined },
      );
      return undefined;
    }
    if (this.#syntaxProofs.get(file) !== this.#syntaxFingerprint(facts)) {
      recordCacheMiss('native-source-syntax', 'syntax-witness-invalid', {
        file,
      });
      return undefined;
    }
    if (
      this.inputs.observe(file, 'content').expectedVersion !==
      facts.physicalVersion
    ) {
      recordCacheMiss('native-source-syntax', 'syntax-physical-input-changed', {
        file,
      });
      return undefined;
    }
    this.increment('sourceSyntaxHits');
    recordCacheHit(
      'native-source-syntax',
      isAnalysisRecord(this.previous?.files, file, facts)
        ? this.previousOrigin
        : 'invocation-memory',
      file,
    );
    return structuredClone(
      facts.requests
        .filter((request) => !request.externalModuleOnly)
        .map((request) => request.occurrence),
    );
  }
  supports(project: TypeScriptSemanticProject, tsModule: typeof ts): boolean {
    const isSupported = [
      tsModule === ts,
      canReuseNativeContext(tsModule),
      this.#physicalProject(project) ||
        project.stagedOutputIdentity !== undefined,
      project.declarationContextValidation === undefined,
      project.analysisBinding !== undefined,
    ].every(Boolean);
    if (!isSupported) this.fallback('unsupported-native-context');
    return isSupported;
  }

  increment(metric: string): void {
    this.metrics[metric] = (this.metrics[metric] ?? 0) + 1;
  }

  noteNativeCollection(
    project: TypeScriptSemanticProject,
    isComplete: boolean,
  ): void {
    const id = nativeContextId(project);
    if (isComplete) this.#incompleteCollections.delete(id);
    else this.#incompleteCollections.add(id);
  }

  get hasIncompleteNativeCollection(): boolean {
    return this.#incompleteCollections.size > 0;
  }
  fallback(reason: string): void {
    this.metrics.fallbacks += 1;
    const key = `fallback-${reason}`;
    this.metrics[key] = (this.metrics[key] ?? 0) + 1;
  }

  qualifyFacts(project: TypeScriptSemanticProject, isReusable: boolean): void {
    if (isReusable) return;
    const id = nativeContextId(project);
    this.#executableContexts.add(id);
    this.fallback('semantic-provider-executable');
  }
  hasReusableFacts(project: TypeScriptSemanticProject): boolean {
    return !this.#executableContexts.has(nativeContextId(project));
  }
  captureLiveContexts(): void {
    this.vue.capture();
  }
  recordProgram(): void {
    this.metrics.semanticPrograms += 1;
  }
  observationPlan(
    project: TypeScriptSemanticProject,
  ): ReturnType<NativeContextRecords['plan']> {
    return this.#contexts.plan(project);
  }
  restoreContext(
    project: TypeScriptSemanticProject,
    replay?: EpochInputReplay,
    onMiss?: (decision: string) => void,
  ): TypeScriptSemanticDependencyContext | undefined {
    const round = replay ?? this.configReads.replay();
    const restore = () => this.#contexts.restore(project, round, onMiss);
    // Discovery and resolution receipts bind paths in one synchronous
    // validation round. Both still check their own observations.
    return canProject(this) ? round.runBindings(restore) : restore();
  }
  borrowCurrentContext(
    project: TypeScriptSemanticProject,
    locator: NativeContextArchiveLocator,
  ): TypeScriptSemanticDependencyContext | undefined {
    return this.#contexts.borrowCurrent(
      project,
      locator,
      this.configReads.replay(),
    );
  }
  restoreQuery(id: string, record: ResolutionRecord): void {
    this.#resolutions.restore(id, record);
  }

  query<T>(query: ResolutionQuery<T>): T {
    return this.#resolutions.query(query);
  }

  queryRuntime<T>(query: ResolutionQuery<T>): T {
    const beforeCalls = this.#runtimeMetrics.resolverCalls;
    const beforeHits = this.#runtimeMetrics.queryHits;
    try {
      return this.#runtimeResolutions.query(query);
    } finally {
      const callsDelta = this.#runtimeMetrics.resolverCalls - beforeCalls;
      const hitsDelta = this.#runtimeMetrics.queryHits - beforeHits;
      if (callsDelta > 0) {
        this.metrics.runtimeResolverCalls =
          (this.metrics.runtimeResolverCalls ?? 0) + callsDelta;
      }
      if (hitsDelta > 0) {
        this.metrics.runtimeQueryHits =
          (this.metrics.runtimeQueryHits ?? 0) + hitsDelta;
      }
    }
  }

  snapshotRecords(): Omit<AnalysisSnapshot, 'header'> {
    this.#records.publishCurrentScopes();
    return currentSnapshotRecords(this);
  }

  isUnchanged(): boolean {
    return isUnchangedCache(this);
  }

  snapshot(): AnalysisSnapshot {
    if (this.isUnchanged())
      return materializePagedAnalysisSnapshot(this.previous!);
    this.metrics.snapshotClones = (this.metrics.snapshotClones ?? 0) + 1;
    return measuredSnapshot(this);
  }
}
