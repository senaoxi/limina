import { readAnalysisInput } from '#utils/analysis-input';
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
import type { FrameworkCompilerRequest } from '../framework-semantic/compiler-requests';
import type { FrameworkSemanticDependencyPreparation } from '../framework-semantic/contracts';
import type { ManagedOutputDeclarationLookup } from '../import-graph/managed-output-provider';
import type { WorkspaceSourceBoundary } from '../typescript-semantic';
import {
  createBoundedProgram,
  nativeSvelteRequestRoots,
  observeSvelteNativeComponentRequests,
} from './generated-script';
import {
  prepareSvelteSemanticDependencies,
  type SvelteComponentBasePreparation,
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
import type { SvelteTransformCache } from './transform';
import type { SvelteSemanticProject } from './types';

type SvelteDependencyPreparation = FrameworkSemanticDependencyPreparation;

interface PreparedFile {
  preparation: SvelteDependencyPreparation;
  sourceText: string;
}

function projectIdentity(project: SvelteSemanticProject): string {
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
    virtualFiles: svelteVirtualFilesIdentity(project.virtualFiles),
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

  readonly #baseByFileName = new Map<string, SvelteComponentBasePreparation>();

  readonly #transforms: SvelteTransformCache;

  #disposed = false;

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

  prepare(
    fileName: string,
    managedOutputLookup?: ManagedOutputDeclarationLookup,
    supportInputBoundary?: WorkspaceSourceBoundary,
    shouldIncludeRuntimeOnly?: boolean,
  ): SvelteDependencyPreparation {
    this.assertActive();
    const normalized = normalizeAbsolutePath(fileName);
    const sourceText =
      this.project.virtualFiles?.get(normalized) ??
      readAnalysisInput(normalized, () => readFileSync(normalized, 'utf8'));
    const cache = this.#getPreparationCache(managedOutputLookup);
    const key = preparationKey(
      normalized,
      supportInputBoundary,
      shouldIncludeRuntimeOnly,
    );
    const cached = cache.get(key);
    if (cached?.sourceText === sourceText) return cached.preparation;
    const observer = currentProfile();
    const request = {
      filePath: normalized,
      includeRuntimeOnly: shouldIncludeRuntimeOnly,
      supportInputBoundary,
      managedOutputLookup,
      project: this.project,
      sourceText,
      toolchain: this.toolchain,
      transforms: this.#transforms,
      baseCache: this.#baseByFileName,
    };
    const preparation =
      observer === undefined
        ? prepareSvelteSemanticDependencies(request)
        : observeWork(
            observer,
            'svelte-component-preparation',
            () => prepareSvelteSemanticDependencies(request),
            this.profileScope(observer),
          );
    cache.set(key, { preparation, sourceText });
    return preparation;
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
        physicalRequestRoots: nativeSvelteRequestRoots(this.project),
        project: this.project,
        toolchain: this.toolchain,
      }),
    );
    this.#boundedProgramReads = reads;
    return this.#boundedProgram;
  }

  observeNativeComponentRequests(): FrameworkCompilerRequest[] {
    this.assertActive();
    return observeSvelteNativeComponentRequests(
      this.project,
      this.toolchain,
      () => this.boundedProgram,
    );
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
        for (const base of this.#baseByFileName.values())
          base.bounded.compilerRequests.dispose();
        this.#baseByFileName.clear();
        this.#boundedProgram?.compilerRequests.dispose();
        this.#boundedProgram = undefined;
        this.#boundedProgramReads = undefined;
      },
      priorProfileContextScope(observer, this),
    );
  }
}

export class SvelteSemanticContextManager {
  readonly #toolchainByRoot = new Map<string, SvelteSemanticToolchain>();

  readonly #transforms: SvelteTransformCache = new Map();

  #transformGeneration: number | undefined;

  readonly #contexts = new Map<string, SvelteSemanticContext>();

  readonly #maxCachedContexts = 4;

  #disposed = false;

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
      this.#transforms.clear();
      this.#transformGeneration = project.generation;
    }
    while (this.#contexts.size >= this.#maxCachedContexts) {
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
  boundary?: WorkspaceSourceBoundary,
  shouldIncludeRuntimeOnly?: boolean,
): string {
  return JSON.stringify([
    fileName,
    boundary?.identity,
    shouldIncludeRuntimeOnly ?? false,
  ]);
}
