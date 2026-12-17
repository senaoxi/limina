import type { ResolvedLiminaInputs } from '#config/runner';
import { analysisHash } from '#utils/analysis-hash';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath, toPosixPath } from '#utils/path';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'pathe';
import ts from 'typescript';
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

function isExistingFile(
  filePath: string,
  virtualFiles?: ReadonlyMap<string, string>,
): boolean {
  if (virtualFiles?.has(filePath)) return true;
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function readText(
  filePath: string,
  virtualFiles?: ReadonlyMap<string, string>,
): string | undefined {
  const virtual = virtualFiles?.get(filePath);
  if (virtual !== undefined) return virtual;
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function collectRawRelativeExtends(
  configPath: string,
  configObject: JsonObject,
): string[] {
  const raw = configObject.extends;
  const specifiers =
    typeof raw === 'string'
      ? [raw]
      : Array.isArray(raw)
        ? raw.filter((entry): entry is string => typeof entry === 'string')
        : [];
  const directory = path.dirname(configPath);
  const candidates: string[] = [];
  for (const specifier of specifiers) {
    if (!specifier.startsWith('.') && !path.isAbsolute(specifier)) continue;
    const base = path.resolve(directory, specifier);
    const resolved = path.extname(base) === '.json' ? base : `${base}.json`;
    candidates.push(normalizeAbsolutePath(resolved));
  }
  return candidates;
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
  configObject: JsonObject;
  configPath: string;
  needFileCount: boolean;
  virtualFiles?: ReadonlyMap<string, string>;
}): {
  effectiveFileCount: number;
  extendedSourceFiles: string[];
  unresolvedExtends: string[];
} {
  const { configObject, configPath, needFileCount, virtualFiles } = options;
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
    readText(normalizeAbsolutePath(filePath), virtualFiles),
  );
  const host: ts.ParseConfigHost = {
    fileExists: (filePath) =>
      isExistingFile(normalizeAbsolutePath(filePath), virtualFiles),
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
      readText(normalizeAbsolutePath(filePath), virtualFiles),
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
  const unresolvedSet = new Set<string>();
  const extendedSourceFiles = sourceFile.extendedSourceFiles ?? [];
  for (const extended of extendedSourceFiles) {
    const normalized = normalizeAbsolutePath(extended);
    if (normalized === normalizedSelf) continue;
    extendedSet.add(normalized);
  }
  for (const candidate of collectRawRelativeExtends(configPath, configObject)) {
    if (!existsSync(candidate) && !virtualFiles?.has(candidate)) {
      unresolvedSet.add(candidate);
    }
  }
  return {
    effectiveFileCount: parsed.fileNames.length,
    extendedSourceFiles: [...extendedSet].sort(compareCodeUnits),
    unresolvedExtends: [...unresolvedSet].sort(compareCodeUnits),
  };
}

export function collectUserTsconfigGraph(
  options: CollectUserTsconfigGraphOptions,
): UserTsconfigGraph {
  const { config, isInActivatedRegion } = options;
  const virtualFiles = config.virtualFiles;
  const queue = [
    ...new Set(options.entryConfigPaths.map(normalizeAbsolutePath)),
  ].sort(compareCodeUnits);
  const visited = new Set<string>();
  const nodes: UserTsconfigNode[] = [];

  for (const configPath of queue) {
    if (visited.has(configPath)) continue;
    visited.add(configPath);
    if (!isInActivatedRegion(configPath)) continue;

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
        const isExists = isExistingFile(resolvedPath, virtualFiles);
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
    edges.sort(
      (left, right) =>
        compareCodeUnits(left.resolvedPath, right.resolvedPath) ||
        compareCodeUnits(left.rawPath, right.rawPath),
    );

    nodes.push({
      configPath,
      effectiveFileCount: semantics.effectiveFileCount,
      extendedSourceFiles: semantics.extendedSourceFiles,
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
