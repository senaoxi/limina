import type {
  VolarLanguage,
  VolarSourceScript,
  VueLanguageServiceHost,
  VueProjectSemanticIdentity,
} from '#checkers';
import { cloneCompilerOptions } from '#utils/compiler-options';
import { configFileStamp } from '#utils/config-file-stamp';
import { isPathInsideDirectory, normalizeAbsolutePath } from '#utils/path';
import path from 'node:path';
import type ts from 'typescript';
import {
  currentProfile,
  type ProfileScope,
} from '../../application/analysis/observability';
import {
  createVueOverlaySystem,
  parseVueConfigWithToolchain,
} from '../../checker/vue-semantic-identity';
import { createUnsupportedVueToolchainCompatibilityError } from '../../checker/vue-semantic-toolchain';
import { recordBatchProgram } from '../analysis-cache/batch-observation';
import { observeVueExecutionSystem } from '../analysis-cache/vue-execution-inputs';
import type { VueInputTrace } from '../analysis-cache/vue-inputs';
import {
  observeWork,
  priorProfileContextScope,
  profileContextScope,
} from '../analysis-profile';
import { declarationLoadingCeiling } from '../declaration-governance/loading';
import {
  createBoundedLanguageServiceHost,
  type ObserveBoundedInputs,
} from '../framework-semantic/bounded-host';
import { FrameworkCompilerRequests } from '../framework-semantic/compiler-requests';
import type { FrameworkRuntimeModuleResolver } from '../framework-semantic/runtime-dependencies';
import { createVolarRuntimeResolution } from '../framework-semantic/volar-runtime-resolution';
import { traceProgramCreation } from '../incremental-program';
import { compilerPathPolicy } from '../typescript-semantic/compiler-path-key';
import { withVirtualResolutionFiles } from '../typescript-semantic/virtual-resolution-host';
import { createWorkspaceSourceBoundary } from '../typescript-semantic/workspace-source-boundary';
import {
  createMeasuredProgram,
  getCachedSemanticSourceFile,
  type ProgramCreationObserver,
  type VueDirectiveSource,
  type VueSemanticSource,
} from './context-lazy-state';
import { resolveModuleNameLiteralMap } from './context-resolution';
import { vueProfileConfigPath, vueProjectConfigFiles } from './output-identity';

function vueProgramRole(identity: VueProjectSemanticIdentity) {
  return identity.outputProjection === undefined
    ? (identity.declarationLoading?.purpose ?? 'source')
    : 'output-projection';
}

const MAX_PINNED_VUE_LIB_DOCS = 256;
const vueDocumentRegistriesByCompiler = new WeakMap<
  typeof ts,
  Map<string, ts.DocumentRegistry>
>();

function readVueSourceFileScriptKind(
  sourceFile: ts.SourceFile,
  fallback: ts.ScriptKind | undefined,
): ts.ScriptKind | undefined {
  return (
    (sourceFile as ts.SourceFile & { readonly scriptKind?: ts.ScriptKind })
      .scriptKind ?? fallback
  );
}

function createPinnedVueLibraryRegistry(
  raw: ts.DocumentRegistry,
): ts.DocumentRegistry {
  const pinned = new Map<
    string,
    {
      readonly key: ts.DocumentRegistryBucketKey;
      readonly path: ts.Path;
      readonly scriptKind: ts.ScriptKind | undefined;
      readonly impliedNodeFormat: ts.ResolutionMode;
    }
  >();
  return {
    acquireDocument: raw.acquireDocument.bind(raw),
    acquireDocumentWithKey(
      fileName,
      pathKey,
      compilationSettingsOrHost,
      key,
      scriptSnapshot,
      version,
      scriptKind,
      sourceFileOptions,
    ) {
      const sourceFile = raw.acquireDocumentWithKey(
        fileName,
        pathKey,
        compilationSettingsOrHost,
        key,
        scriptSnapshot,
        version,
        scriptKind,
        sourceFileOptions,
      );
      if (version.startsWith('immutable-lib:')) {
        const impliedNodeFormat = sourceFile.impliedNodeFormat;
        const resolvedKind = readVueSourceFileScriptKind(
          sourceFile,
          scriptKind,
        );
        const id = `${key}\0${pathKey}\0${resolvedKind ?? ''}\0${impliedNodeFormat ?? ''}`;
        if (pinned.has(id)) {
          const existing = pinned.get(id)!;
          pinned.delete(id);
          pinned.set(id, existing);
        } else {
          raw.acquireDocumentWithKey(
            fileName,
            pathKey,
            compilationSettingsOrHost,
            key,
            scriptSnapshot,
            version,
            scriptKind,
            sourceFileOptions,
          );
          pinned.set(id, {
            key,
            path: pathKey,
            scriptKind: resolvedKind,
            impliedNodeFormat,
          });
          while (pinned.size > MAX_PINNED_VUE_LIB_DOCS) {
            const oldestKey = pinned.keys().next().value;
            if (oldestKey === undefined) break;
            const oldest = pinned.get(oldestKey)!;
            pinned.delete(oldestKey);
            try {
              if (oldest.scriptKind === undefined) {
                raw.releaseDocumentWithKey(oldest.path, oldest.key);
              } else {
                raw.releaseDocumentWithKey(
                  oldest.path,
                  oldest.key,
                  oldest.scriptKind,
                  oldest.impliedNodeFormat,
                );
              }
            } catch {
              // Ignore if already released.
            }
          }
        }
      }
      return sourceFile;
    },
    updateDocument: raw.updateDocument.bind(raw),
    updateDocumentWithKey: raw.updateDocumentWithKey.bind(raw),
    getKeyForCompilationSettings: raw.getKeyForCompilationSettings.bind(raw),
    releaseDocument: raw.releaseDocument.bind(raw),
    releaseDocumentWithKey: raw.releaseDocumentWithKey.bind(raw),
    reportStats: raw.reportStats.bind(raw),
  };
}

function getSharedVueDocumentRegistry(
  tsModule: typeof ts,
  host: ts.LanguageServiceHost,
): ts.DocumentRegistry | undefined {
  if (typeof tsModule.createDocumentRegistry !== 'function') return undefined;
  const isCaseSensitiveFileNames =
    host.useCaseSensitiveFileNames?.() ??
    tsModule.sys.useCaseSensitiveFileNames;
  const jsDocumentParsingMode = host.jsDocParsingMode;
  const key = `${String(isCaseSensitiveFileNames)}:${String(jsDocumentParsingMode ?? '')}`;
  let byKey = vueDocumentRegistriesByCompiler.get(tsModule);
  if (byKey === undefined) {
    byKey = new Map();
    vueDocumentRegistriesByCompiler.set(tsModule, byKey);
  }
  let registry = byKey.get(key);
  if (registry === undefined) {
    registry = createPinnedVueLibraryRegistry(
      tsModule.createDocumentRegistry(
        isCaseSensitiveFileNames,
        '',
        jsDocumentParsingMode,
      ),
    );
    byKey.set(key, registry);
  }
  return registry;
}

interface SnapshotEntry {
  snapshot: ts.IScriptSnapshot;
  text: string;
}
interface VueScriptStore {
  language: VolarLanguage | undefined;
  snapshots: Map<string, SnapshotEntry>;
  texts: Map<string, string>;
  analysisTrace: VueInputTrace | undefined;
}
const languageIdPatterns: readonly [RegExp, string][] = [
  [/\.(?:cts|mts|ts)$/iu, 'typescript'],
  [/\.tsx$/iu, 'typescriptreact'],
  [/\.(?:cjs|js|mjs)$/iu, 'javascript'],
  [/\.jsx$/iu, 'javascriptreact'],
  [/\.json$/iu, 'json'],
];

function getLanguageId(fileName: string): string | undefined {
  return languageIdPatterns.find(([pattern]) => pattern.test(fileName))?.[1];
}

function deleteLanguageScript(
  language: VolarLanguage | undefined,
  id: string,
): void {
  if (language === undefined) return;
  language.scripts.delete(id);
}

function removeMissingScript(store: VueScriptStore, id: string): void {
  if (!store.snapshots.has(id)) return;
  store.snapshots.delete(id);
  deleteLanguageScript(store.language, id);
}

function hasSameText(
  current: SnapshotEntry | undefined,
  text: string,
): boolean {
  return current !== undefined && current.text === text;
}

function registerLanguageScript(options: {
  id: string;
  language: VolarLanguage | undefined;
  snapshot: ts.IScriptSnapshot;
}): void {
  if (options.language === undefined) return;
  options.language.scripts.set(
    options.id,
    options.snapshot,
    getLanguageId(options.id),
  );
}

function updateScript(options: {
  id: string;
  store: VueScriptStore;
  text: string;
  tsModule: typeof ts;
}): void {
  const current = options.store.snapshots.get(options.id);
  if (hasSameText(current, options.text)) return;
  const snapshot = options.tsModule.ScriptSnapshot.fromString(options.text);
  options.store.snapshots.set(options.id, { snapshot, text: options.text });
  registerLanguageScript({
    id: options.id,
    language: options.store.language,
    snapshot,
  });
}

function syncScript(options: {
  id: string;
  store: VueScriptStore;
  sys: typeof ts.sys;
  tsModule: typeof ts;
}): void {
  // Even a snapshot already loaded by another request is an input to the
  // current Volar resolver when it weighs a generated file candidate.
  options.store.analysisTrace?.script(options.id);
  const text =
    options.store.texts.get(options.id) ?? options.sys.readFile(options.id);
  if (text === undefined) {
    removeMissingScript(options.store, options.id);
    return;
  }
  // Missing inputs can appear during toolchain preparation; only retain text.
  options.store.analysisTrace?.member(options.id);
  options.store.texts.set(options.id, text);
  updateScript({ ...options, text });
}

function createProjectHost(identity: VueProjectSemanticIdentity) {
  // Volar enables non-TS extensions on these options. Keep parser identity
  // and other semantic providers isolated from that host-local mutation.
  const options = cloneCompilerOptions(identity.options);
  return {
    getCompilationSettings: () => options,
    getCurrentDirectory: () => path.dirname(identity.configPath),
    getProjectReferences: () => identity.projectReferences,
    getProjectVersion: () => `${identity.generation}:${identity.id}`,
    getScriptFileNames: () => [...identity.fileNames],
  };
}

function disposeLanguage(options: {
  language: VolarLanguage;
  languageService: ts.LanguageService;
  scriptRegistry: Map<string, VolarSourceScript>;
  snapshots: Map<string, SnapshotEntry>;
}): void {
  options.languageService.dispose();
  for (const id of options.snapshots.keys()) {
    options.language.scripts.delete(id);
  }
  options.snapshots.clear();
  options.scriptRegistry.clear();
}

export class VueSemanticContext {
  readonly #onProgramCreated: ProgramCreationObserver | undefined;

  #program: ts.Program | undefined;

  readonly #semanticSourceFiles = new Map<string, VueSemanticSource>();

  readonly #scriptRegistry: Map<string, VolarSourceScript>;

  readonly #snapshots: Map<string, SnapshotEntry>;

  readonly #texts = new Map<string, string>();

  readonly #boundedHost: ReturnType<typeof createBoundedLanguageServiceHost>;

  #disposed = false;

  readonly resolveSupplementalModule:
    | ((
        name: string,
        importer: string,
        options: ts.CompilerOptions,
        mode: ts.ResolutionMode,
      ) => ts.ResolvedModuleWithFailedLookupLocations)
    | undefined;

  readonly compilerRequests: FrameworkCompilerRequests;

  readonly resolveRuntimeModule: FrameworkRuntimeModuleResolver;

  readonly identity: VueProjectSemanticIdentity;

  readonly language: VolarLanguage;

  languageService: ts.LanguageService;

  readonly languageServiceHost: VueLanguageServiceHost;

  readonly sys: typeof ts.sys;

  readonly tsModule: typeof ts;

  readonly analysisTrace: VueInputTrace | undefined;

  constructor(
    identity: VueProjectSemanticIdentity,
    onProgramCreated?: ProgramCreationObserver,
    analysisTrace?: VueInputTrace,
  ) {
    if (identity.toolchain.adapter.kind === 'unsupported') {
      throw createUnsupportedVueToolchainCompatibilityError({
        checkerExecutionRootDir: identity.projectRootDir,
        tuple: identity.toolchain.versions,
      });
    }
    this.identity = identity;
    this.analysisTrace = analysisTrace;
    this.#onProgramCreated = onProgramCreated;
    this.tsModule = identity.toolchain.tsModule;
    this.compilerRequests = new FrameworkCompilerRequests(
      this.tsModule,
      identity.configPath,
    );
    const sys =
      identity.virtualFiles.size === 0
        ? this.tsModule.sys
        : createVueOverlaySystem({
            tsModule: this.tsModule,
            virtualFiles: identity.virtualFiles,
          });
    this.sys = observeVueExecutionSystem(identity, sys, analysisTrace);
    const plugin = identity.toolchain.languageCore.createVueLanguagePlugin(
      this.tsModule,
      identity.options,
      identity.vueOptions,
      (scriptId) => scriptId,
    );
    this.#scriptRegistry = new Map();
    const store: VueScriptStore = {
      language: undefined,
      snapshots: new Map(),
      texts: this.#texts,
      analysisTrace,
    };
    this.language = identity.toolchain.languageCore.createLanguage(
      [plugin],
      this.#scriptRegistry,
      (id) => syncScript({ id, store, sys: this.sys, tsModule: this.tsModule }),
    );
    store.language = this.language;
    const resolve =
      identity.toolchain.volarTypeScript.createResolveModuleName?.(
        this.tsModule,
        (file) => this.sys.getFileSize?.(file),
        this.sys,
        [plugin],
        (file) => this.language.scripts.get(file),
      );
    this.resolveSupplementalModule =
      resolve === undefined
        ? undefined
        : (name, importer, options, mode) => {
            const result = resolve(
              name,
              importer,
              options,
              undefined,
              undefined,
              mode,
            );
            analysisTrace?.raw(result);
            return result;
          };

    this.#snapshots = store.snapshots;
    const runtime = createVolarRuntimeResolution(this.tsModule);
    const hostResult =
      identity.toolchain.volarTypeScript.createLanguageServiceHost(
        runtime.compiler,
        this.sys,
        this.language,
        (fileName) => fileName,
        createProjectHost(identity),
      );
    hostResult.languageServiceHost.getProjectVersion = () =>
      `${identity.generation}:${identity.id}`;
    this.languageServiceHost = hostResult.languageServiceHost;
    const resolveRuntime =
      this.languageServiceHost.resolveModuleNameLiterals?.bind(
        this.languageServiceHost,
      );
    this.resolveRuntimeModule = (source, literal, occurrence) =>
      runtime.resolve(
        resolveRuntime,
        this.program,
        source,
        literal,
        occurrence,
      );
    analysisTrace?.moduleReplay?.wrap(this.languageServiceHost);
    const referenceFiles = vueProjectConfigFiles(identity);
    const referenceHost = identity.outputProjection
      ? withVirtualResolutionFiles(
          this.sys,
          new Map(Object.entries(identity.outputProjection.configs)),
        )
      : this.sys;
    this.languageServiceHost.getParsedCommandLine = (file) =>
      parseVueConfigWithToolchain({
        configPath: file,
        extensions: identity.extensions,
        host: referenceHost,
        toolchain: identity.toolchain,
      });
    const canonicalFileName = this.tsModule.createCompilerHost(
      identity.options,
    ).getCanonicalFileName;
    const fileKey = compilerPathPolicy(this.tsModule, {
      getCurrentDirectory: () => this.languageServiceHost.getCurrentDirectory(),
      getCanonicalFileName: canonicalFileName,
    }).key;
    this.#boundedHost = createBoundedLanguageServiceHost({
      host: this.languageServiceHost,
      observeModule: (input) => {
        this.compilerRequests.observe(input);
        analysisTrace?.raw(input.result);
      },
      observeType: (input) => {
        this.compilerRequests.observeType(input);
        analysisTrace?.raw(input.result);
      },
      observeOptions: (input) => this.compilerRequests.observeOptions(input),
      tsModule: this.tsModule,
      project: {
        loadingCeiling:
          identity.declarationLoading === undefined
            ? undefined
            : declarationLoadingCeiling(
                identity.declarationLoading,
                identity.fileNames,
                fileKey,
                (file, decision) =>
                  analysisTrace?.declarationLoadingDecision(file, decision),
              ),
        configPath: identity.configPath,
        fileNames: identity.fileNames,
        options: identity.options,
        projectReferences: identity.projectReferences,
        virtualFiles: referenceFiles,
        workspaceSourceBoundary: createWorkspaceSourceBoundary([]),
      },
    });
    const rawGetScriptVersion = this.#boundedHost.host.getScriptVersion.bind(
      this.#boundedHost.host,
    );
    const defaultLibraryDirectory =
      typeof this.tsModule.getDefaultLibFilePath === 'function'
        ? normalizeAbsolutePath(
            path.dirname(this.tsModule.getDefaultLibFilePath(identity.options)),
          )
        : undefined;
    const canShareImmutableLibs =
      defaultLibraryDirectory !== undefined &&
      identity.options.libReplacement !== true &&
      !('mock' in this.tsModule.sys.readFile);
    const versionPrefix = `${identity.generation}:${identity.id}:`;
    this.#boundedHost.host.getScriptVersion = (fileName) => {
      if (canShareImmutableLibs) {
        const normalized = normalizeAbsolutePath(fileName);
        if (
          !identity.virtualFiles.has(normalized) &&
          isPathInsideDirectory(normalized, defaultLibraryDirectory!) &&
          /^lib(?:\.[^/]+)?\.d\.ts$/u.test(path.basename(normalized))
        ) {
          const stamp = configFileStamp(normalized);
          if (stamp !== undefined) return `immutable-lib:${stamp}`;
        }
      }
      return `${versionPrefix}${rawGetScriptVersion(fileName)}`;
    };
    const sharedRegistry = getSharedVueDocumentRegistry(
      this.tsModule,
      this.#boundedHost.host,
    );
    this.languageService =
      sharedRegistry === undefined
        ? this.tsModule.createLanguageService(this.#boundedHost.host)
        : this.tsModule.createLanguageService(
            this.#boundedHost.host,
            sharedRegistry,
          );
  }

  #semanticSource(fileName: string, directiveProgram?: ts.Program) {
    this.assertActive();
    return getCachedSemanticSourceFile({
      cache: this.#semanticSourceFiles,
      directiveProgram,
      fileName: path.resolve(fileName),
      host: this.languageServiceHost,
      identity: this.identity,
      tsModule: this.tsModule,
    });
  }

  #createProgram(): ts.Program {
    const observer = currentProfile();
    const scope = this.profileScope(observer);
    let pass = 0;
    const observeInputs: ObserveBoundedInputs | undefined =
      observer && scope
        ? (phase, processFiles) => {
            const op = `vue-bounded-host-${phase}`;
            const files = observeWork(
              observer,
              op,
              () =>
                processFiles((step, operation) =>
                  observer.sumElapsed(`${op}.${step}`, scope, operation),
                ),
              scope,
              pass,
            );
            observer.metric(`${op}.files`, scope, 'items', files);
          }
        : undefined;
    do {
      const passNumber = ++pass;
      observeWork(
        observer,
        'vue-bounded-host-prepare',
        () => this.#boundedHost.begin(observeInputs),
        scope,
        pass,
      );
      const request = {
        languageService: this.languageService,
        observer: this.#onProgramCreated,
      };
      const create = () =>
        traceProgramCreation(
          () => ({
            category: 'vue',
            config: vueProfileConfigPath(this.identity),
            role: vueProgramRole(this.identity),
            pass: passNumber,
            roots: this.identity.fileNames,
          }),
          () => createMeasuredProgram(request),
        );
      recordBatchProgram();
      const program =
        observer === undefined
          ? create()
          : observeWork(
              observer,
              'vue-program-create',
              create,
              scope,
              pass,
              'computed',
            );
      if (!this.#boundedHost.needsRebuild(observeInputs)) return program;
      this.languageService.dispose();
      const sharedRegistry = getSharedVueDocumentRegistry(
        this.tsModule,
        this.#boundedHost.host,
      );
      this.languageService =
        sharedRegistry === undefined
          ? this.tsModule.createLanguageService(this.#boundedHost.host)
          : this.tsModule.createLanguageService(
              this.#boundedHost.host,
              sharedRegistry,
            );
    } while (true);
  }

  profileScope(
    observer: ReturnType<typeof currentProfile>,
  ): ProfileScope | undefined {
    if (observer === undefined) return undefined;
    return profileContextScope(observer, {
      instance: this,
      configPath: vueProfileConfigPath(this.identity),
      checker: 'vue-tsc',
      provider: 'vue',
      role: vueProgramRole(this.identity),
    });
  }

  get program(): ts.Program {
    this.assertActive();
    this.#program ??= this.#createProgram();
    return this.#program;
  }

  getSemanticSourceFile(fileName: string): ts.SourceFile | undefined {
    return this.#semanticSource(fileName)?.file;
  }

  getDirectiveSource(fileName: string): VueDirectiveSource | undefined {
    return this.#semanticSource(fileName, this.#program)?.directives;
  }

  assertActive(): void {
    if (this.#disposed) {
      throw new Error('Vue semantic context was disposed.');
    }
  }

  resolveModuleNameLiterals(
    literals: readonly ts.StringLiteralLike[],
  ): ReturnType<typeof resolveModuleNameLiteralMap> {
    this.assertActive();
    const resolutions = resolveModuleNameLiteralMap({
      compilerOptions: this.identity.options,
      host: this.languageServiceHost,
      literals,
    });
    for (const result of resolutions.values()) this.analysisTrace?.raw(result);
    return resolutions;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    const observer = currentProfile();
    observeWork(
      observer,
      'vue-context-dispose',
      () => {
        this.#program = undefined;
        this.compilerRequests.dispose();
        this.#semanticSourceFiles.clear();
        this.#texts.clear();
        disposeLanguage({
          language: this.language,
          languageService: this.languageService,
          scriptRegistry: this.#scriptRegistry,
          snapshots: this.#snapshots,
        });
      },
      priorProfileContextScope(observer, this),
    );
  }
}
