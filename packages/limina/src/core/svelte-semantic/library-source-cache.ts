import { configFileStamp, readStampedConfig } from '#utils/config-file-stamp';
import { normalizeAbsolutePath } from '#utils/path';
import path from 'pathe';
import ts from 'typescript';
import { preparePhysicalTypeScriptContentObservation } from '../analysis-cache/epoch-inputs';

interface CachedLibrarySourceFile {
  readonly observe: (() => void) | undefined;
  readonly sourceFile: ts.SourceFile;
  readonly stamp: string;
  readonly text: string;
}

const MAX_CACHED_LIBRARY_FILES = 512;
const defaultTypeScriptReadFile = ts.sys.readFile;
const librarySourceCacheByCompiler = new WeakMap<
  typeof ts,
  Map<string, CachedLibrarySourceFile>
>();

function cacheForCompiler(
  tsModule: typeof ts,
): Map<string, CachedLibrarySourceFile> {
  let cache = librarySourceCacheByCompiler.get(tsModule);
  if (cache === undefined) {
    cache = new Map();
    librarySourceCacheByCompiler.set(tsModule, cache);
  }
  return cache;
}

function isBuiltInLibraryFile(
  normalizedFileName: string,
  defaultLibraryDirectory: string,
): boolean {
  return (
    normalizeAbsolutePath(path.dirname(normalizedFileName)) ===
      defaultLibraryDirectory &&
    /^lib(?:\.[^/]+)?\.d\.ts$/u.test(path.basename(normalizedFileName))
  );
}

function createLibraryCacheKey(options: {
  compilerOptions: ts.CompilerOptions;
  fileName: string;
  languageVersionOrOptions: ts.ScriptTarget | ts.CreateSourceFileOptions;
  scriptKind: ts.ScriptKind | undefined;
  shouldSetParentNodes: boolean;
  isCaseSensitiveFileNames: boolean;
}): string {
  const { languageVersionOrOptions: target, compilerOptions } = options;
  const languageVersion =
    typeof target === 'object' ? target.languageVersion : target;
  const impliedNodeFormat =
    typeof target === 'object' ? target.impliedNodeFormat : undefined;
  const jsDocumentParsingMode =
    typeof target === 'object' ? target.jsDocParsingMode : undefined;
  return JSON.stringify([
    options.fileName,
    languageVersion,
    impliedNodeFormat ?? null,
    jsDocumentParsingMode ?? null,
    options.scriptKind ?? null,
    options.shouldSetParentNodes,
    options.isCaseSensitiveFileNames,
    compilerOptions.target ?? null,
    compilerOptions.module ?? null,
    compilerOptions.moduleDetection ?? null,
    compilerOptions.strict ?? null,
    compilerOptions.alwaysStrict ?? null,
    compilerOptions.strictNullChecks ?? null,
    compilerOptions.useDefineForClassFields ?? null,
  ]);
}

function canBypassPhysicalLibraryRead(tsModule: typeof ts): boolean {
  return (
    tsModule === ts &&
    ts.sys.readFile === defaultTypeScriptReadFile &&
    !('mock' in ts.sys.readFile)
  );
}

/**
 * Fast path for immutable physical TypeScript lib.*.d.ts files: when the file
 * stamp matches a cached entry, re-emits the exact physical analysis read
 * observation without re-reading multi-megabyte lib files from disk or reparsing.
 */
export function tryGetStampedSharedLibrarySourceFile(options: {
  compilerOptions: ts.CompilerOptions;
  defaultLibraryDirectory: string;
  fileName: string;
  isVirtual?: boolean;
  languageVersionOrOptions: ts.ScriptTarget | ts.CreateSourceFileOptions;
  scriptKind?: ts.ScriptKind;
  shouldCreateNewSourceFile?: boolean;
  shouldSetParentNodes: boolean;
  tsModule: typeof ts;
}): ts.SourceFile | undefined {
  const {
    compilerOptions,
    defaultLibraryDirectory,
    fileName,
    isVirtual,
    languageVersionOrOptions,
    scriptKind,
    shouldCreateNewSourceFile,
    shouldSetParentNodes,
    tsModule,
  } = options;
  if (
    shouldCreateNewSourceFile === true ||
    isVirtual === true ||
    compilerOptions.libReplacement === true ||
    !canBypassPhysicalLibraryRead(tsModule) ||
    !isBuiltInLibraryFile(fileName, defaultLibraryDirectory)
  ) {
    return undefined;
  }
  const cache = cacheForCompiler(tsModule);
  const key = createLibraryCacheKey({
    compilerOptions,
    fileName,
    isCaseSensitiveFileNames: tsModule.sys.useCaseSensitiveFileNames,
    languageVersionOrOptions,
    scriptKind,
    shouldSetParentNodes,
  });
  const cached = cache.get(key);
  if (cached === undefined || cached.observe === undefined) return undefined;
  if (
    readStampedConfig(fileName, () => cached.text, cached.stamp).configStamp ===
    undefined
  ) {
    return undefined;
  }
  cached.observe();
  cache.delete(key);
  cache.set(key, cached);
  return cached.sourceFile;
}

export function getOrCreateSharedLibrarySourceFile(options: {
  compilerOptions: ts.CompilerOptions;
  defaultLibraryDirectory: string;
  fileName: string;
  isVirtual?: boolean;
  languageVersionOrOptions: ts.ScriptTarget | ts.CreateSourceFileOptions;
  scriptKind?: ts.ScriptKind;
  shouldCreateNewSourceFile?: boolean;
  shouldSetParentNodes: boolean;
  text: string;
  tsModule: typeof ts;
}): ts.SourceFile {
  const {
    compilerOptions,
    defaultLibraryDirectory,
    fileName,
    isVirtual,
    languageVersionOrOptions,
    scriptKind,
    shouldCreateNewSourceFile,
    shouldSetParentNodes,
    text,
    tsModule,
  } = options;
  if (
    shouldCreateNewSourceFile === true ||
    isVirtual === true ||
    compilerOptions.libReplacement === true ||
    !isBuiltInLibraryFile(fileName, defaultLibraryDirectory)
  ) {
    return tsModule.createSourceFile(
      fileName,
      text,
      languageVersionOrOptions,
      shouldSetParentNodes,
      scriptKind,
    );
  }
  const stamp = configFileStamp(fileName);
  if (stamp === undefined) {
    return tsModule.createSourceFile(
      fileName,
      text,
      languageVersionOrOptions,
      shouldSetParentNodes,
      scriptKind,
    );
  }
  const cache = cacheForCompiler(tsModule);
  const key = createLibraryCacheKey({
    compilerOptions,
    fileName,
    isCaseSensitiveFileNames: tsModule.sys.useCaseSensitiveFileNames,
    languageVersionOrOptions,
    scriptKind,
    shouldSetParentNodes,
  });
  const cached = cache.get(key);
  if (cached !== undefined && cached.stamp === stamp && cached.text === text) {
    cache.delete(key);
    cache.set(key, cached);
    return cached.sourceFile;
  }
  const sourceFile = tsModule.createSourceFile(
    fileName,
    text,
    languageVersionOrOptions,
    shouldSetParentNodes,
    scriptKind,
  );
  let observe: (() => void) | undefined;
  if (canBypassPhysicalLibraryRead(tsModule)) {
    const observation = preparePhysicalTypeScriptContentObservation(
      fileName,
      stamp,
    );
    if (observation.configStamp === stamp && observation.value === text) {
      observe = observation.observe;
    }
  }
  if (cache.has(key)) cache.delete(key);
  while (cache.size >= MAX_CACHED_LIBRARY_FILES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(key, { observe, sourceFile, stamp, text });
  return sourceFile;
}
