import type {
  AstroLanguage,
  AstroMaterializedProject,
  AstroSemanticProject,
  AstroSemanticToolchain,
  AstroServiceScript,
  AstroSourceScript,
  AstroUri,
} from '#checkers';
import {
  createAstroMaterializedIdentity,
  materializeAstroSemanticProject,
  resolveAstroSemanticToolchain,
} from '#checkers';
import { observeAnalysisRead, readAnalysisInput } from '#utils/analysis-input';
import { configFileStamp, readStampedConfig } from '#utils/config-file-stamp';
import { normalizeAbsolutePath } from '#utils/path';
import { readPhysicalTypeScriptContent } from '#utils/typescript-bom';
import type { GovernanceRootBase } from '#utils/workspace-root';
import path from 'pathe';
import type ts from 'typescript';
import {
  currentProfile,
  type ProfileScope,
} from '../../application/analysis/observability';
import { isUnpatchedTypeScriptReadFile } from '../../checker/astro-semantic-runtime';
import { recordBatchProgram } from '../analysis-cache/batch-observation';
import { EpochInputReplay, EpochInputs } from '../analysis-cache/epoch-inputs';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import {
  observeWork,
  priorProfileContextScope,
  profileContextScope,
} from '../analysis-profile';
import { createBoundedLanguageServiceHost } from '../framework-semantic/bounded-host';
import { FrameworkCompilerRequests } from '../framework-semantic/compiler-requests';
import type { FrameworkRuntimeModuleResolver } from '../framework-semantic/runtime-dependencies';
import { createVolarRuntimeResolution } from '../framework-semantic/volar-runtime-resolution';
import type { ImportAnalysisMetricsRecorder } from '../import-analysis/types';
import { observedCompilerSystem } from '../typescript-semantic/observed-resolution-host';
import { createWorkspaceSourceBoundary } from '../typescript-semantic/workspace-source-boundary';
import {
  type AstroPreparedEntry,
  type AstroProgramReadsEntry,
  AstroSemanticCacheStore,
} from './cache';
import type {
  AstroMaterializedServiceScript,
  AstroServiceScriptDescriptor,
} from './context-host';
import {
  canReuseAstroContext,
  createAstroLanguage,
  createAstroProjectHost,
  getAstroLanguageId,
  getAstroServiceScriptDescriptors,
  materializeAstroServiceScripts,
  recordAstroMetric,
  resolveAstroModuleNameLiterals,
} from './context-host';
import {
  type AstroToolsMemoEntry,
  capturePersistedAstroProject,
  createPersistentAstroIdentity,
  tryRestorePersistedAstroProject,
} from './persistence';

export type {
  AstroMaterializedServiceScript,
  AstroServiceScriptDescriptor,
} from './context-host';

interface SnapshotEntry {
  snapshot: ts.IScriptSnapshot;
  text: string;
}

export type { AstroPreparedEntry } from './cache';

export type AstroSemanticToolchainResolver = (
  packageRootDirectory: string,
) => AstroSemanticToolchain;

export class AstroSemanticContext {
  readonly #scriptRegistry = new Map<AstroUri, AstroSourceScript>();
  readonly #snapshots = new Map<string, SnapshotEntry>();
  readonly #uriByFileName = new Map<string, AstroUri>();
  readonly #preparations = new Map<string, AstroPreparedEntry>();
  readonly #contextReads = new EpochInputs();
  readonly #onProgramCreated:
    | ((entry: AstroProgramReadsEntry) => void)
    | undefined;
  #languageService: ts.LanguageService | undefined;
  readonly #boundedHost: ReturnType<typeof createBoundedLanguageServiceHost>;
  readonly #getExtraServiceScript:
    | ((fileName: string) => AstroServiceScript | undefined)
    | undefined;
  #program: ts.Program | undefined;
  #disposed = false;
  readonly identity: string;
  readonly compilerRequests: FrameworkCompilerRequests;
  readonly resolveRuntimeModule: FrameworkRuntimeModuleResolver;
  readonly language: AstroLanguage;
  readonly languageServiceHost: ts.LanguageServiceHost;
  readonly project: AstroMaterializedProject;
  readonly toolchain: AstroSemanticToolchain;
  constructor(options: {
    onProgramCreated?: (entry: AstroProgramReadsEntry) => void;
    project: AstroMaterializedProject;
    toolchain: AstroSemanticToolchain;
  }) {
    this.#onProgramCreated = options.onProgramCreated;
    this.project = options.project;
    this.compilerRequests = new FrameworkCompilerRequests(
      options.toolchain.tsModule,
      options.project.seed.configPath,
    );
    this.toolchain = options.toolchain;
    this.identity = createAstroMaterializedIdentity(options);
    this.language = createAstroLanguage({
      scriptRegistry: this.#scriptRegistry,
      sync: (id) => this.#syncScript(id),
      toolchain: options.toolchain,
    });
    const runtime = createVolarRuntimeResolution(options.toolchain.tsModule);
    const { getExtraServiceScript, languageServiceHost: host } =
      options.toolchain.volarTypeScript.createLanguageServiceHost(
        runtime.compiler,
        observedCompilerSystem(
          options.toolchain.tsModule,
          options.project.seed.configPath,
        ),
        this.language,
        (fileName) => this.asUri(fileName),
        createAstroProjectHost(options.project),
      );
    this.#getExtraServiceScript = getExtraServiceScript;
    options.toolchain.astroCore.addAstroTypes(
      options.toolchain.astroInstall,
      options.toolchain.tsModule,
      host,
    );
    this.languageServiceHost = host;
    const resolveRuntime = host.resolveModuleNameLiterals?.bind(host);
    this.resolveRuntimeModule = (source, literal, occurrence) =>
      runtime.resolve(
        resolveRuntime,
        this.program,
        source,
        literal,
        occurrence,
      );
    this.#boundedHost = createBoundedLanguageServiceHost({
      observeModule: (input) => this.compilerRequests.observe(input),
      observeType: (input) => this.compilerRequests.observeType(input),
      observeOptions: (input) => this.compilerRequests.observeOptions(input),
      host,
      tsModule: options.toolchain.tsModule,
      project: {
        configPath: options.project.seed.configPath,
        fileNames: host.getScriptFileNames(),
        options: host.getCompilationSettings(),
        projectReferences: host.getProjectReferences?.(),
        workspaceSourceBoundary: createWorkspaceSourceBoundary([]),
      },
    });
  }
  #deleteRegisteredScripts(): void {
    for (const uri of this.#uriByFileName.values()) {
      this.language.scripts.delete(uri);
    }
  }
  #disposeLanguageService(): void {
    this.#languageService?.dispose();
    this.#languageService = undefined;
  }
  #getLanguageService(): ts.LanguageService {
    if (this.#languageService === undefined) {
      this.#languageService = this.toolchain.tsModule.createLanguageService(
        this.#boundedHost.host,
      );
    }
    return this.#languageService;
  }
  #deleteScript(id: AstroUri, fileName: string): void {
    if (this.#snapshots.delete(fileName)) this.language.scripts.delete(id);
  }
  #hasCurrentSnapshot(fileName: string, text: string): boolean {
    return this.#snapshots.get(fileName)?.text === text;
  }
  #readScriptText(fileName: string): string | undefined {
    const read = () => this.toolchain.tsModule.sys.readFile(fileName);
    if (!isUnpatchedTypeScriptReadFile(this.toolchain.tsModule.sys))
      return readAnalysisInput(fileName, read, 'typescript-content');
    const { value, configStamp } = readStampedConfig(
      fileName,
      read,
      configFileStamp(fileName),
    );
    observeAnalysisRead({
      path: fileName,
      key: JSON.stringify(['typescript-content', fileName, 'physical']),
      descriptor: {
        kind: 'typescript-content',
        path: fileName,
        reader: 'physical',
      },
      configStamp,
      value,
      read: () => readPhysicalTypeScriptContent(fileName),
    });
    return value;
  }
  #syncScript(id: AstroUri): void {
    const fileName = normalizeAbsolutePath(id.fsPath);
    const syncReads =
      this.#onProgramCreated === undefined ? undefined : new EpochInputs();
    const readText = () =>
      this.#snapshots.get(fileName)?.text ?? this.#readScriptText(fileName);
    // A context owns one input view; missing/throwing reads remain retryable.
    const text =
      syncReads === undefined ? readText() : syncReads.collect(readText);
    if (text === undefined) {
      this.#deleteScript(id, fileName);
      return;
    }
    if (syncReads !== undefined) {
      this.#contextReads.run(() => {
        syncReads.publish();
      });
    }
    if (/\.(?:svelte|vue)$/u.test(fileName)) {
      const editorRead = () => {
        // Astro resolves the editor integration relative to this physical component,
        // outside the Compiler host. Its package lookups have no cross-process proof.
        observeAnalysisRead({
          key: JSON.stringify(['astro-editor-integration', fileName]),
          path: fileName,
          value: true,
          read: () => true,
        });
      };
      if (this.#onProgramCreated === undefined) editorRead();
      else this.#contextReads.collect(editorRead);
    }
    if (this.#hasCurrentSnapshot(fileName, text)) return;
    const snapshot = this.toolchain.tsModule.ScriptSnapshot.fromString(text);
    this.#snapshots.set(fileName, { snapshot, text });
    this.language.scripts.set(id, snapshot, getAstroLanguageId(fileName));
  }
  #createProgram(): ts.Program {
    const observer = currentProfile();
    const scope = this.profileScope(observer);
    let pass = 0;
    do {
      this.#boundedHost.begin();
      const passNumber = ++pass;
      const passReads = new EpochInputs();
      recordBatchProgram();
      const program = passReads.collect(() =>
        observer === undefined
          ? this.#requireProgram()
          : observeWork(
              observer,
              'astro-program-create',
              () => this.#requireProgram(),
              scope,
              passNumber,
              'computed',
            ),
      );
      if (!this.#boundedHost.needsRebuild()) {
        if (this.#onProgramCreated !== undefined) {
          const combined = new EpochInputs();
          combined.run(() => {
            this.#contextReads.publish();
            passReads.publish();
          });
          const defaultLibraryFile =
            this.toolchain.tsModule.getDefaultLibFilePath(
              this.project.snapshot.compilerOptions,
            );
          this.#onProgramCreated({
            defaultLibDir: normalizeAbsolutePath(
              path.dirname(defaultLibraryFile),
            ),
            loadedFiles: new Set(
              program
                .getSourceFiles()
                .map((source) => normalizeAbsolutePath(source.fileName)),
            ),
            reads: combined,
          });
        }
        return program;
      }
      this.#disposeLanguageService();
    } while (true);
  }
  #requireProgram(): ts.Program {
    const program = this.#getLanguageService().getProgram();
    if (program === undefined)
      throw new Error('Astro Language Service did not create a Program.');
    return program;
  }
  profileScope(
    observer: ReturnType<typeof currentProfile>,
  ): ProfileScope | undefined {
    if (observer === undefined) return undefined;
    return profileContextScope(observer, {
      instance: this,
      configPath: this.project.seed.configPath,
      checker: 'astro',
      provider: 'astro',
      role: 'source',
    });
  }
  get program(): ts.Program {
    this.assertActive();
    this.#program ??= this.#createProgram();
    return this.#program;
  }
  asUri(fileName: string): AstroUri {
    const normalized = normalizeAbsolutePath(fileName);
    const cached = this.#uriByFileName.get(normalized);
    if (cached !== undefined) return cached;
    const uri = this.toolchain.vscodeUri.URI.file(normalized);
    this.#uriByFileName.set(normalized, uri);
    return uri;
  }
  getServiceScriptDescriptors(
    fileName: string,
  ): AstroServiceScriptDescriptor[] {
    this.assertActive();
    const normalized = normalizeAbsolutePath(fileName);
    const sourceScript = this.language.scripts.get(
      this.asUri(normalized),
      true,
      true,
    );
    if (sourceScript === undefined) return [];
    return getAstroServiceScriptDescriptors({
      fileName: normalized,
      sourceScript,
    });
  }
  getServiceScripts(fileName: string): AstroMaterializedServiceScript[] {
    return materializeAstroServiceScripts(
      this.getServiceScriptDescriptors(fileName),
      this.toolchain,
    );
  }
  isUnregisteredExtraServiceScript(fileName: string): boolean {
    return (
      this.#getExtraServiceScript !== undefined &&
      this.#getExtraServiceScript(fileName) === undefined
    );
  }
  resolveModuleNameLiterals(
    literals: readonly ts.StringLiteralLike[],
  ): ReadonlyMap<
    ts.StringLiteralLike,
    ts.ResolvedModuleWithFailedLookupLocations
  > {
    this.assertActive();
    return resolveAstroModuleNameLiterals({
      languageServiceHost: this.languageServiceHost,
      literals,
    });
  }
  getPrepared(key: string): AstroPreparedEntry | undefined {
    this.assertActive();
    return this.#preparations.get(key);
  }
  setPrepared(key: string, entry: AstroPreparedEntry): void {
    this.assertActive();
    this.#preparations.set(key, entry);
  }
  assertActive(): void {
    if (this.#disposed) {
      throw new Error('Astro semantic context was disposed.');
    }
  }
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    const observer = currentProfile();
    observeWork(
      observer,
      'astro-context-dispose',
      () => {
        this.compilerRequests.dispose();
        this.#disposeLanguageService();
        this.#program = undefined;
        this.#deleteRegisteredScripts();
        this.#snapshots.clear();
        this.#scriptRegistry.clear();
        this.#uriByFileName.clear();
        this.#preparations.clear();
      },
      priorProfileContextScope(observer, this),
    );
  }
}

export class AstroSemanticContextManager {
  readonly #analysisCache: NativeAnalysisCache | undefined;
  readonly #metrics: ImportAnalysisMetricsRecorder | undefined;
  readonly #resolveToolchain: AstroSemanticToolchainResolver;
  readonly #toolchainByRoot = new Map<string, AstroSemanticToolchain>();
  readonly #contexts: AstroSemanticContext[] = [];
  readonly #maxCachedContexts = 4;
  readonly #restoreAttempted = new Set<string>();
  readonly #restoreReplay = new EpochInputReplay();
  readonly #toolsMemo = new Map<string, AstroToolsMemoEntry | null>();
  readonly #trackedProjects = new Map<
    string,
    {
      dirty: boolean;
      identity: string;
      project: AstroSemanticProject;
    }
  >();
  readonly #unregisterCollector: (() => void) | undefined;
  #disposed = false;
  readonly cache: AstroSemanticCacheStore = new AstroSemanticCacheStore();
  constructor(
    options: {
      analysisCache?: NativeAnalysisCache;
      metrics?: ImportAnalysisMetricsRecorder;
      resolveToolchain?: AstroSemanticToolchainResolver;
      governanceRoot?: GovernanceRootBase;
    } = {},
  ) {
    this.#analysisCache = options.analysisCache;
    this.#metrics = options.metrics;
    this.#resolveToolchain =
      options.resolveToolchain ??
      ((directory) =>
        resolveAstroSemanticToolchain(
          directory,
          directory === options.governanceRoot?.rootDir
            ? options.governanceRoot.manifest
            : undefined,
        ));
    this.#unregisterCollector = this.#analysisCache?.astro.registerCollector(
      () => this.#flushPersistedProjects(),
    );
  }
  #flushPersistedProjects(): void {
    const analysisCache = this.#analysisCache;
    if (analysisCache === undefined || this.#disposed) return;
    for (const entry of this.#trackedProjects.values()) {
      if (!entry.dirty) continue;
      const record = capturePersistedAstroProject({
        analysisCache,
        cache: this.cache,
        identity: entry.identity,
        project: entry.project,
        toolsMemo: this.#toolsMemo,
      });
      if (record === undefined) continue;
      analysisCache.astro.retain(record.configPath, record);
      entry.dirty = false;
    }
  }
  #disposeContext(context: AstroSemanticContext): void {
    context.dispose();
    recordAstroMetric({
      metrics: this.#metrics,
      name: 'astro-context-dispose',
    });
  }
  #disposeAll(): void {
    for (const context of this.#contexts) this.#disposeContext(context);
    this.#contexts.length = 0;
  }
  #findReusable(
    project: AstroSemanticProject,
    toolchain: AstroSemanticToolchain,
  ): AstroSemanticContext | undefined {
    for (let index = this.#contexts.length - 1; index >= 0; index -= 1) {
      const candidate = this.#contexts[index]!;
      const reusable = { active: candidate, project, toolchain };
      if (!canReuseAstroContext(reusable)) continue;
      reusable.active.assertActive();
      if (index !== this.#contexts.length - 1) {
        this.#contexts.splice(index, 1);
        this.#contexts.push(reusable.active);
      }
      return reusable.active;
    }
    return undefined;
  }
  #evictStaleOrExcess(project: AstroSemanticProject): void {
    const seed = project.seed;
    for (let index = this.#contexts.length - 1; index >= 0; index -= 1) {
      const candidate = this.#contexts[index]!;
      if (
        candidate.project.seed.configPath !== seed.configPath ||
        candidate.project.seed.packageRootDir !== seed.packageRootDir
      )
        continue;
      this.#contexts.splice(index, 1);
      this.#disposeContext(candidate);
    }
    while (this.#contexts.length >= this.#maxCachedContexts) {
      const oldest = this.#contexts.shift();
      if (oldest !== undefined) this.#disposeContext(oldest);
    }
  }
  #getToolchain(packageRootDirectory: string): AstroSemanticToolchain {
    const root = normalizeAbsolutePath(packageRootDirectory);
    const cached = this.#toolchainByRoot.get(root);
    if (cached !== undefined) return cached;
    const toolchain = this.#resolveToolchain(root);
    this.#toolchainByRoot.set(root, toolchain);
    return toolchain;
  }
  #assertActive(): void {
    if (this.#disposed) {
      throw new Error('Astro semantic context manager was disposed.');
    }
  }
  tryRestore(project: AstroSemanticProject): boolean {
    this.#assertActive();
    const analysisCache = this.#analysisCache;
    if (analysisCache === undefined) return false;
    const projectId = project.seed.id;
    if (this.#restoreAttempted.has(projectId)) {
      return this.#trackedProjects.has(projectId);
    }
    this.#restoreAttempted.add(projectId);
    const configPath = normalizeAbsolutePath(project.seed.configPath);
    const record = analysisCache.astro.readCandidate(configPath);
    if (record === undefined) return false;
    try {
      const toolchain = this.#getToolchain(project.seed.packageRootDir);
      const materialized = materializeAstroSemanticProject(project, toolchain);
      const identity = createPersistentAstroIdentity({
        materialized,
        toolchain,
      });
      const restored = tryRestorePersistedAstroProject({
        analysisCache,
        cache: this.cache,
        identity,
        project,
        record,
        replay: this.#restoreReplay,
      });
      if (restored === undefined) return false;
      this.#trackedProjects.set(projectId, {
        dirty: false,
        identity,
        project,
      });
      return true;
    } catch {
      return false;
    }
  }
  hasActiveContext(project: AstroSemanticProject): boolean {
    this.#assertActive();
    const root = normalizeAbsolutePath(project.seed.packageRootDir);
    const toolchain = this.#toolchainByRoot.get(root);
    return (
      toolchain !== undefined &&
      this.#contexts.some((candidate) =>
        canReuseAstroContext({ active: candidate, project, toolchain }),
      )
    );
  }
  replayProgramReads(
    project: AstroSemanticProject,
    rootFiles: readonly string[],
    callerDefaultLibraryDirectory?: string,
  ): boolean {
    this.#assertActive();
    this.tryRestore(project);
    const entry = this.cache.getProgramReads(project.seed.id);
    if (entry === undefined) return false;
    const callerLibraryDirectory =
      callerDefaultLibraryDirectory === undefined
        ? undefined
        : normalizeAbsolutePath(callerDefaultLibraryDirectory);
    for (const file of rootFiles) {
      const normalized = normalizeAbsolutePath(file);
      if (entry.loadedFiles.has(normalized)) continue;
      const baseName = path.basename(normalized);
      const astroLibraryPath = normalizeAbsolutePath(
        path.join(entry.defaultLibDir, baseName),
      );
      if (
        callerLibraryDirectory !== undefined &&
        normalizeAbsolutePath(path.dirname(normalized)) ===
          callerLibraryDirectory &&
        /^lib(?:\.[^/]+)?\.d\.ts$/u.test(baseName) &&
        entry.loadedFiles.has(astroLibraryPath)
      ) {
        continue;
      }
      return false;
    }
    entry.reads.publish();
    return true;
  }
  acquire(project: AstroSemanticProject): AstroSemanticContext {
    this.#assertActive();
    const toolchain = this.#getToolchain(project.seed.packageRootDir);
    const reusable = this.#findReusable(project, toolchain);
    if (reusable !== undefined) {
      const tracked = this.#trackedProjects.get(project.seed.id);
      if (tracked !== undefined) tracked.dirty = true;
      recordAstroMetric({
        metrics: this.#metrics,
        name: 'astro-context-reuse',
      });
      return reusable;
    }
    const observer = currentProfile();
    const projectId = observer?.project(project.seed.configPath);
    const created = observeWork(
      observer,
      'astro-context-create',
      () => {
        const materializedProject = materializeAstroSemanticProject(
          project,
          toolchain,
        );
        if (this.#analysisCache !== undefined) {
          this.#trackedProjects.set(project.seed.id, {
            dirty: true,
            identity: createPersistentAstroIdentity({
              materialized: materializedProject,
              toolchain,
            }),
            project,
          });
        }
        this.#evictStaleOrExcess(project);
        return new AstroSemanticContext({
          onProgramCreated: (entry) => {
            this.cache.setProgramReads(project.seed.id, entry);
          },
          project: materializedProject,
          toolchain,
        });
      },
      projectId === undefined ? undefined : ['project', projectId],
    );
    created.profileScope(observer);
    this.#contexts.push(created);
    recordAstroMetric({
      metrics: this.#metrics,
      name: 'astro-context-materialize',
    });
    return created;
  }
  dispose(): void {
    if (this.#disposed) return;
    this.#flushPersistedProjects();
    this.#disposed = true;
    this.#unregisterCollector?.();
    this.#disposeAll();
    this.#toolchainByRoot.clear();
    this.#trackedProjects.clear();
    this.#restoreAttempted.clear();
    this.#toolsMemo.clear();
    this.cache.clear();
  }
}
