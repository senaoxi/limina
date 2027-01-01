import type { PackageManifest } from '#core/workspace/actions';
import { observeAnalysisRead } from '#utils/analysis-input';
import { normalizeAbsolutePath } from '#utils/path';
import { workflowMode } from '#utils/workflow-mode';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { ResolverFactory } from 'oxc-resolver';
import type ts from 'typescript';
import type { RuntimeEvidence } from '../import-analysis/evidence';
import type { ImportRecord } from '../import-analysis/records';
import { ResourceNodeCompatibility } from './resource-node-compatibility';
import { resolveResourceWithNode } from './resource-node-resolution';

interface ResourceRequest {
  importRecord: ImportRecord;
  options: ts.CompilerOptions;
  resolutionMode: string;
}

export type PhysicalResourceEvidence = Readonly<
  Extract<RuntimeEvidence, { kind: 'file' | 'missing' }>
>;

function isExplicitImport(mode: string): boolean {
  return mode === '99' || mode === 'import';
}

function getOccurrenceMode(request: ResourceRequest): 'import' | 'require' {
  if (['1', 'require'].includes(request.resolutionMode)) return 'require';
  return isExplicitImport(request.resolutionMode)
    ? 'import'
    : getSyntaxMode(request.importRecord);
}

function getSyntaxMode(record: ImportRecord): 'import' | 'require' {
  return ['commonjs', 'require-resolve', 'import-equals'].includes(record.kind)
    ? 'require'
    : 'import';
}

function isLocalSpecifier(specifier: string): boolean {
  return specifier.startsWith('.') || path.isAbsolute(specifier);
}

function isRegularFile(file: string): boolean {
  try {
    return statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

function resolveLocalResource(record: ImportRecord): PhysicalResourceEvidence {
  const checkedPath = normalizeAbsolutePath(
    path.resolve(path.dirname(record.filePath), record.specifier),
  );
  return existsSync(checkedPath)
    ? { authority: 'filesystem', filePath: checkedPath, kind: 'file' }
    : { checkedPath, kind: 'missing' };
}

function getPhysicalEvidence(
  resolved: string | null | undefined,
  authority: 'oxc' | 'package-export',
): PhysicalResourceEvidence {
  if (!resolved) return { kind: 'missing' };
  return existsSync(resolved)
    ? { authority, filePath: normalizeAbsolutePath(resolved), kind: 'file' }
    : { kind: 'missing' };
}

function getResourceCacheKey(request: ResourceRequest): string {
  return JSON.stringify([
    'runtime-resource',
    request.importRecord.filePath,
    request.importRecord.specifier,
    getOccurrenceMode(request),
    request.options.customConditions ?? [],
    request.options.preserveSymlinks ?? false,
  ]);
}

function resolveExactImport(
  request: ResourceRequest,
  esmPaths?: Map<string, string>,
): string | null {
  const { filePath, specifier } = request.importRecord;
  const options = {
    conditions: request.options.customConditions ?? [],
    filePath,
    mode: getOccurrenceMode(request),
    preserveSymlinks: request.options.preserveSymlinks ?? false,
    specifier,
  };
  if (
    !esmPaths ||
    !isExplicitImport(request.resolutionMode) ||
    process.env.NODE_OPTIONS
  )
    return resolveResourceWithNode(options);
  const key = JSON.stringify([
    path.dirname(filePath),
    specifier,
    options.conditions,
    options.preserveSymlinks,
    process.execPath,
    process.execArgv,
    process.env.NODE_PATH,
  ]);
  const cached = esmPaths.get(key);
  if (cached !== undefined) return cached;
  const resolved = resolveResourceWithNode(options);
  if (resolved !== null) esmPaths.set(key, resolved);
  return resolved;
}

export class ResourceResolver {
  readonly #nodeCompatibility: ResourceNodeCompatibility;

  readonly #resolvers = new Map<string, ResolverFactory>();

  readonly #results = new Map<string, PhysicalResourceEvidence>();

  constructor(
    readOwnerManifest?: (manifestPath: string) => PackageManifest | undefined,
  ) {
    this.#nodeCompatibility = new ResourceNodeCompatibility(readOwnerManifest);
  }

  #getResolver(request: ResourceRequest): ResolverFactory {
    const mode = getOccurrenceMode(request);
    const conditionNames = [
      'node',
      mode,
      ...(request.options.customConditions ?? []),
    ];
    const isSymlinks = !request.options.preserveSymlinks;
    const key = JSON.stringify([
      'runtime-resource',
      mode,
      conditionNames,
      isSymlinks,
    ]);
    const cached = this.#resolvers.get(key);
    if (cached !== undefined) return cached;
    const resolver = new ResolverFactory({
      conditionNames,
      extensions: [],
      nodePath: false,
      symlinks: isSymlinks,
    });
    this.#resolvers.set(key, resolver);
    return resolver;
  }

  #resolveUncached(
    request: ResourceRequest,
    esmPaths?: Map<string, string>,
  ): PhysicalResourceEvidence {
    const { filePath, specifier } = request.importRecord;
    if (isLocalSpecifier(specifier))
      return resolveLocalResource(request.importRecord);
    const result = this.#getResolver(request).sync(
      path.dirname(filePath),
      specifier,
    );
    if (
      result.packageJsonPath === undefined ||
      this.#nodeCompatibility.requiresNode({
        filePath,
        specifier,
        packageJsonPath: result.packageJsonPath,
      })
    ) {
      return getPhysicalEvidence(
        resolveExactImport(request, esmPaths),
        'package-export',
      );
    }
    return getPhysicalEvidence(result.path, 'oxc');
  }

  #observe(
    request: ResourceRequest,
    key: string,
    result: PhysicalResourceEvidence,
  ): void {
    // A local hit depends only on presence at the lexical path. Package
    // lookups, misses and non-files still require the resolver to replay.
    if (
      result.kind === 'file' &&
      result.authority === 'filesystem' &&
      isRegularFile(result.filePath)
    ) {
      const { filePath } = result;
      observeAnalysisRead({
        key,
        path: filePath,
        descriptor: { kind: 'file', path: filePath },
        value: true,
        read: () => isRegularFile(filePath),
      });
      return;
    }
    observeAnalysisRead({
      key,
      path:
        result.kind === 'file'
          ? result.filePath
          : (result.checkedPath ?? request.importRecord.filePath),
      value: result,
      read: () => {
        const replay = new ResourceResolver();
        try {
          return replay.#resolveUncached(request);
        } finally {
          replay.dispose();
        }
      },
    });
  }

  resolve(
    request: ResourceRequest,
    esmPaths?: Map<string, string>,
  ): PhysicalResourceEvidence {
    const key = getResourceCacheKey(request);
    const cached = this.#results.get(key);
    if (cached !== undefined) return cached;
    const result = Object.freeze(this.#resolveUncached(request, esmPaths));
    if (workflowMode() === 'active') this.#observe(request, key, result);
    this.#results.set(key, result);
    return result;
  }

  dispose(): void {
    for (const resolver of this.#resolvers.values()) resolver.clearCache();
    this.#nodeCompatibility.clear();
    this.#resolvers.clear();
    this.#results.clear();
  }
}
