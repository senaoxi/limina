import type { AstroSemanticToolchain } from '#checkers';
import { observeAnalysisRead } from '#utils/analysis-input';
import { configFileStamp, readStampedConfig } from '#utils/config-file-stamp';
import { isPathInsideDirectory, normalizeAbsolutePath } from '#utils/path';
import { readPhysicalTypeScriptContent } from '#utils/typescript-bom';
import { existsSync, realpathSync } from 'node:fs';
import path from 'pathe';
import type ts from 'typescript';
import { isUnpatchedTypeScriptReadFile } from '../../checker/astro-semantic-runtime';
import { isDeclarationFile } from '../import-graph/declaration-classifier';
import type { TypeScriptSemanticProject } from '../typescript-semantic/contracts';

const ASTRO_ROOT_AMBIENT_FILES = new Set([
  'env.d.ts',
  'client.d.ts',
  'astro-jsx.d.ts',
  'jsx-runtime.d.ts',
  'types.d.ts',
]);

const MAX_PINNED_DOCUMENTS = 256;
const MAX_IMMUTABLE_TEXT_ENTRIES = 256;

const sharedImmutableTextCache = new Map<
  string,
  { readonly stamp: string; readonly text: string }
>();

export function readSharedImmutableDeclarationText(
  fileName: string,
  read: () => string | undefined,
): string | undefined {
  const normalized = normalizeAbsolutePath(fileName);
  const cached = sharedImmutableTextCache.get(normalized);
  if (
    cached !== undefined &&
    readStampedConfig(fileName, () => cached.text, cached.stamp).configStamp !==
      undefined
  ) {
    observeAnalysisRead({
      path: fileName,
      key: JSON.stringify(['typescript-content', fileName, 'physical']),
      descriptor: {
        kind: 'typescript-content',
        path: fileName,
        reader: 'physical',
      },
      configStamp: cached.stamp,
      value: cached.text,
      read: () => readPhysicalTypeScriptContent(fileName),
    });
    sharedImmutableTextCache.delete(normalized);
    sharedImmutableTextCache.set(normalized, cached);
    return cached.text;
  }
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
  if (value !== undefined && configStamp !== undefined) {
    sharedImmutableTextCache.delete(normalized);
    while (sharedImmutableTextCache.size >= MAX_IMMUTABLE_TEXT_ENTRIES) {
      const oldest = sharedImmutableTextCache.keys().next().value;
      if (oldest === undefined) break;
      sharedImmutableTextCache.delete(oldest);
    }
    sharedImmutableTextCache.set(normalized, {
      stamp: configStamp,
      text: value,
    });
  }
  return value;
}

const sharedRegistriesByCompiler = new WeakMap<
  typeof ts,
  Map<string, ts.DocumentRegistry>
>();

function safeRealPath(filePath: string): string {
  const normalized = normalizeAbsolutePath(filePath);
  try {
    return existsSync(normalized)
      ? normalizeAbsolutePath(realpathSync.native(normalized))
      : normalized;
  } catch {
    return normalized;
  }
}

function countNodeModulesSegments(normalizedPath: string): number {
  let count = 0;
  for (const segment of normalizedPath.split('/')) {
    if (segment === 'node_modules') count += 1;
  }
  return count;
}

function isAstroAmbientEntry(
  canonicalFile: string,
  astroInstallRealDirectory: string,
): boolean {
  const relative = path.relative(astroInstallRealDirectory, canonicalFile);
  return (
    relative !== '..' &&
    !relative.startsWith('../') &&
    (ASTRO_ROOT_AMBIENT_FILES.has(relative) ||
      relative === 'templates/content/types.d.ts' ||
      (relative.startsWith('types/') &&
        !relative.slice('types/'.length).includes('/') &&
        /\.d\.[cm]?ts$/iu.test(relative)))
  );
}

export interface AstroLoadingScope {
  readonly loadingCeiling: NonNullable<
    TypeScriptSemanticProject['loadingCeiling']
  >;
  readonly isShareableImmutableDeclaration: (normalizedFile: string) => boolean;
}

export function createAstroLoadingScope(options: {
  compilerOptions: ts.CompilerOptions;
  governanceRootDir?: string;
  packageRootDir: string;
  rootFiles: readonly string[];
  toolchain: AstroSemanticToolchain;
}): AstroLoadingScope {
  const { compilerOptions, toolchain } = options;
  const roots = new Set(options.rootFiles.map(normalizeAbsolutePath));
  const defaultLibraryPath =
    typeof toolchain.tsModule.getDefaultLibFilePath === 'function'
      ? toolchain.tsModule.getDefaultLibFilePath(compilerOptions)
      : undefined;
  const defaultLibraryDirectory =
    defaultLibraryPath === undefined
      ? undefined
      : normalizeAbsolutePath(path.dirname(defaultLibraryPath));
  const defaultLibraryRealDirectory =
    defaultLibraryDirectory === undefined
      ? undefined
      : safeRealPath(defaultLibraryDirectory);
  const astroInstallDirectory = normalizeAbsolutePath(
    toolchain.astroInstall.directory,
  );
  const astroInstallRealDirectory = safeRealPath(astroInstallDirectory);
  const packageRootRealDirectory = safeRealPath(options.packageRootDir);
  const governanceRootRealDirectory =
    options.governanceRootDir === undefined
      ? undefined
      : safeRealPath(options.governanceRootDir);
  const baseNodeModulesDepth = countNodeModulesSegments(
    governanceRootRealDirectory ?? packageRootRealDirectory,
  );
  const isAstroExternal =
    countNodeModulesSegments(astroInstallRealDirectory) > baseNodeModulesDepth;
  const languageServerDirectory =
    toolchain.paths.languageServer === undefined
      ? undefined
      : path.dirname(toolchain.paths.languageServer);
  const languageServerTypesRealDirectory =
    languageServerDirectory === undefined
      ? undefined
      : safeRealPath(path.join(languageServerDirectory, 'types'));

  const realPathCache = new Map<string, string>();
  const getCanonical = (normalized: string): string => {
    const cached = realPathCache.get(normalized);
    if (cached !== undefined) return cached;
    const resolved = safeRealPath(normalized);
    realPathCache.set(normalized, resolved);
    return resolved;
  };

  type DeclarationScope = 'project' | 'environment' | 'excluded';
  const decisionCache = new Map<string, DeclarationScope>();
  const declarationScope = (normalized: string): DeclarationScope => {
    const prior = decisionCache.get(normalized);
    if (prior !== undefined) return prior;
    const scope = classifyDeclaration(normalized);
    decisionCache.set(normalized, scope);
    return scope;
  };

  const classifyDeclaration = (normalized: string): DeclarationScope => {
    if (roots.has(normalized)) return 'project';
    if (
      defaultLibraryDirectory !== undefined &&
      isPathInsideDirectory(normalized, defaultLibraryDirectory)
    )
      return 'environment';
    const canonical = getCanonical(normalized);
    if (
      defaultLibraryRealDirectory !== undefined &&
      isPathInsideDirectory(canonical, defaultLibraryRealDirectory)
    )
      return 'environment';
    if (isPathInsideDirectory(canonical, astroInstallRealDirectory)) {
      if (!isAstroExternal) return 'project';
      return isAstroAmbientEntry(canonical, astroInstallRealDirectory)
        ? 'environment'
        : 'excluded';
    }
    if (
      languageServerTypesRealDirectory !== undefined &&
      isPathInsideDirectory(canonical, languageServerTypesRealDirectory)
    )
      return 'environment';
    if (
      governanceRootRealDirectory !== undefined &&
      isPathInsideDirectory(canonical, governanceRootRealDirectory)
    ) {
      const relative = path.relative(governanceRootRealDirectory, canonical);
      return relative.split('/').includes('node_modules')
        ? 'excluded'
        : 'project';
    }
    return countNodeModulesSegments(canonical) <= baseNodeModulesDepth
      ? 'project'
      : 'excluded';
  };

  const isShareableImmutableDeclaration = (normalized: string): boolean => {
    if (!isDeclarationFile(normalized) || roots.has(normalized)) return false;
    if (
      defaultLibraryDirectory !== undefined &&
      isPathInsideDirectory(normalized, defaultLibraryDirectory) &&
      /^lib(?:\.[^/]+)?\.d\.ts$/u.test(path.basename(normalized))
    )
      return true;
    if (!isAstroExternal) return false;
    const canonical = getCanonical(normalized);
    return (
      (isPathInsideDirectory(canonical, astroInstallRealDirectory) &&
        isAstroAmbientEntry(canonical, astroInstallRealDirectory)) ||
      (languageServerTypesRealDirectory !== undefined &&
        isPathInsideDirectory(canonical, languageServerTypesRealDirectory))
    );
  };

  const isAllowedNonDeclaration = (normalized: string): boolean => {
    if (!isAstroExternal || roots.has(normalized)) return true;
    // Prevent astro/client.d.ts dynamic type references to Image.astro
    // from dragging internal node_modules/astro/components/*.astro into every
    // Astro project's compiler transform pipeline.
    return !isPathInsideDirectory(
      getCanonical(normalized),
      astroInstallRealDirectory,
    );
  };

  return {
    loadingCeiling: (file, localImporter) => {
      const normalized = normalizeAbsolutePath(file);
      if (!isDeclarationFile(normalized))
        return isAllowedNonDeclaration(normalized);
      // Injected Astro declarations also use local paths into astro/dist.
      // Only project inputs can admit another declaration beyond the package boundary.
      if (
        localImporter !== undefined &&
        !compilerOptions.noResolve &&
        (!isDeclarationFile(localImporter) ||
          declarationScope(normalizeAbsolutePath(localImporter)) === 'project')
      )
        decisionCache.set(normalized, 'project');
      return declarationScope(normalized) !== 'excluded';
    },
    isShareableImmutableDeclaration,
  };
}

function readSourceFileScriptKind(
  sourceFile: ts.SourceFile,
  fallback: ts.ScriptKind | undefined,
): ts.ScriptKind | undefined {
  return (
    (sourceFile as ts.SourceFile & { readonly scriptKind?: ts.ScriptKind })
      .scriptKind ?? fallback
  );
}

function createPinnedDocumentRegistry(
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

  const pinKey = (
    pathKey: ts.Path,
    key: ts.DocumentRegistryBucketKey,
    scriptKind: ts.ScriptKind | undefined,
    impliedNodeFormat: ts.ResolutionMode,
  ): string =>
    `${key}\0${pathKey}\0${scriptKind ?? ''}\0${impliedNodeFormat ?? ''}`;

  const pinIfImmutable = (
    fileName: string,
    pathKey: ts.Path,
    compilationSettingsOrHost:
      | ts.CompilerOptions
      | ts.MinimalResolutionCacheHost,
    key: ts.DocumentRegistryBucketKey,
    scriptSnapshot: ts.IScriptSnapshot,
    version: string,
    scriptKind: ts.ScriptKind | undefined,
    languageVersionOrOptions:
      | ts.ScriptTarget
      | ts.CreateSourceFileOptions
      | undefined,
    sourceFile: ts.SourceFile,
  ): void => {
    if (!version.startsWith('immutable:')) return;
    const impliedNodeFormat = sourceFile.impliedNodeFormat;
    const resolvedScriptKind = readSourceFileScriptKind(sourceFile, scriptKind);
    const id = pinKey(pathKey, key, resolvedScriptKind, impliedNodeFormat);
    if (pinned.has(id)) {
      const existing = pinned.get(id)!;
      pinned.delete(id);
      pinned.set(id, existing);
      return;
    }
    // Acquire an extra reference so immutable lib/ambient ASTs survive across
    // context evictions and manager lifecycles without reparsing.
    raw.acquireDocumentWithKey(
      fileName,
      pathKey,
      compilationSettingsOrHost,
      key,
      scriptSnapshot,
      version,
      scriptKind,
      languageVersionOrOptions,
    );
    pinned.set(id, {
      key,
      path: pathKey,
      scriptKind: resolvedScriptKind,
      impliedNodeFormat,
    });
    while (pinned.size > MAX_PINNED_DOCUMENTS) {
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
        // Ignore if already released by a compiler version mismatch.
      }
    }
  };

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
      pinIfImmutable(
        fileName,
        pathKey,
        compilationSettingsOrHost,
        key,
        scriptSnapshot,
        version,
        scriptKind,
        sourceFileOptions,
        sourceFile,
      );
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

export function getSharedAstroDocumentRegistry(
  tsModule: typeof ts,
  host: ts.LanguageServiceHost,
): ts.DocumentRegistry | undefined {
  if (typeof tsModule.createDocumentRegistry !== 'function') return undefined;
  const isCaseSensitiveFileNames =
    host.useCaseSensitiveFileNames?.() ??
    tsModule.sys.useCaseSensitiveFileNames;
  const jsDocumentParsingMode = host.jsDocParsingMode;
  const registryKey = `${String(isCaseSensitiveFileNames)}:${String(jsDocumentParsingMode ?? '')}`;
  let byKey = sharedRegistriesByCompiler.get(tsModule);
  if (byKey === undefined) {
    byKey = new Map();
    sharedRegistriesByCompiler.set(tsModule, byKey);
  }
  let registry = byKey.get(registryKey);
  if (registry === undefined) {
    registry = createPinnedDocumentRegistry(
      tsModule.createDocumentRegistry(
        isCaseSensitiveFileNames,
        '',
        jsDocumentParsingMode,
      ),
    );
    byKey.set(registryKey, registry);
  }
  return registry;
}

export function attachImmutableScriptVersioning(options: {
  contextIdentity: string;
  host: ts.LanguageServiceHost;
  isShareableImmutableDeclaration: (normalizedFile: string) => boolean;
  tsModule: typeof ts;
}): void {
  const { contextIdentity, host, isShareableImmutableDeclaration, tsModule } =
    options;
  const rawGetScriptVersion = host.getScriptVersion.bind(host);
  const canShareImmutable =
    tsModule.sys !== undefined && isUnpatchedTypeScriptReadFile(tsModule.sys);
  const prefix = `${contextIdentity}:`;
  host.getScriptVersion = (fileName) => {
    if (canShareImmutable) {
      const normalized = normalizeAbsolutePath(fileName);
      if (isShareableImmutableDeclaration(normalized)) {
        const stamp = configFileStamp(normalized);
        if (stamp !== undefined) return `immutable:${stamp}`;
      }
    }
    return `${prefix}${rawGetScriptVersion(fileName)}`;
  };
}
