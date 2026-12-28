import type { PreparedTsconfigGraph } from '#core/build-graph/runner';
import { analysisHash } from '#utils/analysis-hash';
import { compareCodeUnits } from '#utils/collections';
import { isInsideNodeModules, normalizeAbsolutePath } from '#utils/path';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { clearTimeout, setTimeout } from 'node:timers';
import { isDeepStrictEqual } from 'node:util';
import path from 'pathe';
import ts from 'typescript';
import { peekGovernedSourceConfig } from '../core/build-graph/governed-sources';
import type { GovernedSourceUnit } from '../core/build-graph/types';
import { traceProgramCreation } from '../core/incremental-program';
import { extractFileDependencyFacts } from '../core/typescript-semantic/file-dependency-facts';
import { hasVueCandidatePlugins } from '../core/vue-semantic/declaration-candidate';
import type { ChangeJournal } from './change-journal';
import {
  collectStaleFileStamps,
  fileStamp,
  isTransientLiminaPath,
  statStamp,
} from './governance-data';
import type {
  DerivedReferenceGraphData,
  RegionFileOwnersData,
} from './protocol';

const MAX_CHANGED_FILES = 16;
const MAX_DIFF_FILES = 128;
const MAX_RESIDENT_PROGRAMS = 4;
const MAX_BASELINE_TEXT_BYTES = 32 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 256 * 1024;
const MAX_SHARED_NODE_MODULES_FILES = 2000;
const SYNC_SEED_FILE_LIMIT = 64;
const MAX_SYNC_SEED_BYTES = 512 * 1024;
const TEXT_WARM_BATCH_SIZE = 32;

const ELIGIBLE_SOURCE_EXTENSION = /\.(?:ts|tsx|mts|cts)$/u;
const DECLARATION_EXTENSION = /\.d\.(?:ts|mts|cts)$/u;
const EMITTED_SCRIPT_EXTENSION = /\.(?:js|jsx|mjs|cjs)$/u;
const STANDARD_PROJECT_EXTENSION = /\.(?:[cm]?ts|[cm]?js|tsx|jsx|json)$/iu;

export interface DerivedGraphCachedEntry<TPayload> {
  readonly changeVersion: number;
  readonly dataVersion: string;
  readonly desiredRevision?: string;
  readonly payload: TPayload;
  readonly producerReceiptIdentity?: string;
  readonly stamps: Map<string, string>;
  readonly usedCallerEnvironment?: boolean;
}

export interface DerivedGraphFastPathCaptureInput {
  readonly configHash: string;
  readonly configPath: string;
  readonly derivedEntry: DerivedGraphCachedEntry<DerivedReferenceGraphData>;
  readonly descriptorCandidates: readonly { readonly path: string }[];
  readonly graph: PreparedTsconfigGraph;
  readonly ownersEntry: DerivedGraphCachedEntry<RegionFileOwnersData>;
  readonly seedFiles?: readonly string[];
  readonly sourceConfigPaths: readonly string[];
  readonly workspacePackageDirectories: readonly string[];
}

export interface DerivedGraphFastPathAdvanceInput {
  readonly changes: ChangeJournal;
  readonly configHash: string;
  readonly isCallerEnvironmentMissing: boolean;
  readonly isDegraded: boolean;
  readonly signal: AbortSignal;
}

export type DerivedGraphFastPathAdvanceResult =
  | {
      readonly derivedEntry: DerivedGraphCachedEntry<DerivedReferenceGraphData>;
      readonly kind: 'hit';
      readonly ownersEntry: DerivedGraphCachedEntry<RegionFileOwnersData>;
    }
  | {
      readonly kind: 'miss';
      readonly seedFiles: readonly string[];
    };

interface BaselineTextRecord {
  readonly bytes: number;
  signature?: string;
  readonly stamp: string;
  readonly text: string;
}

interface EmittedFileSurface {
  readonly declarationText: string;
  readonly scriptImports: readonly string[];
}

interface EligibleProjectDescriptor {
  readonly compilerOptions: ts.CompilerOptions;
  readonly configPath: string;
  readonly rootNames: readonly string[];
  readonly tsModule: typeof ts;
}

interface ProjectProgramHostController {
  readonly host: ts.CompilerHost;
  clearOverrides(): void;
  clearUnresolved(filePaths: readonly string[]): void;
  commitOverrides(filePaths: readonly string[]): void;
  getUnresolvedSpecifiers(filePath: string): readonly string[];
  setOverrides(entries: ReadonlyMap<string, string>): void;
}

interface ResidentProjectState {
  readonly configPath: string;
  readonly controller: ProjectProgramHostController;
  readonly descriptor: EligibleProjectDescriptor;
  program: ts.Program;
  readonly surfaces: Map<string, EmittedFileSurface>;
}

interface CapturedFastPathState {
  changeVersion: number;
  readonly configHash: string;
  derivedEntry: DerivedGraphCachedEntry<DerivedReferenceGraphData>;
  readonly eligibleFileOwner: ReadonlyMap<string, string>;
  readonly eligibleFiles: readonly string[];
  ownersEntry: DerivedGraphCachedEntry<RegionFileOwnersData>;
  readonly projects: ReadonlyMap<string, EligibleProjectDescriptor>;
  stamps: Map<string, string>;
}

interface PendingProjectUpdate {
  readonly changedFilePaths: readonly string[];
  readonly newProgram: ts.Program;
  readonly newSurfaces: ReadonlyMap<string, EmittedFileSurface>;
  readonly resident: ResidentProjectState;
}

interface ChangedFileInspection {
  readonly filePath: string;
  readonly next: BaselineTextRecord;
  readonly ownerConfigPath: string;
  readonly previous: Pick<BaselineTextRecord, 'text' | 'signature'>;
}

function isEligibleSourceFile(filePath: string): boolean {
  return (
    ELIGIBLE_SOURCE_EXTENSION.test(filePath) &&
    !DECLARATION_EXTENSION.test(filePath)
  );
}

function isStandardProjectFile(filePath: string): boolean {
  return STANDARD_PROJECT_EXTENSION.test(filePath);
}

function isGraphEligibleForFastPath(graph: PreparedTsconfigGraph): boolean {
  if (graph.purpose !== 'complete') return false;
  const analysis = graph.dependencyAnalysis;
  if (analysis === undefined) return false;
  const hasDeclarationValidation =
    (analysis.declarationContexts?.length ?? 0) > 0 ||
    analysis.declarationValidation !== undefined;
  return (
    !hasDeclarationValidation ||
    analysis.declarationValidation?.state === 'admitted'
  );
}

function buildEmitCompilerOptions(
  sourceOptions: ts.CompilerOptions,
): ts.CompilerOptions | undefined {
  if (sourceOptions.outFile !== undefined) return undefined;
  const compilerOptions: ts.CompilerOptions = {
    ...sourceOptions,
    composite: false,
    declaration: true,
    declarationMap: false,
    emitDeclarationOnly: false,
    incremental: false,
    inlineSourceMap: false,
    noEmit: false,
    noEmitOnError: false,
    sourceMap: false,
    tsBuildInfoFile: undefined,
  };
  if (
    compilerOptions.allowImportingTsExtensions === true &&
    compilerOptions.rewriteRelativeImportExtensions !== true
  ) {
    compilerOptions.rewriteRelativeImportExtensions = true;
  }
  return compilerOptions;
}

function buildEligibleProjectDescriptor(
  unit: GovernedSourceUnit,
): EligibleProjectDescriptor | undefined {
  const family = unit.semanticAuthority.family;
  if (family !== 'typescript' && family !== 'vue') return undefined;
  if (unit.frameworkCapabilities.length > 0) return undefined;
  const vueIdentity = unit.context.vueSemanticIdentity;
  if (
    vueIdentity !== undefined &&
    (hasVueCandidatePlugins(vueIdentity) ||
      vueIdentity.profilesByFileName.size > 0)
  ) {
    return undefined;
  }
  const parsedConfig = peekGovernedSourceConfig(unit);
  if (parsedConfig === undefined) return undefined;
  const compilerOptions = buildEmitCompilerOptions(parsedConfig.options);
  if (compilerOptions === undefined) return undefined;
  const rootSet = new Set<string>();
  for (const fileName of unit.ownedFileNames) {
    const normalized = normalizeAbsolutePath(fileName);
    if (!isStandardProjectFile(normalized)) return undefined;
    rootSet.add(normalized);
  }
  for (const fileName of unit.declarationFileNames) {
    const normalized = normalizeAbsolutePath(fileName);
    if (!isStandardProjectFile(normalized)) return undefined;
    rootSet.add(normalized);
  }
  if (rootSet.size === 0) return undefined;
  return {
    compilerOptions,
    configPath: normalizeAbsolutePath(unit.configPath),
    rootNames: [...rootSet].sort(compareCodeUnits),
    tsModule: vueIdentity?.toolchain.tsModule ?? ts,
  };
}

function collectExcludedConfigFiles(
  input: DerivedGraphFastPathCaptureInput,
): Set<string> {
  const excluded = new Set<string>();
  const addPath = (rawPath: string) => {
    if (rawPath.length > 0) excluded.add(normalizeAbsolutePath(rawPath));
  };
  addPath(input.configPath);
  for (const entry of input.descriptorCandidates) addPath(entry.path);
  for (const entry of input.sourceConfigPaths) addPath(entry);
  for (const directory of input.workspacePackageDirectories) {
    addPath(path.join(directory, 'package.json'));
  }
  for (const solutionPath of input.graph.ownershipPlan.solutions.keys()) {
    addPath(solutionPath);
  }
  for (const units of input.graph.governedSources.values()) {
    for (const unit of units.values()) {
      addPath(unit.configPath);
      const parsedConfig = peekGovernedSourceConfig(unit);
      if (parsedConfig === undefined) continue;
      for (const entry of parsedConfig.configClosure) addPath(entry.filePath);
    }
  }
  return excluded;
}

function dependencyFactsSignature(
  filePath: string,
  text: string,
  version: 'before' | 'after',
): string {
  const facts = extractFileDependencyFacts(filePath, text, version);
  const requests = facts.requests
    .map((request) => [
      request.occurrence.domain,
      request.occurrence.kind,
      request.occurrence.specifier,
      request.explicitMode ?? null,
      request.governance,
      request.expansion,
      request.externalModuleOnly ?? false,
    ])
    .sort((left, right) =>
      compareCodeUnits(JSON.stringify(left), JSON.stringify(right)),
    );
  return analysisHash({
    containsJsx: facts.containsJsx,
    declaration: facts.declaration,
    externalModule: facts.externalModule,
    jsxRuntime: facts.jsxRuntime ?? null,
    libraries: [...facts.libraries].sort(compareCodeUnits),
    noDefaultLib: facts.noDefaultLib,
    requests,
  });
}

function formatLanguageVersionKey(
  languageVersionOrOptions: ts.ScriptTarget | ts.CreateSourceFileOptions,
  compilerOptions: ts.CompilerOptions,
): string {
  const optionsTag = `${compilerOptions.module ?? 'none'}:${compilerOptions.moduleDetection ?? 'auto'}:${compilerOptions.jsx ?? 'none'}:${compilerOptions.isolatedModules === true ? 1 : 0}:${compilerOptions.verbatimModuleSyntax === true ? 1 : 0}`;
  if (typeof languageVersionOrOptions === 'number') {
    return `${languageVersionOrOptions}:${optionsTag}`;
  }
  return JSON.stringify([
    languageVersionOrOptions.languageVersion,
    languageVersionOrOptions.impliedNodeFormat ?? null,
    languageVersionOrOptions.jsDocParsingMode ?? null,
    optionsTag,
  ]);
}

function isAmbientPatternMatch(specifier: string, pattern: string): boolean {
  const isQuoted =
    pattern.length >= 2 &&
    ((pattern.startsWith('"') && pattern.endsWith('"')) ||
      (pattern.startsWith("'") && pattern.endsWith("'")));
  const unquoted = isQuoted ? pattern.slice(1, -1) : pattern;
  if (unquoted === specifier) return true;
  const wildcardIndex = unquoted.indexOf('*');
  if (wildcardIndex === -1 || unquoted.includes('*', wildcardIndex + 1)) {
    return false;
  }
  const prefix = unquoted.slice(0, wildcardIndex);
  const suffix = unquoted.slice(wildcardIndex + 1);
  return (
    specifier.length >= prefix.length + suffix.length &&
    specifier.startsWith(prefix) &&
    specifier.endsWith(suffix)
  );
}

function hasUnresolvedNonAmbientImport(
  program: ts.Program,
  unresolvedSpecifiers: readonly string[],
): boolean {
  if (unresolvedSpecifiers.length === 0) return false;
  const ambientPatterns = program
    .getTypeChecker()
    .getAmbientModules()
    .map((symbol) => symbol.name);
  return unresolvedSpecifiers.some((specifier) =>
    ambientPatterns.every(
      (pattern) => !isAmbientPatternMatch(specifier, pattern),
    ),
  );
}

function emitFileSurface(
  tsModule: typeof ts,
  program: ts.Program,
  filePath: string,
  unresolvedSpecifiers: readonly string[],
): EmittedFileSurface | undefined {
  const sourceFile = program.getSourceFile(filePath);
  if (sourceFile === undefined) return undefined;
  if (program.getSyntacticDiagnostics(sourceFile).length > 0) return undefined;
  if (hasUnresolvedNonAmbientImport(program, unresolvedSpecifiers)) {
    return undefined;
  }
  let declarationText: string | undefined;
  let scriptText: string | undefined;
  const emitResult = program.emit(
    sourceFile,
    (outputPath, content) => {
      if (DECLARATION_EXTENSION.test(outputPath)) {
        declarationText = content;
      } else if (EMITTED_SCRIPT_EXTENSION.test(outputPath)) {
        scriptText = content;
      }
    },
    undefined,
    false,
  );
  if (
    declarationText === undefined ||
    scriptText === undefined ||
    emitResult.emitSkipped ||
    emitResult.diagnostics.length > 0
  ) {
    return undefined;
  }
  const preprocessed = tsModule.preProcessFile(scriptText, true, true);
  const scriptImports = preprocessed.importedFiles
    .map((entry) => entry.fileName)
    .sort(compareCodeUnits);
  return { declarationText, scriptImports };
}

function isSameEmittedSurface(
  left: EmittedFileSurface,
  right: EmittedFileSurface,
): boolean {
  return (
    left.declarationText === right.declarationText &&
    isDeepStrictEqual(left.scriptImports, right.scriptImports)
  );
}

function readStableText(
  filePath: string,
  expectedStamp: string,
  maxBytes: number,
): BaselineTextRecord | undefined {
  let text: string;
  try {
    const descriptor = openSync(
      filePath,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
    try {
      const stat = fstatSync(descriptor, { bigint: true });
      if (
        !stat.isFile() ||
        stat.size > maxBytes ||
        fileStamp(stat) !== expectedStamp
      )
        return undefined;
      const buffer = Buffer.alloc(Number(stat.size));
      if (readSync(descriptor, buffer) !== buffer.length) return undefined;
      text = buffer.toString('utf8');
    } finally {
      closeSync(descriptor);
    }
  } catch {
    return undefined;
  }
  const bytes = Buffer.byteLength(text, 'utf8');
  return bytes > maxBytes || statStamp(filePath) !== expectedStamp
    ? undefined
    : { bytes, stamp: expectedStamp, text };
}

function isDiffPathAllowed(
  rawFile: string,
  state: CapturedFastPathState,
): boolean {
  const normalized = normalizeAbsolutePath(rawFile);
  if (
    isTransientLiminaPath(normalized) ||
    state.eligibleFileOwner.has(normalized) ||
    state.stamps.get(normalized)?.startsWith('d:') === true
  ) {
    return true;
  }
  if (isInsideNodeModules(normalized)) return false;
  const parentDirectory = normalizeAbsolutePath(path.dirname(normalized));
  return (
    state.stamps.get(parentDirectory)?.startsWith('d:') === true &&
    statStamp(normalized) === 'missing'
  );
}

function createProjectProgramHost(
  descriptor: EligibleProjectDescriptor,
  sharedNodeModulesFiles: Map<string, ts.SourceFile>,
): ProjectProgramHostController {
  const { compilerOptions, tsModule } = descriptor;
  const baseHost = tsModule.createCompilerHost(compilerOptions);
  const isCaseSensitive = baseHost.useCaseSensitiveFileNames();
  const toPathKey = (filePath: string): string => {
    const normalized = normalizeAbsolutePath(filePath);
    return isCaseSensitive ? normalized : normalized.toLowerCase();
  };
  const overrides = new Map<string, string>();
  const overrideSourceFiles = new Map<string, ts.SourceFile>();
  const overrideCacheKeysByPath = new Map<string, string[]>();
  const cachedSourceFiles = new Map<string, ts.SourceFile>();
  const cachedSourceKeysByPath = new Map<string, string[]>();
  const cachedFileExists = new Map<string, boolean>();
  const cachedDirectoryExists = new Map<string, boolean>();
  const cachedRealpaths = new Map<string, string>();
  const unresolvedByPathKey = new Map<string, Set<string>>();

  const recordKeyForPath = (
    index: Map<string, string[]>,
    pathKey: string,
    cacheKey: string,
  ) => {
    const list = index.get(pathKey);
    if (list === undefined) {
      index.set(pathKey, [cacheKey]);
      return;
    }
    if (!list.includes(cacheKey)) list.push(cacheKey);
  };

  const getCachedSourceFile = (
    fileName: string,
    languageVersionOrOptions: ts.ScriptTarget | ts.CreateSourceFileOptions,
    onError: ((message: string) => void) | undefined,
    shouldCreateNewSourceFile: boolean | undefined,
  ): ts.SourceFile | undefined => {
    const pathKey = toPathKey(fileName);
    const versionKey = formatLanguageVersionKey(
      languageVersionOrOptions,
      compilerOptions,
    );
    const overrideText = overrides.get(pathKey);
    if (overrideText !== undefined) {
      const overrideKey = `${versionKey}\0${pathKey}`;
      if (!shouldCreateNewSourceFile) {
        const existingOverride = overrideSourceFiles.get(overrideKey);
        if (existingOverride !== undefined) return existingOverride;
      }
      const created = tsModule.createSourceFile(
        fileName,
        overrideText,
        languageVersionOrOptions,
        true,
      );
      overrideSourceFiles.set(overrideKey, created);
      recordKeyForPath(overrideCacheKeysByPath, pathKey, overrideKey);
      return created;
    }
    const normalized = normalizeAbsolutePath(fileName);
    const isNodeModuleFile = isInsideNodeModules(normalized);
    if (!shouldCreateNewSourceFile) {
      if (isNodeModuleFile) {
        const sharedKey = `${tsModule.version}\0${versionKey}\0${pathKey}`;
        const sharedHit = sharedNodeModulesFiles.get(sharedKey);
        if (sharedHit !== undefined) return sharedHit;
      } else {
        const localKey = `${versionKey}\0${pathKey}`;
        const localHit = cachedSourceFiles.get(localKey);
        if (localHit !== undefined) return localHit;
      }
    }
    const loaded = baseHost.getSourceFile(
      fileName,
      languageVersionOrOptions,
      onError,
      shouldCreateNewSourceFile,
    );
    if (loaded === undefined) return loaded;
    if (isNodeModuleFile) {
      const sharedKey = `${tsModule.version}\0${versionKey}\0${pathKey}`;
      if (
        !sharedNodeModulesFiles.has(sharedKey) &&
        sharedNodeModulesFiles.size < MAX_SHARED_NODE_MODULES_FILES
      ) {
        sharedNodeModulesFiles.set(sharedKey, loaded);
      }
      return loaded;
    }
    const localKey = `${versionKey}\0${pathKey}`;
    cachedSourceFiles.set(localKey, loaded);
    recordKeyForPath(cachedSourceKeysByPath, pathKey, localKey);
    return loaded;
  };

  const host: ts.CompilerHost = {
    ...baseHost,
    directoryExists:
      baseHost.directoryExists === undefined
        ? undefined
        : (directoryName) => {
            const pathKey = toPathKey(directoryName);
            const cached = cachedDirectoryExists.get(pathKey);
            if (cached !== undefined) return cached;
            const hasDirectory = baseHost.directoryExists!(directoryName);
            cachedDirectoryExists.set(pathKey, hasDirectory);
            return hasDirectory;
          },
    fileExists: (fileName) => {
      const pathKey = toPathKey(fileName);
      if (overrides.has(pathKey)) return true;
      const cached = cachedFileExists.get(pathKey);
      if (cached !== undefined) return cached;
      const hasFile = baseHost.fileExists(fileName);
      cachedFileExists.set(pathKey, hasFile);
      return hasFile;
    },
    getSourceFile: getCachedSourceFile,
    readFile: (fileName) => {
      const overrideText = overrides.get(toPathKey(fileName));
      return overrideText === undefined
        ? baseHost.readFile(fileName)
        : overrideText;
    },
    realpath:
      baseHost.realpath === undefined
        ? undefined
        : (filePath) => {
            const pathKey = toPathKey(filePath);
            const cached = cachedRealpaths.get(pathKey);
            if (cached !== undefined) return cached;
            const resolved = baseHost.realpath!(filePath);
            cachedRealpaths.set(pathKey, resolved);
            return resolved;
          },
    writeFile: () => {
      // Fast-path evaluation is strictly in-memory and never writes to disk.
    },
  };

  const moduleResolutionCache = tsModule.createModuleResolutionCache(
    host.getCurrentDirectory(),
    (fileName) => host.getCanonicalFileName(fileName),
    compilerOptions,
  );
  host.resolveModuleNameLiterals = (
    moduleLiterals,
    containingFile,
    redirectedReference,
    options,
    containingSourceFile,
  ) => {
    const pathKey = toPathKey(containingFile);
    const unresolved = new Set<string>();
    const results = moduleLiterals.map((literal) => {
      const mode = tsModule.getModeForUsageLocation(
        containingSourceFile,
        literal,
        options,
      );
      const resolution = tsModule.resolveModuleName(
        literal.text,
        containingFile,
        options,
        host,
        moduleResolutionCache,
        redirectedReference,
        mode,
      );
      if (resolution.resolvedModule === undefined) {
        unresolved.add(literal.text);
      }
      return resolution;
    });
    if (unresolved.size > 0) {
      unresolvedByPathKey.set(pathKey, unresolved);
    } else {
      unresolvedByPathKey.delete(pathKey);
    }
    return results;
  };

  return {
    clearOverrides: () => {
      overrides.clear();
      overrideSourceFiles.clear();
      overrideCacheKeysByPath.clear();
    },
    clearUnresolved: (filePaths) => {
      for (const filePath of filePaths) {
        unresolvedByPathKey.delete(toPathKey(filePath));
      }
    },
    commitOverrides: (filePaths) => {
      for (const filePath of filePaths) {
        const pathKey = toPathKey(filePath);
        const existingLocalKeys = cachedSourceKeysByPath.get(pathKey);
        if (existingLocalKeys !== undefined) {
          for (const key of existingLocalKeys) cachedSourceFiles.delete(key);
          cachedSourceKeysByPath.delete(pathKey);
        }
        const promotedKeys = overrideCacheKeysByPath.get(pathKey);
        if (promotedKeys !== undefined) {
          for (const key of promotedKeys) {
            const promoted = overrideSourceFiles.get(key);
            if (promoted === undefined) continue;
            cachedSourceFiles.set(key, promoted);
            recordKeyForPath(cachedSourceKeysByPath, pathKey, key);
          }
        }
      }
      overrides.clear();
      overrideSourceFiles.clear();
      overrideCacheKeysByPath.clear();
    },
    getUnresolvedSpecifiers: (filePath) => [
      ...(unresolvedByPathKey.get(toPathKey(filePath)) ?? []),
    ],
    host,
    setOverrides: (entries) => {
      overrides.clear();
      overrideSourceFiles.clear();
      overrideCacheKeysByPath.clear();
      for (const [filePath, text] of entries) {
        overrides.set(toPathKey(filePath), text);
      }
    },
  };
}

export class DerivedGraphFastPath {
  #state: CapturedFastPathState | undefined;
  readonly #programs = new Map<string, ResidentProjectState>();
  readonly #baselineTexts = new Map<string, BaselineTextRecord>();
  readonly #sharedNodeModulesFiles = new Map<string, ts.SourceFile>();
  #baselineTextBytes = 0;
  #hits = 0;
  #misses = 0;
  #idleWarmHandle: NodeJS.Timeout | undefined;
  #idleWarmCursor = 0;

  #commitStateAdvance(
    state: CapturedFastPathState,
    changeVersion: number,
    nextStamps: Map<string, string>,
  ): DerivedGraphFastPathAdvanceResult {
    const derivedEntry: DerivedGraphCachedEntry<DerivedReferenceGraphData> = {
      ...state.derivedEntry,
      changeVersion,
      stamps: nextStamps,
    };
    const ownersEntry: DerivedGraphCachedEntry<RegionFileOwnersData> = {
      ...state.ownersEntry,
      changeVersion,
      stamps: nextStamps,
    };
    state.changeVersion = changeVersion;
    state.stamps = nextStamps;
    state.derivedEntry = derivedEntry;
    state.ownersEntry = ownersEntry;
    return { derivedEntry, kind: 'hit', ownersEntry };
  }

  #areStaleStampsStillCurrent(
    staleFiles: ReadonlyMap<string, string>,
  ): boolean {
    for (const [filePath, expectedStamp] of staleFiles) {
      if (statStamp(filePath) !== expectedStamp) return false;
    }
    return true;
  }

  #inspectChangedFiles(
    state: CapturedFastPathState,
    staleFiles: ReadonlyMap<string, string>,
  ): ChangedFileInspection[] | undefined {
    const inspections: ChangedFileInspection[] = [];
    for (const [filePath, newStamp] of staleFiles) {
      const ownerConfigPath = state.eligibleFileOwner.get(filePath);
      if (ownerConfigPath === undefined) return undefined;
      const previous = this.#resolveBaselineText(
        state,
        ownerConfigPath,
        filePath,
      );
      if (previous === undefined) return undefined;
      const next = readStableText(filePath, newStamp, MAX_SINGLE_FILE_BYTES);
      if (next === undefined) return undefined;
      inspections.push({ filePath, next, ownerConfigPath, previous });
    }
    return inspections;
  }

  #resolveBaselineText(
    state: CapturedFastPathState,
    ownerConfigPath: string,
    filePath: string,
  ): ChangedFileInspection['previous'] | undefined {
    const resident = this.#programs.get(ownerConfigPath);
    const residentSource = resident?.program.getSourceFile(filePath);
    const baseline = this.#baselineTexts.get(filePath);
    if (
      baseline !== undefined &&
      baseline.stamp === state.stamps.get(filePath) &&
      (residentSource === undefined || baseline.text === residentSource.text)
    )
      return baseline;
    return residentSource === undefined
      ? undefined
      : { text: residentSource.text };
  }

  #groupTextChangedFiles(
    inspections: readonly ChangedFileInspection[],
  ): Map<string, ChangedFileInspection[]> | undefined {
    const byProject = new Map<string, ChangedFileInspection[]>();
    for (const inspection of inspections) {
      const { filePath, previous, next } = inspection;
      if (next.text === previous.text) {
        next.signature = previous.signature;
        continue;
      }
      const before =
        previous.signature ??
        dependencyFactsSignature(filePath, previous.text, 'before');
      next.signature = dependencyFactsSignature(filePath, next.text, 'after');
      if (before !== next.signature) return undefined;
      const list = byProject.get(inspection.ownerConfigPath);
      if (list === undefined) {
        byProject.set(inspection.ownerConfigPath, [inspection]);
      } else {
        list.push(inspection);
      }
    }
    return byProject;
  }

  #verifyProjectsWithCompiler(
    state: CapturedFastPathState,
    byProject: ReadonlyMap<string, readonly ChangedFileInspection[]>,
    signal: AbortSignal,
  ): PendingProjectUpdate[] | undefined {
    const pending: PendingProjectUpdate[] = [];
    for (const [ownerConfigPath, inspections] of byProject) {
      if (signal.aborted) {
        this.#abortPendingUpdates(pending);
        return undefined;
      }
      const descriptor = state.projects.get(ownerConfigPath);
      if (descriptor === undefined) {
        this.#abortPendingUpdates(pending);
        return undefined;
      }
      const update = this.#verifySingleProject(descriptor, inspections, signal);
      if (update === undefined) {
        this.#abortPendingUpdates(pending);
        return undefined;
      }
      pending.push(update);
    }
    return pending;
  }

  #verifySingleProject(
    descriptor: EligibleProjectDescriptor,
    inspections: readonly ChangedFileInspection[],
    signal: AbortSignal,
  ): PendingProjectUpdate | undefined {
    const changedFilePaths = inspections.map((item) => item.filePath);
    const existingResident = this.#programs.get(descriptor.configPath);
    let resident: ResidentProjectState;
    if (existingResident === undefined) {
      const controller = createProjectProgramHost(
        descriptor,
        this.#sharedNodeModulesFiles,
      );
      const oldOverrides = new Map<string, string>();
      for (const item of inspections) {
        oldOverrides.set(item.filePath, item.previous.text);
      }
      controller.setOverrides(oldOverrides);
      const initialProgram = traceProgramCreation(
        () => ({
          category: 'derived-graph',
          config: descriptor.configPath,
          role: 'baseline',
          roots: descriptor.rootNames,
          pass: 1,
        }),
        () =>
          descriptor.tsModule.createProgram({
            host: controller.host,
            options: descriptor.compilerOptions,
            rootNames: descriptor.rootNames,
          }),
      );
      resident = {
        configPath: descriptor.configPath,
        controller,
        descriptor,
        program: initialProgram,
        surfaces: new Map(),
      };
    } else {
      resident = existingResident;
    }

    const oldSurfaces = new Map<string, EmittedFileSurface>();
    try {
      for (const item of inspections) {
        if (signal.aborted) return undefined;
        let oldSurface = resident.surfaces.get(item.filePath);
        if (oldSurface === undefined) {
          oldSurface = emitFileSurface(
            descriptor.tsModule,
            resident.program,
            item.filePath,
            resident.controller.getUnresolvedSpecifiers(item.filePath),
          );
          if (oldSurface === undefined) return undefined;
          resident.surfaces.set(item.filePath, oldSurface);
        }
        oldSurfaces.set(item.filePath, oldSurface);
      }

      if (signal.aborted) return undefined;
      const newOverrides = new Map<string, string>();
      for (const item of inspections) {
        newOverrides.set(item.filePath, item.next.text);
      }
      resident.controller.clearUnresolved(changedFilePaths);
      resident.controller.setOverrides(newOverrides);
      const newProgram = traceProgramCreation(
        () => ({
          category: 'derived-graph',
          config: descriptor.configPath,
          role: 'incremental',
          roots: descriptor.rootNames,
          pass: 1,
        }),
        () =>
          descriptor.tsModule.createProgram({
            host: resident.controller.host,
            oldProgram: resident.program,
            options: descriptor.compilerOptions,
            rootNames: descriptor.rootNames,
          }),
      );

      const newSurfaces = new Map<string, EmittedFileSurface>();
      for (const item of inspections) {
        if (signal.aborted) {
          resident.controller.clearOverrides();
          return undefined;
        }
        const newSurface = emitFileSurface(
          descriptor.tsModule,
          newProgram,
          item.filePath,
          resident.controller.getUnresolvedSpecifiers(item.filePath),
        );
        const oldSurface = oldSurfaces.get(item.filePath)!;
        if (
          newSurface === undefined ||
          !isSameEmittedSurface(oldSurface, newSurface)
        ) {
          resident.controller.clearOverrides();
          return undefined;
        }
        newSurfaces.set(item.filePath, newSurface);
      }

      return { changedFilePaths, newProgram, newSurfaces, resident };
    } catch {
      resident.controller.clearOverrides();
      return undefined;
    }
  }

  #abortPendingUpdates(pending: readonly PendingProjectUpdate[]): void {
    for (const update of pending) {
      update.resident.controller.clearOverrides();
    }
  }

  #touchResidentProgram(resident: ResidentProjectState): void {
    this.#programs.delete(resident.configPath);
    this.#programs.set(resident.configPath, resident);
    while (this.#programs.size > MAX_RESIDENT_PROGRAMS) {
      const oldestKey = this.#programs.keys().next().value;
      if (oldestKey === undefined) break;
      this.#programs.delete(oldestKey);
    }
  }

  #storeBaselineText(filePath: string, entry: BaselineTextRecord): void {
    this.#deleteBaselineText(filePath);
    const { bytes } = entry;
    while (
      this.#baselineTextBytes + bytes > MAX_BASELINE_TEXT_BYTES &&
      this.#baselineTexts.size > 0
    ) {
      const oldestKey = this.#baselineTexts.keys().next().value;
      if (oldestKey === undefined) break;
      this.#deleteBaselineText(oldestKey);
    }
    if (this.#baselineTextBytes + bytes > MAX_BASELINE_TEXT_BYTES) return;
    this.#baselineTexts.set(filePath, entry);
    this.#baselineTextBytes += bytes;
  }

  #deleteBaselineText(filePath: string): void {
    const existing = this.#baselineTexts.get(filePath);
    if (existing === undefined) return;
    this.#baselineTexts.delete(filePath);
    this.#baselineTextBytes -= existing.bytes;
  }

  #pruneStaleBaselineTexts(
    stamps: ReadonlyMap<string, string>,
    eligibleFileOwner: ReadonlyMap<string, string>,
  ): void {
    for (const [filePath, entry] of this.#baselineTexts) {
      if (
        !eligibleFileOwner.has(filePath) ||
        stamps.get(filePath) !== entry.stamp
      ) {
        this.#deleteBaselineText(filePath);
      }
    }
  }

  #seedFilesSynchronously(
    seedFiles: readonly string[],
    stamps: ReadonlyMap<string, string>,
    eligibleFileOwner: ReadonlyMap<string, string>,
  ): void {
    for (const rawFile of seedFiles) {
      const filePath = normalizeAbsolutePath(rawFile);
      if (!eligibleFileOwner.has(filePath)) continue;
      const expectedStamp = stamps.get(filePath);
      if (expectedStamp === undefined || !expectedStamp.startsWith('f:')) {
        continue;
      }
      const existing = this.#baselineTexts.get(filePath);
      if (existing?.stamp === expectedStamp) continue;
      const read = readStableText(
        filePath,
        expectedStamp,
        MAX_SINGLE_FILE_BYTES,
      );
      if (read !== undefined) {
        this.#storeBaselineText(filePath, read);
      }
    }
  }

  #seedSmallWorkspaceSynchronously(
    eligibleFiles: readonly string[],
    stamps: ReadonlyMap<string, string>,
  ): void {
    let seededBytes = 0;
    for (const filePath of eligibleFiles) {
      const expectedStamp = stamps.get(filePath);
      if (expectedStamp === undefined || !expectedStamp.startsWith('f:')) {
        continue;
      }
      const existing = this.#baselineTexts.get(filePath);
      if (existing?.stamp === expectedStamp) continue;
      const remaining = MAX_SYNC_SEED_BYTES - seededBytes;
      if (remaining <= 0) return;
      const read = readStableText(
        filePath,
        expectedStamp,
        Math.min(MAX_SINGLE_FILE_BYTES, remaining),
      );
      if (read === undefined) continue;
      seededBytes += read.bytes;
      this.#storeBaselineText(filePath, read);
    }
    this.#idleWarmCursor = eligibleFiles.length;
  }

  status(): {
    baselineTextBytes: number;
    baselineTextFiles: number;
    hits: number;
    misses: number;
    residentPrograms: number;
  } {
    return {
      baselineTextBytes: this.#baselineTextBytes,
      baselineTextFiles: this.#baselineTexts.size,
      hits: this.#hits,
      misses: this.#misses,
      residentPrograms: this.#programs.size,
    };
  }

  hasUsedCallerEnvironment(): boolean {
    return this.#state?.derivedEntry.usedCallerEnvironment === true;
  }

  stopIdleWarm(): void {
    if (this.#idleWarmHandle === undefined) return;
    clearTimeout(this.#idleWarmHandle);
    this.#idleWarmHandle = undefined;
  }

  clear(): void {
    this.stopIdleWarm();
    this.#state = undefined;
    this.#programs.clear();
    this.#baselineTexts.clear();
    this.#sharedNodeModulesFiles.clear();
    this.#baselineTextBytes = 0;
    this.#hits = 0;
    this.#misses = 0;
    this.#idleWarmCursor = 0;
  }

  startIdleWarm(): void {
    if (this.#idleWarmHandle !== undefined) return;
    const state = this.#state;
    if (
      state === undefined ||
      this.#idleWarmCursor >= state.eligibleFiles.length
    ) {
      return;
    }
    const scheduleNext = () => {
      if (
        this.#state !== state ||
        this.#idleWarmCursor >= state.eligibleFiles.length ||
        this.#baselineTextBytes >= MAX_BASELINE_TEXT_BYTES
      ) {
        this.#idleWarmHandle = undefined;
        return;
      }
      const handle = setTimeout(() => {
        this.#idleWarmHandle = undefined;
        if (this.#state !== state) return;
        const batchEnd = Math.min(
          this.#idleWarmCursor + TEXT_WARM_BATCH_SIZE,
          state.eligibleFiles.length,
        );
        while (this.#idleWarmCursor < batchEnd) {
          const filePath = state.eligibleFiles[this.#idleWarmCursor]!;
          this.#idleWarmCursor++;
          const expectedStamp = state.stamps.get(filePath);
          if (expectedStamp === undefined || !expectedStamp.startsWith('f:')) {
            continue;
          }
          const existing = this.#baselineTexts.get(filePath);
          if (existing?.stamp === expectedStamp) continue;
          const remainingBytes =
            MAX_BASELINE_TEXT_BYTES - this.#baselineTextBytes;
          if (remainingBytes <= 0) return;
          const read = readStableText(
            filePath,
            expectedStamp,
            Math.min(MAX_SINGLE_FILE_BYTES, remainingBytes),
          );
          if (read !== undefined) {
            this.#storeBaselineText(filePath, read);
          }
        }
        scheduleNext();
      }, 1);
      handle.unref?.();
      this.#idleWarmHandle = handle;
    };
    scheduleNext();
  }

  capture(input: DerivedGraphFastPathCaptureInput): void {
    this.stopIdleWarm();
    if (!isGraphEligibleForFastPath(input.graph)) {
      this.#state = undefined;
      this.#programs.clear();
      return;
    }
    const existingState = this.#state;
    if (
      existingState !== undefined &&
      existingState.configHash === input.configHash &&
      existingState.changeVersion === input.derivedEntry.changeVersion &&
      existingState.derivedEntry.dataVersion ===
        input.derivedEntry.dataVersion &&
      existingState.ownersEntry.dataVersion === input.ownersEntry.dataVersion
    ) {
      return;
    }

    const excludedConfigFiles = collectExcludedConfigFiles(input);
    const projects = new Map<string, EligibleProjectDescriptor>();
    const eligibleFileOwner = new Map<string, string>();
    const ownersByFile = input.ownersEntry.payload.ownersByFile;
    const stamps = new Map(input.derivedEntry.stamps);

    for (const units of input.graph.governedSources.values()) {
      for (const unit of units.values()) {
        const descriptor = buildEligibleProjectDescriptor(unit);
        if (descriptor === undefined) continue;
        projects.set(descriptor.configPath, descriptor);
        for (const rawFile of unit.ownedFileNames) {
          const filePath = normalizeAbsolutePath(rawFile);
          if (
            !isEligibleSourceFile(filePath) ||
            excludedConfigFiles.has(filePath) ||
            isInsideNodeModules(filePath) ||
            isTransientLiminaPath(filePath) ||
            ownersByFile[filePath]?.length !== 1 ||
            stamps.get(filePath)?.startsWith('f:') !== true
          ) {
            continue;
          }
          eligibleFileOwner.set(filePath, descriptor.configPath);
        }
      }
    }

    this.#programs.clear();
    if (eligibleFileOwner.size === 0) {
      this.#state = undefined;
      return;
    }

    this.#pruneStaleBaselineTexts(stamps, eligibleFileOwner);
    const eligibleFiles = eligibleFileOwner
      .keys()
      .toArray()
      .sort(compareCodeUnits);
    this.#state = {
      changeVersion: input.derivedEntry.changeVersion,
      configHash: input.configHash,
      derivedEntry: { ...input.derivedEntry, stamps },
      eligibleFileOwner,
      eligibleFiles,
      ownersEntry: { ...input.ownersEntry, stamps },
      projects,
      stamps,
    };
    this.#idleWarmCursor = 0;

    if (input.seedFiles !== undefined && input.seedFiles.length > 0) {
      this.#seedFilesSynchronously(input.seedFiles, stamps, eligibleFileOwner);
    }
    if (eligibleFiles.length <= SYNC_SEED_FILE_LIMIT) {
      this.#seedSmallWorkspaceSynchronously(eligibleFiles, stamps);
    }
  }

  tryAdvance(
    input: DerivedGraphFastPathAdvanceInput,
  ): DerivedGraphFastPathAdvanceResult {
    const state = this.#state;
    const recordMiss = (
      seedFiles: readonly string[] = [],
    ): DerivedGraphFastPathAdvanceResult => {
      if (state !== undefined) this.#misses++;
      return { kind: 'miss', seedFiles };
    };
    if (
      state === undefined ||
      state.configHash !== input.configHash ||
      input.isDegraded ||
      input.signal.aborted ||
      (state.derivedEntry.usedCallerEnvironment === true &&
        input.isCallerEnvironmentMissing)
    ) {
      return recordMiss();
    }

    const changeVersionBefore = input.changes.version;
    const diff = input.changes.since(state.changeVersion);
    if (diff.overflow || diff.files.length > MAX_DIFF_FILES) {
      return recordMiss();
    }
    for (const filePath of diff.files) {
      if (!isDiffPathAllowed(filePath, state)) return recordMiss();
    }

    const staleFiles = collectStaleFileStamps(
      state.stamps,
      (filePath) => state.eligibleFileOwner.has(filePath),
      MAX_CHANGED_FILES,
    );
    if (staleFiles === undefined) return recordMiss();
    if (staleFiles.size === 0) {
      if (
        changeVersionBefore === state.changeVersion ||
        diff.files.length === 0
      ) {
        return recordMiss();
      }
      this.#hits++;
      return this.#commitStateAdvance(
        state,
        changeVersionBefore,
        new Map(state.stamps),
      );
    }

    const staleFilePaths = staleFiles.keys().toArray().sort(compareCodeUnits);
    const inspections = this.#inspectChangedFiles(state, staleFiles);
    if (inspections === undefined) {
      return recordMiss(staleFilePaths);
    }

    const textChangedByProject = this.#groupTextChangedFiles(inspections);
    if (textChangedByProject === undefined) {
      return recordMiss(staleFilePaths);
    }

    const pendingUpdates = this.#verifyProjectsWithCompiler(
      state,
      textChangedByProject,
      input.signal,
    );
    if (pendingUpdates === undefined) {
      return recordMiss(staleFilePaths);
    }

    if (
      input.signal.aborted ||
      input.changes.version !== changeVersionBefore ||
      !this.#areStaleStampsStillCurrent(staleFiles)
    ) {
      for (const update of pendingUpdates) {
        update.resident.controller.clearOverrides();
      }
      return recordMiss(staleFilePaths);
    }

    for (const update of pendingUpdates) {
      update.resident.controller.commitOverrides(update.changedFilePaths);
      update.resident.program = update.newProgram;
      for (const [filePath, surface] of update.newSurfaces) {
        update.resident.surfaces.set(filePath, surface);
      }
      this.#touchResidentProgram(update.resident);
    }

    const nextStamps = new Map(state.stamps);
    for (const { filePath, next } of inspections) {
      nextStamps.set(filePath, next.stamp);
      this.#storeBaselineText(filePath, next);
    }

    this.#hits++;
    return this.#commitStateAdvance(state, changeVersionBefore, nextStamps);
  }
}
