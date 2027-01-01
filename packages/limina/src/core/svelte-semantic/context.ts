import { readAnalysisInput } from '#utils/analysis-input';
import { availableEvidenceMemoryBytes } from '#utils/evidence-budget';
import { normalizeAbsolutePath } from '#utils/path';
import { readFileSync } from 'node:fs';
import {
  currentProfile,
  type ProfileScope,
} from '../../application/analysis/observability';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import {
  observeWork,
  priorProfileContextScope,
  profileContextScope,
} from '../analysis-profile';
import type { FrameworkSemanticDependencyPreparation } from '../framework-semantic/contracts';
import type { ImportRecord } from '../import-analysis/records';
import type { ManagedOutputDeclarationLookup } from '../import-graph/managed-output-provider';
import type { WorkspaceSourceBoundary } from '../typescript-semantic';
import {
  componentHistory,
  type ComponentHistory,
  type ComponentScope,
  type PreparedFile,
  type SvelteNativeImport,
} from './component-history';
import {
  createBoundedProgram,
  createGeneratedSemanticScript,
  createSvelteSharedResolution,
  type GeneratedSemanticScript,
  observeSvelteNativeComponentRequests,
  type SvelteBoundedProgram,
  type SvelteSharedResolution,
} from './generated-script';
import {
  prepareSvelteSemanticDependencies,
  type SvelteComponentProjection,
  type SveltePreparedComponentInput,
  type SvelteSingleBaseSlot,
  type SvelteSupportSnapshot,
} from './preparation';
import {
  svelteCompilerOptions,
  svelteSemanticOptions,
  svelteVirtualFilesIdentity,
} from './project';
import {
  resolveSvelteSemanticToolchain,
  type SvelteSemanticToolchain,
} from './toolchain';
import {
  type SvelteTransformCache,
  transformSvelteComponent,
} from './transform';
import type { SvelteSemanticProject } from './types';

type SvelteDependencyPreparation = FrameworkSemanticDependencyPreparation;

interface SharedComponentEntry {
  generated: GeneratedSemanticScript;
  reads: EpochInputs;
  sourceText: string;
}

interface SharedComponentProgram {
  bounded: SvelteBoundedProgram;
  projectionCache: Map<string, SvelteComponentProjection>;
  reads: EpochInputs;
  supportSnapshot: SvelteSupportSnapshot;
}

function projectIdentity(
  project: SvelteSemanticProject,
  purpose: 'source' | 'consumer' = 'source',
): string {
  return JSON.stringify({
    adapterVersion: project.adapterVersion,
    configPath: project.configPath,
    configClosure: project.configClosure,
    packageIdentity: project.packageIdentity,
    options: project.options,
    fileNames: project.fileNames,
    generation: project.generation,
    packageRootDir: project.packageRootDir,
    resolverConfigPath: project.resolverConfigPath,
    // Consumer history checks its exact overlay probes against the new view.
    virtualFiles:
      purpose === 'consumer'
        ? undefined
        : svelteVirtualFilesIdentity(project.virtualFiles),
    references: project.references,
    svelteOptions: project.svelteOptions,
  });
}

function configureSourceProject(
  project: SvelteSemanticProject,
  toolchain: SvelteSemanticToolchain,
): SvelteSemanticProject {
  const config = project.readSourceConfig?.(toolchain.tsModule);
  if (config === undefined) return project;
  return {
    ...project,
    configClosure: config.configClosure,
    options: svelteCompilerOptions(config.options),
    references: config.references,
    svelteOptions: svelteSemanticOptions(config.svelteOptions),
  };
}

export class SvelteSemanticContext {
  readonly #preparedByFileName = new Map<string, PreparedFile>();

  readonly #preparedByLookup = new WeakMap<
    ManagedOutputDeclarationLookup,
    Map<string, PreparedFile>
  >();

  #history?: ComponentHistory;
  #restoredConsumer = false;
  readonly #sharedComponents = new Map<string, SharedComponentEntry>();

  readonly #lastSingleBase: SvelteSingleBaseSlot = {};

  readonly #transforms: SvelteTransformCache;

  #disposed = false;

  #sharedResolution: SvelteSharedResolution | undefined;

  #sharedComponentProgram: SharedComponentProgram | undefined;

  #boundedProgram: ReturnType<typeof createBoundedProgram> | undefined;

  #boundedProgramReads: EpochInputs | undefined;

  readonly project: SvelteSemanticProject;

  readonly toolchain: SvelteSemanticToolchain;

  constructor(options: {
    project: SvelteSemanticProject;
    toolchain: SvelteSemanticToolchain;
    transforms: SvelteTransformCache;
  }) {
    this.project = options.project;
    this.toolchain = options.toolchain;
    this.#transforms = options.transforms;
  }

  #getSharedResolution(): SvelteSharedResolution {
    this.#sharedResolution ??= createSvelteSharedResolution(
      this.project,
      this.toolchain,
      this.#history?.overlayReads,
    );
    return this.#sharedResolution;
  }

  #readSourceText(normalized: string): string {
    return (
      this.project.virtualFiles?.get(normalized) ??
      readAnalysisInput(normalized, () => readFileSync(normalized, 'utf8'))
    );
  }

  #disposeSharedComponentProgram(): void {
    this.#sharedComponentProgram?.bounded.compilerRequests.dispose();
    this.#sharedComponentProgram = undefined;
    this.#sharedComponents.clear();
  }

  #getPreparedComponent(
    normalized: string,
    sourceText: string,
  ): SveltePreparedComponentInput | undefined {
    const shared = this.#sharedComponentProgram;
    if (shared === undefined) return undefined;
    const entry = this.#sharedComponents.get(normalized);
    if (entry === undefined || entry.sourceText !== sourceText) {
      return undefined;
    }
    return {
      bounded: shared.bounded,
      generated: entry.generated,
      projectionCache: shared.projectionCache,
      reads: [shared.reads, entry.reads],
      supportSnapshot: shared.supportSnapshot,
    };
  }

  #getPreparationCache(
    managedOutputLookup: ManagedOutputDeclarationLookup | undefined,
  ): Map<string, PreparedFile> {
    if (managedOutputLookup === undefined) return this.#preparedByFileName;
    const cached = this.#preparedByLookup.get(managedOutputLookup);
    if (cached !== undefined) return cached;
    const created = new Map<string, PreparedFile>();
    this.#preparedByLookup.set(managedOutputLookup, created);
    return created;
  }

  prewarmComponents(
    fileNames: readonly string[],
    scope?: ComponentScope,
  ): void {
    this.assertActive();
    const requested = [
      ...new Set(
        fileNames
          .filter((fileName) => fileName.toLowerCase().endsWith('.svelte'))
          .map(normalizeAbsolutePath),
      ),
    ];
    if (
      requested.length === 0 ||
      (this.#restoredConsumer &&
        requested.every((file) =>
          this.#preparedByFileName.has(preparationKey(file)),
        ))
    )
      return;
    if (!this.#history?.overlayReads)
      this.#history =
        scope &&
        !this.#sharedComponentProgram &&
        this.#preparedByFileName.size === 0
          ? componentHistory(
              scope,
              this.project,
              this.toolchain,
              projectIdentity(this.project),
              requested.map((file) =>
                preparationKey(file, scope.boundary, false),
              ),
            )
          : undefined;
    const restored =
      scope &&
      this.#history &&
      observeWork(currentProfile(), 'svelte-component-replay', () =>
        this.#history?.restore(),
      );
    if (restored) {
      for (const [key, entry] of restored.files)
        this.#preparedByFileName.set(key, entry);
      this.#history = undefined;
      return;
    }
    const candidateTexts = new Map<
      string,
      { reads: EpochInputs; text: string }
    >();
    let requiresBuild = this.#sharedComponentProgram === undefined;
    for (const filePath of requested) {
      const reads = new EpochInputs();
      try {
        const text = reads.run(() => this.#readSourceText(filePath));
        candidateTexts.set(filePath, { reads, text });
        if (this.#sharedComponents.get(filePath)?.sourceText !== text) {
          requiresBuild = true;
        }
      } catch {
        // Leave broken/unreadable components out of the shared Program so
        // per-file prepare() reports the exact materialization failure.
      }
    }
    if (!requiresBuild || candidateTexts.size === 0) return;
    const targetFiles = new Set([
      ...this.#sharedComponents.keys(),
      ...candidateTexts.keys(),
    ]);
    const resolution = this.#getSharedResolution();
    const entries = new Map<string, SharedComponentEntry>();
    const scripts: GeneratedSemanticScript[] = [];
    for (const filePath of targetFiles) {
      const existing = this.#sharedComponents.get(filePath);
      const candidate = candidateTexts.get(filePath);
      if (
        existing !== undefined &&
        (candidate === undefined || existing.sourceText === candidate.text)
      ) {
        entries.set(filePath, existing);
        scripts.push(existing.generated);
        continue;
      }
      const reads = new EpochInputs();
      try {
        const entry = reads.run(() => {
          candidate?.reads.publish();
          const sourceText = candidate?.text ?? this.#readSourceText(filePath);
          const generatedOutput = transformSvelteComponent(
            filePath,
            sourceText,
            this.project.svelteOptions?.namespace,
            this.toolchain,
            this.#transforms,
          );
          const generated = createGeneratedSemanticScript({
            filePath,
            generated: generatedOutput,
            project: this.project,
            resolution,
            toolchain: this.toolchain,
          });
          return { generated, reads, sourceText };
        });
        entries.set(filePath, entry);
        scripts.push(entry.generated);
      } catch {
        // Skip broken components from the shared Program; prepare() will
        // re-run and surface the exact error for that file alone.
      }
    }
    if (scripts.length === 0) return;
    this.#disposeSharedComponentProgram();
    const programReads = new EpochInputs();
    const bounded = programReads.run(() =>
      createBoundedProgram({
        generatedScripts: scripts,
        onUntrackedRead: this.#history?.invalidate,
        overlayReads: this.#history?.overlayReads,
        project: this.project,
        toolchain: this.toolchain,
      }),
    );
    for (const [filePath, entry] of entries) {
      this.#sharedComponents.set(filePath, entry);
    }
    this.#sharedComponentProgram = {
      bounded,
      projectionCache: new Map(),
      reads: programReads,
      supportSnapshot: { files: new Map() },
    };
  }

  prepare(
    fileName: string,
    managedOutputLookup?: ManagedOutputDeclarationLookup,
    supportInputBoundary?: WorkspaceSourceBoundary,
    shouldIncludeRuntimeOnly?: boolean,
  ): SvelteDependencyPreparation {
    this.assertActive();
    const normalized = normalizeAbsolutePath(fileName);
    const sourceText = this.#readSourceText(normalized);
    const cache = this.#getPreparationCache(managedOutputLookup);
    const key = preparationKey(
      normalized,
      supportInputBoundary?.identity,
      shouldIncludeRuntimeOnly,
    );
    const cached = cache.get(key);
    if (cached?.sourceText === sourceText) {
      cached.reads.publish();
      return cached.preparation;
    }
    const observer = currentProfile();
    const preparedComponent = this.#getPreparedComponent(
      normalized,
      sourceText,
    );
    const request = {
      filePath: normalized,
      includeRuntimeOnly: shouldIncludeRuntimeOnly,
      supportInputBoundary,
      managedOutputLookup,
      preparedComponent,
      project: this.project,
      resolution: this.#getSharedResolution(),
      singleBase: this.#lastSingleBase,
      sourceText,
      toolchain: this.toolchain,
      transforms: this.#transforms,
    };
    const reads = new EpochInputs();
    const preparation = reads.collect(() =>
      observer === undefined
        ? prepareSvelteSemanticDependencies(request)
        : observeWork(
            observer,
            'svelte-component-preparation',
            () => prepareSvelteSemanticDependencies(request),
            this.profileScope(observer),
          ),
    );
    const entry = { preparation, reads, sourceText };
    cache.set(key, entry);
    if (!managedOutputLookup && !shouldIncludeRuntimeOnly && this.#history) {
      if (preparedComponent) this.#history.capture(key, entry);
      else this.#history.invalidate();
    }
    return preparation;
  }

  runtimeProgram(occurrence: ImportRecord): SvelteBoundedProgram {
    this.assertActive();
    const shared = this.#sharedComponentProgram;
    if (
      this.#boundedProgram !== undefined ||
      !shared?.bounded.canReuseNativeRequest(occurrence)
    )
      return this.boundedProgram;
    shared.reads.publish();
    return shared.bounded;
  }

  get boundedProgram(): ReturnType<typeof createBoundedProgram> {
    this.assertActive();
    if (this.#boundedProgram !== undefined) {
      this.#boundedProgramReads?.publish();
      return this.#boundedProgram;
    }
    const reads = new EpochInputs();
    this.#boundedProgram = reads.collect(() =>
      createBoundedProgram({
        onUntrackedRead: this.#history?.invalidate,
        overlayReads: this.#history?.overlayReads,
        project: this.project,
        toolchain: this.toolchain,
      }),
    );
    this.#boundedProgramReads = reads;
    return this.#boundedProgram;
  }

  observeNativeComponentRequests(scope?: ComponentScope): SvelteNativeImport[] {
    this.assertActive();
    const collect = () =>
      observeSvelteNativeComponentRequests(
        this.project,
        this.toolchain,
        () => this.boundedProgram,
      );
    if (
      !scope ||
      this.#boundedProgram ||
      this.#sharedResolution ||
      this.#preparedByFileName.size > 0
    )
      return collect();

    const keys = this.project.fileNames.flatMap((file) =>
      file.toLowerCase().endsWith('.svelte')
        ? [preparationKey(file, scope.boundary), preparationKey(file)]
        : [],
    );
    const history = componentHistory(
      scope,
      this.project,
      this.toolchain,
      projectIdentity(this.project, 'consumer'),
      keys,
      'consumer',
    );
    if (!history) return collect();
    const restored = history.restore();
    if (restored?.native) {
      restored.reads.publish();
      this.#restoredConsumer = true;
      for (const [key, entry] of restored.files)
        this.#preparedByFileName.set(key, entry);
      const observer = currentProfile();
      observer?.metric(
        'daemon.svelte-consumer.reused',
        ['project', observer.project(this.project.configPath)],
        'calls',
        1,
      );
      return restored.native;
    }
    this.#history = history;
    const reads = new EpochInputs();
    const native = reads.collect(collect);
    history.captureNative(native, reads);
    return native;
  }

  profileScope(
    observer: ReturnType<typeof currentProfile>,
  ): ProfileScope | undefined {
    if (observer === undefined) return undefined;
    return profileContextScope(observer, {
      instance: this,
      configPath: this.project.configPath,
      checker: 'svelte-check',
      provider: 'svelte',
      role: 'source',
    });
  }

  assertActive(): void {
    if (this.#disposed)
      throw new Error('Svelte semantic context was disposed.');
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    const observer = currentProfile();
    observeWork(
      observer,
      'svelte-context-dispose',
      () => {
        this.#preparedByFileName.clear();
        this.#history = undefined;
        this.#disposeSharedComponentProgram();
        this.#lastSingleBase.current?.bounded.compilerRequests.dispose();
        this.#lastSingleBase.current = undefined;
        this.#sharedResolution = undefined;
        this.#boundedProgram?.compilerRequests.dispose();
        this.#boundedProgram = undefined;
        this.#boundedProgramReads = undefined;
      },
      priorProfileContextScope(observer, this),
    );
  }
}

function defaultMaxSvelteCachedContexts(): number {
  const budgetSlots = Math.floor(
    availableEvidenceMemoryBytes() / (128 * 1024 ** 2),
  );
  return Math.max(4, Math.min(24, budgetSlots));
}

export class SvelteSemanticContextManager {
  readonly #toolchainByRoot = new Map<string, SvelteSemanticToolchain>();

  readonly #transforms: SvelteTransformCache = new Map();

  #transformGeneration: number | undefined;

  readonly #contexts = new Map<string, SvelteSemanticContext>();

  readonly #configuredMaxCachedContexts: number | undefined;

  #disposed = false;

  constructor(options: { maxCachedContexts?: number } = {}) {
    this.#configuredMaxCachedContexts = options.maxCachedContexts;
  }

  #maxCachedContexts(): number {
    return (
      this.#configuredMaxCachedContexts ?? defaultMaxSvelteCachedContexts()
    );
  }

  private assertActive(): void {
    if (this.#disposed) {
      throw new Error('Svelte semantic context manager was disposed.');
    }
  }

  private getReusableActive(
    identity: string,
  ): SvelteSemanticContext | undefined {
    const cached = this.#contexts.get(identity);
    if (cached === undefined) return undefined;
    cached.assertActive();
    // Refresh LRU order.
    this.#contexts.delete(identity);
    this.#contexts.set(identity, cached);
    return cached;
  }

  private getToolchain(packageRootDirectory: string): SvelteSemanticToolchain {
    const cached = this.#toolchainByRoot.get(packageRootDirectory);
    if (cached !== undefined) return cached;
    const toolchain = resolveSvelteSemanticToolchain(packageRootDirectory);
    this.#toolchainByRoot.set(packageRootDirectory, toolchain);
    return toolchain;
  }

  acquire(project: SvelteSemanticProject): SvelteSemanticContext {
    this.assertActive();
    const identity = projectIdentity(project);
    const active = this.getReusableActive(identity);
    if (active !== undefined) return active;
    if (this.#transformGeneration !== project.generation) {
      for (const context of this.#contexts.values()) context.dispose();
      this.#contexts.clear();
      // transformSvelteComponent keys strictly on sourceText + compiler/version/options,
      // so retaining #transforms across generation bumps avoids redundant svelte2tsx parses.
      this.#transformGeneration = project.generation;
    }
    const maxContexts = this.#maxCachedContexts();
    while (this.#contexts.size >= maxContexts) {
      const oldest = this.#contexts.keys().next().value;
      if (oldest === undefined) break;
      this.#contexts.get(oldest)?.dispose();
      this.#contexts.delete(oldest);
    }
    const packageRootDirectory = normalizeAbsolutePath(project.packageRootDir);
    const observer = currentProfile();
    const projectId = observer?.project(project.configPath);
    const created = observeWork(
      observer,
      'svelte-context-create',
      () => {
        const toolchain = this.getToolchain(packageRootDirectory);
        return new SvelteSemanticContext({
          project: configureSourceProject(project, toolchain),
          toolchain,
          transforms: this.#transforms,
        });
      },
      projectId === undefined ? undefined : ['project', projectId],
    );
    created.profileScope(observer);
    this.#contexts.set(identity, created);
    return created;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const context of this.#contexts.values()) context.dispose();
    this.#contexts.clear();
    this.#toolchainByRoot.clear();
    this.#transforms.clear();
  }
}

function preparationKey(
  fileName: string,
  boundary?: string,
  shouldIncludeRuntimeOnly?: boolean,
): string {
  return JSON.stringify([
    fileName,
    boundary,
    shouldIncludeRuntimeOnly ?? false,
  ]);
}
