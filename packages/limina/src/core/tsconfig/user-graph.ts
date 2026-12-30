import type { ResolvedLiminaInputs } from '#config/runner';
import { analysisHash } from '#utils/analysis-hash';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath, toPosixPath } from '#utils/path';
import { readFileSync, statSync } from 'node:fs';
import path from 'pathe';
import ts from 'typescript';
import { currentIncrementalTrace } from '../../application/analysis/incremental-trace';
import type { JsonObject } from './action-types';
import {
  isDefaultTsconfigPath,
  isLiminaArtifactPath,
  isOrdinaryTypecheckConfigPath,
  readJsonConfig,
  TsconfigInputError,
} from './config-paths';
import { collectReferencePathInfosFromConfigObject } from './reference-paths';
import { isLiminaSolutionConfig } from './solution-role';

export type UserTsconfigRole = 'solution' | 'source';

export interface UserTsconfigReferenceEdge {
  readonly exists: boolean;
  readonly isInActivatedRegion: boolean;
  readonly isLiminaArtifact: boolean;
  readonly isOrdinaryTsconfig: boolean;
  readonly rawPath: string;
  readonly resolvedPath: string;
}

export interface UserTsconfigNode {
  readonly configPath: string;
  readonly effectiveFileCount: number;
  readonly extendedSourceFiles: readonly string[];
  readonly hasReferences: boolean;
  readonly referenceProblems: readonly string[];
  readonly references: readonly UserTsconfigReferenceEdge[];
  readonly referencesInvalid: boolean;
  readonly role: UserTsconfigRole;
  readonly unresolvedExtends: readonly string[];
}

export interface UserTsconfigGraph {
  readonly dataVersion: string;
  readonly nodes: readonly UserTsconfigNode[];
  readonly rootDir: string;
}

export interface CollectUserTsconfigGraphOptions {
  readonly config: ResolvedLiminaInputs;
  readonly entryConfigPaths: readonly string[];
  readonly isInActivatedRegion: (configPath: string) => boolean;
}

const frameworkExtraExtensions: readonly ts.FileExtensionInfo[] = [
  {
    extension: 'vue',
    isMixedContent: true,
    scriptKind: ts.ScriptKind.Deferred,
  },
  {
    extension: 'svelte',
    isMixedContent: true,
    scriptKind: ts.ScriptKind.Deferred,
  },
  {
    extension: 'astro',
    isMixedContent: true,
    scriptKind: ts.ScriptKind.Deferred,
  },
];

interface UserGraphReadCache {
  readonly exists: Map<string, boolean>;
  readonly text: Map<string, string | null>;
}

function isExistingFile(
  filePath: string,
  virtualFiles?: ReadonlyMap<string, string>,
  cache?: UserGraphReadCache,
): boolean {
  if (virtualFiles?.has(filePath)) return true;
  const cached = cache?.exists.get(filePath);
  if (cached !== undefined) return cached;
  let isFile: boolean;
  try {
    isFile = statSync(filePath).isFile();
  } catch {
    isFile = false;
  }
  cache?.exists.set(filePath, isFile);
  return isFile;
}

function readText(
  filePath: string,
  virtualFiles?: ReadonlyMap<string, string>,
  cache?: UserGraphReadCache,
): string | undefined {
  const virtual = virtualFiles?.get(filePath);
  if (virtual !== undefined) return virtual;
  if (cache !== undefined) {
    const cached = cache.text.get(filePath);
    if (cached !== undefined) return cached ?? undefined;
  }
  let text: string | undefined;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    text = undefined;
  }
  if (cache !== undefined) {
    cache.text.set(filePath, text ?? null);
    if (text !== undefined) cache.exists.set(filePath, true);
  }
  return text;
}

function isFastPathEmptySolution(configObject: JsonObject): boolean {
  return (
    Array.isArray(configObject.files) &&
    configObject.files.length === 0 &&
    !Object.hasOwn(configObject, 'include') &&
    !Object.hasOwn(configObject, 'extends')
  );
}

function inspectTsconfigSemantics(options: {
  cache: UserGraphReadCache;
  configObject: JsonObject;
  configPath: string;
  needFileCount: boolean;
  virtualFiles?: ReadonlyMap<string, string>;
}): {
  effectiveFileCount: number;
  extendedSourceFiles: string[];
  unresolvedExtends: string[];
} {
  const { cache, configObject, configPath, needFileCount, virtualFiles } =
    options;
  const hasExtends = Object.hasOwn(configObject, 'extends');
  if (!hasExtends && !needFileCount) {
    return {
      effectiveFileCount: 0,
      extendedSourceFiles: [],
      unresolvedExtends: [],
    };
  }
  if (!hasExtends && isFastPathEmptySolution(configObject)) {
    return {
      effectiveFileCount: 0,
      extendedSourceFiles: [],
      unresolvedExtends: [],
    };
  }
  const sourceFile = ts.readJsonConfigFile(configPath, (filePath) =>
    readText(normalizeAbsolutePath(filePath), virtualFiles, cache),
  );
  // An ancestor can resolve via .json while the exact name is still absent.
  // Keep the compiler's failed probes at every depth for Daemon invalidation.
  const unresolvedSet = new Set<string>();
  const host: ts.ParseConfigHost = {
    fileExists(filePath) {
      const file = normalizeAbsolutePath(filePath);
      const isFile = isExistingFile(file, virtualFiles, cache);
      if (!isFile) unresolvedSet.add(file);
      return isFile;
    },
    readDirectory: needFileCount
      ? (rootDirectory, extensions, excludes, includes, depth) =>
          ts.sys.readDirectory(
            rootDirectory,
            extensions,
            excludes,
            includes,
            depth,
          )
      : () => [],
    readFile: (filePath) =>
      readText(normalizeAbsolutePath(filePath), virtualFiles, cache),
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
  };
  const parsed = ts.parseJsonSourceFileConfigFileContent(
    sourceFile,
    host,
    path.dirname(configPath),
    undefined,
    configPath,
    undefined,
    frameworkExtraExtensions,
  );
  const normalizedSelf = normalizeAbsolutePath(configPath);
  const extendedSet = new Set<string>();
  const extendedSourceFiles = sourceFile.extendedSourceFiles ?? [];
  for (const extended of extendedSourceFiles) {
    const normalized = normalizeAbsolutePath(extended);
    if (normalized === normalizedSelf) continue;
    extendedSet.add(normalized);
  }
  return {
    effectiveFileCount: parsed.fileNames.length,
    extendedSourceFiles: [...extendedSet],
    unresolvedExtends: [...unresolvedSet].sort(compareCodeUnits),
  };
}

export function collectUserTsconfigGraph(
  options: CollectUserTsconfigGraphOptions,
): UserTsconfigGraph {
  const { config, isInActivatedRegion } = options;
  const virtualFiles = config.virtualFiles;
  const readCache: UserGraphReadCache = {
    exists: new Map(),
    text: new Map(),
  };
  const queue = [
    ...new Set(options.entryConfigPaths.map(normalizeAbsolutePath)),
  ].sort(compareCodeUnits);
  const visited = new Set<string>();
  const nodes: UserTsconfigNode[] = [];

  for (const configPath of queue) {
    if (visited.has(configPath)) continue;
    visited.add(configPath);
    if (!isInActivatedRegion(configPath)) continue;

    const trace = currentIncrementalTrace();
    const started = trace?.now();
    let configObject: JsonObject;
    try {
      configObject = readJsonConfig(config, configPath, virtualFiles);
    } catch (error) {
      if (error instanceof TsconfigInputError) continue;
      throw error;
    }

    const hasReferences = Object.hasOwn(configObject, 'references');
    const isDefault = isDefaultTsconfigPath(configPath);
    const semantics = inspectTsconfigSemantics({
      cache: readCache,
      configObject,
      configPath,
      needFileCount: isDefault && hasReferences,
      virtualFiles,
    });
    const isSolution = isLiminaSolutionConfig({
      configObject,
      configPath,
      fileNames: Array.from<string>({ length: semantics.effectiveFileCount }),
    });
    const role: UserTsconfigRole = isSolution ? 'solution' : 'source';

    const rawReferences = hasReferences
      ? collectReferencePathInfosFromConfigObject(
          config.rootDir,
          configPath,
          configObject,
        )
      : { problems: [], references: [] };

    const edges: UserTsconfigReferenceEdge[] = rawReferences.references.map(
      (reference) => {
        const resolvedPath = normalizeAbsolutePath(reference.resolvedPath);
        const isExists = isExistingFile(resolvedPath, virtualFiles, readCache);
        const isLiminaArtifact = isLiminaArtifactPath(
          resolvedPath,
          config.rootDir,
        );
        const isOrdinaryTsconfig =
          isOrdinaryTypecheckConfigPath(resolvedPath) && !isLiminaArtifact;
        const isInRegion = isInActivatedRegion(resolvedPath);
        if (isSolution && isExists && isOrdinaryTsconfig && isInRegion) {
          queue.push(resolvedPath);
        }
        return {
          exists: isExists,
          isInActivatedRegion: isInRegion,
          isLiminaArtifact,
          isOrdinaryTsconfig,
          rawPath: reference.rawPath,
          resolvedPath,
        };
      },
    );
    // Capture compiler traversal and declared reference order before
    // canonicalizing the sets used for invalidation and graph identity.
    trace?.emit({
      kind: 'config-dependencies',
      config: trace.path(configPath),
      role,
      extended: trace.paths(semantics.extendedSourceFiles),
      missing: trace.paths(semantics.unresolvedExtends),
      references: trace.paths(edges.map((edge) => edge.resolvedPath)),
      durationUs: trace.elapsed(started),
    });
    edges.sort(
      (left, right) =>
        compareCodeUnits(left.resolvedPath, right.resolvedPath) ||
        compareCodeUnits(left.rawPath, right.rawPath),
    );
    nodes.push({
      configPath,
      effectiveFileCount: semantics.effectiveFileCount,
      extendedSourceFiles: semantics.extendedSourceFiles.sort(compareCodeUnits),
      hasReferences,
      referenceProblems: [...rawReferences.problems],
      references: edges,
      referencesInvalid: rawReferences.problems.length > 0,
      role,
      unresolvedExtends: semantics.unresolvedExtends,
    });
  }

  nodes.sort((left, right) =>
    compareCodeUnits(
      toPosixPath(left.configPath),
      toPosixPath(right.configPath),
    ),
  );
  const dataVersion = analysisHash([
    'user-tsconfig-graph-v1',
    config.rootDir,
    nodes.map((node) => ({
      configPath: node.configPath,
      hasReferences: node.hasReferences,
      referenceProblems: node.referenceProblems,
      references: node.references.map((edge) => [
        edge.rawPath,
        edge.resolvedPath,
        edge.exists,
        edge.isOrdinaryTsconfig,
        edge.isLiminaArtifact,
        edge.isInActivatedRegion,
      ]),
      referencesInvalid: node.referencesInvalid,
      role: node.role,
    })),
  ]);
  return {
    dataVersion,
    nodes,
    rootDir: config.rootDir,
  };
}
