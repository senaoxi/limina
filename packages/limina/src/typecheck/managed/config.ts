import type { PreparedTsconfigGraph } from '#core/build-graph/runner';
import { compareCodeUnits } from '#utils/collections';
import { formatConfigFileStamp } from '#utils/config-file-stamp';
import { normalizeAbsolutePath, normalizedParentDirectory } from '#utils/path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { type BigIntStats, lstatSync, readdirSync } from 'node:fs';
import path from 'pathe';
import ts from 'typescript';
import { canReuseConfigProjection } from '../../checker/project-base';
import { captureConfigDependencyIdentity } from './identity';
import {
  type ConfigDependencyIdentity,
  ManagedCheckerEmitBoundaryError,
  type ManagedLeafClassification,
  type ParsedConfigProof,
} from './types';

function createParseHost(
  reads: Set<string>,
  diagnostics: ts.Diagnostic[],
): ts.ParseConfigFileHost {
  return {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic): void {
      diagnostics.push(diagnostic);
    },
    readFile(fileName): string | undefined {
      const content = ts.sys.readFile(fileName);
      if (content !== undefined) reads.add(normalizeAbsolutePath(fileName));
      return content;
    },
  };
}

type ConfigProbe =
  | { method: 'getCurrentDirectory'; path?: never }
  | { method: 'readFile' | 'fileExists'; path: string }
  | {
      method: 'readDirectory';
      rootDirectory: string;
      extensions: readonly string[];
      excludes?: readonly string[];
      includes: readonly string[];
      depth?: number;
    };

interface ConfigRead {
  probe: ConfigProbe;
  value: string | boolean | readonly string[] | undefined;
  fileStamp?: string;
  directoryStamps?: readonly (readonly [string, string])[];
  error?: unknown;
}

interface ParseTrace {
  inputs: ConfigRead[];
  reusable: boolean;
  refreshed?: boolean;
}

interface CachedCommandLine {
  inputs: readonly ConfigRead[];
  parsed: ts.ParsedCommandLine;
}

interface CachedFileIdentity {
  readonly identity: ConfigDependencyIdentity;
  readonly parentPath: string;
  readonly parentStamp: string;
  readonly stamp: string;
}

interface GraphConfigCache {
  readonly classifications: Map<string, ManagedLeafClassification>;
  readonly fileIdentities: Map<string, CachedFileIdentity>;
  readonly parses: Map<string, CachedCommandLine>;
}

interface CachedClosureNode {
  readonly isLeaf: boolean;
  readonly proof: ParsedConfigProof;
  readonly references: readonly {
    readonly from: string;
    readonly to: string;
  }[];
}

export interface TargetLeafConfigPassCache {
  readonly graph: PreparedTsconfigGraph;
  readonly identityCache: Map<string, ConfigDependencyIdentity>;
  readonly implementationFingerprints: Map<string, string>;
  readonly nodes: Map<string, CachedClosureNode>;
}

const graphCaches = new WeakMap<PreparedTsconfigGraph, GraphConfigCache>();
const activePasses = new AsyncLocalStorage<TargetLeafConfigPassCache>();
const defaultSkippedDirectories = new Set([
  'node_modules',
  'bower_components',
  'jspm_packages',
]);
const ignoredRelativeSegments = new Set(['', '.', '..']);
const maxStampedDirectories = 256;

export function withTargetLeafConfigPass<T>(
  graph: PreparedTsconfigGraph,
  operation: () => T,
): T {
  const existing = activePasses.getStore();
  if (existing !== undefined && existing.graph === graph) {
    return operation();
  }
  const pass: TargetLeafConfigPassCache = {
    graph,
    identityCache: new Map(),
    implementationFingerprints: new Map(),
    nodes: new Map(),
  };
  return activePasses.run(pass, operation);
}

export function getOrComputePassImplementationFingerprint(
  graph: PreparedTsconfigGraph,
  key: string,
  compute: () => string,
): string {
  const pass = activePasses.getStore();
  if (pass === undefined || pass.graph !== graph) {
    return compute();
  }
  let cached = pass.implementationFingerprints.get(key);
  if (cached === undefined) {
    cached = compute();
    pass.implementationFingerprints.set(key, cached);
  }
  return cached;
}

function getGraphCache(graph: PreparedTsconfigGraph): GraphConfigCache {
  let cache = graphCaches.get(graph);
  if (cache === undefined) {
    cache = {
      classifications: collectLeafClassificationsUncached(graph),
      fileIdentities: new Map(),
      parses: new Map(),
    };
    graphCaches.set(graph, cache);
  }
  return cache;
}

function managedParses(
  graph: PreparedTsconfigGraph,
): Map<string, CachedCommandLine> | undefined {
  return canReuseConfigProjection(ts) ? getGraphCache(graph).parses : undefined;
}

function readLstatCached(
  filePath: string,
  lstatCache?: Map<string, BigIntStats | undefined>,
): BigIntStats | undefined {
  if (lstatCache !== undefined && lstatCache.has(filePath)) {
    return lstatCache.get(filePath);
  }
  const stat = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  lstatCache?.set(filePath, stat);
  return stat;
}

function regularFileReadStamp(
  filePath: string,
  lstatCache?: Map<string, BigIntStats | undefined>,
): string | undefined {
  const stat = readLstatCached(filePath, lstatCache);
  return stat === undefined || stat.isSymbolicLink()
    ? undefined
    : formatConfigFileStamp(stat);
}

function regularFileIdentityStamp(
  filePath: string,
  lstatCache?: Map<string, BigIntStats | undefined>,
): string | undefined {
  const stat = readLstatCached(filePath, lstatCache);
  if (stat === undefined || stat.isSymbolicLink()) return undefined;
  const base = formatConfigFileStamp(stat);
  return base === undefined
    ? undefined
    : `${base}:${Number(stat.mode) & 0o7777}:${Number(stat.nlink)}`;
}

function directoryIdentityStamp(
  directoryPath: string,
  lstatCache?: Map<string, BigIntStats | undefined>,
): string | undefined {
  const stat = readLstatCached(directoryPath, lstatCache);
  return stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()
    ? undefined
    : `${stat.dev}:${stat.ino}`;
}

function readDirectoryStamp(
  directoryPath: string,
  lstatCache?: Map<string, BigIntStats | undefined>,
): string | undefined {
  const stat = readLstatCached(directoryPath, lstatCache);
  if (stat === undefined) return 'missing';
  return stat.isSymbolicLink() || !stat.isDirectory()
    ? undefined
    : `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function canStampMissingAncestors(
  targetPath: string,
  stamps: Map<string, string>,
  lstatCache?: Map<string, BigIntStats | undefined>,
): boolean {
  let cursor = normalizeAbsolutePath(targetPath);
  for (;;) {
    if (stamps.size >= maxStampedDirectories) return false;
    const stamp = readDirectoryStamp(cursor, lstatCache);
    if (stamp === undefined) return false;
    stamps.set(cursor, stamp);
    if (stamp !== 'missing') return true;
    const parent = normalizedParentDirectory(cursor);
    if (parent === cursor) return true;
    cursor = parent;
  }
}

function inspectPathSegments(value: string): {
  readonly hasDotSegment: boolean;
  readonly hasSkippedSegment: boolean;
} {
  let hasDotSegment = false;
  let hasSkippedSegment = false;
  for (const segment of value.replaceAll('\\', '/').split('/')) {
    if (ignoredRelativeSegments.has(segment)) continue;
    if (segment.startsWith('.')) hasDotSegment = true;
    if (defaultSkippedDirectories.has(segment)) hasSkippedSegment = true;
  }
  return { hasDotSegment, hasSkippedSegment };
}

function areDirectoryStampsCurrent(
  directoryStamps: readonly (readonly [string, string])[],
  lstatCache?: Map<string, BigIntStats | undefined>,
): boolean {
  for (const [directoryPath, expectedStamp] of directoryStamps) {
    if (readDirectoryStamp(directoryPath, lstatCache) !== expectedStamp) {
      return false;
    }
  }
  return true;
}

function captureReadDirectoryStamps(options: {
  depth?: number;
  excludes?: readonly string[];
  includes?: readonly string[];
  lstatCache?: Map<string, BigIntStats | undefined>;
  resultFiles: readonly string[];
  rootDirectory: string;
}): readonly (readonly [string, string])[] | undefined {
  const normalizedRoot = normalizeAbsolutePath(options.rootDirectory);
  const stamps = new Map<string, string>();
  const walkedDepth = new Map<string, number>();

  let shouldWalkDotDirectories = false;
  let shouldWalkSkippedDirectories = false;
  const checkSegments = (value: string) => {
    const flags = inspectPathSegments(value);
    if (flags.hasDotSegment) shouldWalkDotDirectories = true;
    if (flags.hasSkippedSegment) shouldWalkSkippedDirectories = true;
  };

  const includes = options.includes ?? [];
  for (const pattern of includes) checkSegments(pattern);
  const normalizedResults = options.resultFiles.map(normalizeAbsolutePath);
  for (const file of normalizedResults) {
    const relative = path.relative(normalizedRoot, file);
    if (!relative.startsWith('..')) checkSegments(relative);
  }

  const exactExcludes = new Set<string>();
  const excludes = options.excludes ?? [];
  for (const exclude of excludes) {
    const normalizedExclude = exclude.replaceAll('\\', '/');
    if (normalizedExclude.includes('*') || normalizedExclude.includes('?')) {
      continue;
    }
    const resolved = normalizeAbsolutePath(
      path.resolve(normalizedRoot, normalizedExclude),
    );
    const prefix = `${resolved}/`;
    if (normalizedResults.every((file) => !file.startsWith(prefix))) {
      exactExcludes.add(resolved);
    }
  }

  const queue: { directory: string; maxRemainingDepth: number }[] = [];
  const defaultMaxDepth =
    options.depth === undefined || options.depth === null
      ? Infinity
      : Math.max(0, options.depth);

  if (includes.length === 0) {
    queue.push({
      directory: normalizedRoot,
      maxRemainingDepth: defaultMaxDepth,
    });
  } else {
    for (const rawPattern of includes) {
      const pattern = rawPattern.replaceAll('\\', '/');
      const wildcardIndex = pattern.search(/[*?]/u);
      if (wildcardIndex === -1) {
        const resolved = normalizeAbsolutePath(
          path.resolve(normalizedRoot, pattern),
        );
        const stat = readLstatCached(resolved, options.lstatCache);
        if (stat === undefined) {
          if (!canStampMissingAncestors(resolved, stamps, options.lstatCache)) {
            return undefined;
          }
        } else if (stat.isSymbolicLink()) {
          return undefined;
        } else if (stat.isDirectory()) {
          queue.push({
            directory: resolved,
            maxRemainingDepth: defaultMaxDepth,
          });
        } else if (stat.isFile()) {
          const parent = normalizedParentDirectory(resolved);
          const parentStamp = readDirectoryStamp(parent, options.lstatCache);
          if (parentStamp === undefined) return undefined;
          stamps.set(parent, parentStamp);
        } else {
          return undefined;
        }
        continue;
      }
      const slashIndex = pattern.lastIndexOf('/', wildcardIndex);
      const prefix = slashIndex === -1 ? '' : pattern.slice(0, slashIndex);
      const suffix =
        slashIndex === -1 ? pattern : pattern.slice(slashIndex + 1);
      const searchRoot = normalizeAbsolutePath(
        path.resolve(normalizedRoot, prefix),
      );
      const isRecursive = suffix.includes('/') || suffix.includes('**');
      queue.push({
        directory: searchRoot,
        maxRemainingDepth: isRecursive ? defaultMaxDepth : 0,
      });
    }
  }

  let cursorIndex = 0;
  while (cursorIndex < queue.length) {
    const item = queue[cursorIndex]!;
    cursorIndex += 1;
    const previousDepth = walkedDepth.get(item.directory);
    if (
      previousDepth !== undefined &&
      previousDepth >= item.maxRemainingDepth
    ) {
      continue;
    }
    walkedDepth.set(item.directory, item.maxRemainingDepth);

    if (stamps.size >= maxStampedDirectories) return undefined;
    const stamp = readDirectoryStamp(item.directory, options.lstatCache);
    if (stamp === undefined) return undefined;
    if (stamp === 'missing') {
      if (
        !canStampMissingAncestors(item.directory, stamps, options.lstatCache)
      ) {
        return undefined;
      }
      continue;
    }
    stamps.set(item.directory, stamp);

    let entries;
    try {
      entries = readdirSync(item.directory, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) return undefined;
      if (!entry.isDirectory() || item.maxRemainingDepth <= 0) continue;
      if (!shouldWalkDotDirectories && entry.name.startsWith('.')) continue;
      if (
        !shouldWalkSkippedDirectories &&
        defaultSkippedDirectories.has(entry.name)
      ) {
        continue;
      }
      const child = normalizeAbsolutePath(
        path.join(item.directory, entry.name),
      );
      if (exactExcludes.has(child)) continue;
      queue.push({
        directory: child,
        maxRemainingDepth: item.maxRemainingDepth - 1,
      });
    }
  }

  for (const file of normalizedResults) {
    const parent = normalizedParentDirectory(file);
    if (stamps.has(parent)) continue;
    if (stamps.size >= maxStampedDirectories) return undefined;
    const stamp = readDirectoryStamp(parent, options.lstatCache);
    if (stamp === undefined) return undefined;
    stamps.set(parent, stamp);
  }

  return Array.from(stamps);
}

function areStringArraysEqual(
  left: readonly string[],
  right: readonly string[],
): boolean {
  if (left.length !== right.length) return false;
  for (const [index, entry] of left.entries()) {
    if (entry !== right[index]) return false;
  }
  return true;
}

function areOptionalStringArraysEqual(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  return (
    left === right ||
    (left !== undefined &&
      right !== undefined &&
      areStringArraysEqual(left, right))
  );
}

function areReadDirectoryProbesEqual(
  left: Extract<ConfigProbe, { method: 'readDirectory' }>,
  right: Extract<ConfigProbe, { method: 'readDirectory' }>,
): boolean {
  return (
    left.rootDirectory === right.rootDirectory &&
    left.depth === right.depth &&
    areStringArraysEqual(left.extensions, right.extensions) &&
    areOptionalStringArraysEqual(left.excludes, right.excludes) &&
    areStringArraysEqual(left.includes, right.includes)
  );
}

function areProbesEqual(left: ConfigProbe, right: ConfigProbe): boolean {
  if (left.method !== right.method) return false;
  if (left.method === 'getCurrentDirectory') return true;
  return left.method === 'readDirectory'
    ? areReadDirectoryProbesEqual(
        left,
        right as Extract<ConfigProbe, { method: 'readDirectory' }>,
      )
    : left.path ===
        (right as Extract<ConfigProbe, { method: 'readFile' | 'fileExists' }>)
          .path;
}

function readInput(
  host: ts.ParseConfigFileHost,
  probe: ConfigProbe,
): ConfigRead['value'] {
  if (probe.method === 'getCurrentDirectory') {
    return host.getCurrentDirectory();
  }
  return probe.method === 'readDirectory'
    ? host.readDirectory(
        probe.rootDirectory,
        probe.extensions,
        probe.excludes,
        probe.includes,
        probe.depth,
      )
    : host[probe.method](probe.path);
}

// Reissue every probe in compiler order, including failed extends lookups.
// On drift the compiler must see this prefix even if a retry would succeed.
function hasMatchingInputs(
  host: ts.ParseConfigFileHost,
  reads: Set<string>,
  previous: readonly ConfigRead[],
  trace: ParseTrace,
  lstatCache?: Map<string, BigIntStats | undefined>,
): boolean {
  for (const input of previous) {
    if (input.probe.method === 'readFile' && input.fileStamp !== undefined) {
      const currentStamp = regularFileReadStamp(input.probe.path, lstatCache);
      if (currentStamp === input.fileStamp) {
        if (input.value !== undefined) {
          reads.add(normalizeAbsolutePath(input.probe.path));
        }
        trace.inputs.push(input);
        continue;
      }
    }

    if (
      input.probe.method === 'readDirectory' &&
      input.directoryStamps !== undefined
    ) {
      if (areDirectoryStampsCurrent(input.directoryStamps, lstatCache)) {
        trace.inputs.push(input);
        continue;
      }

      let freshValue: readonly string[];
      try {
        freshValue = host.readDirectory(
          input.probe.rootDirectory,
          input.probe.extensions,
          input.probe.excludes,
          input.probe.includes,
          input.probe.depth,
        );
      } catch (error) {
        trace.reusable = false;
        trace.inputs.push({ ...input, error });
        return false;
      }
      const freshStamps = captureReadDirectoryStamps({
        depth: input.probe.depth,
        excludes: input.probe.excludes,
        includes: input.probe.includes,
        lstatCache,
        resultFiles: freshValue,
        rootDirectory: input.probe.rootDirectory,
      });
      if (freshStamps === undefined) {
        trace.reusable = false;
      }
      trace.refreshed = true;
      trace.inputs.push({
        ...(freshStamps !== undefined && { directoryStamps: freshStamps }),
        probe: input.probe,
        value: freshValue,
      });
      if (
        Array.isArray(input.value) &&
        areStringArraysEqual(freshValue, input.value)
      ) {
        continue;
      }
      return false;
    }

    let value: ConfigRead['value'];
    try {
      value = readInput(host, input.probe);
    } catch (error) {
      trace.reusable = false;
      trace.inputs.push({ ...input, error });
      return false;
    }
    if (value !== input.value) {
      const fileStamp =
        value !== undefined && input.probe.method === 'readFile'
          ? regularFileReadStamp(input.probe.path, lstatCache)
          : undefined;
      trace.inputs.push({
        ...(fileStamp !== undefined && { fileStamp }),
        probe: input.probe,
        value,
      });
      return false;
    }
    trace.inputs.push(input);
  }
  return true;
}

function observeHost(
  host: ts.ParseConfigFileHost,
  trace: ParseTrace,
  lstatCache?: Map<string, BigIntStats | undefined>,
): ts.ParseConfigFileHost {
  let cursor = 0;
  function read(probe: ConfigProbe): ConfigRead['value'] {
    const replayed = trace.inputs[cursor++];
    if (replayed) {
      if (areProbesEqual(replayed.probe, probe)) {
        if ('error' in replayed) throw replayed.error;
        return replayed.value;
      }
      trace.reusable = false;
      trace.inputs.length = cursor - 1;
    }
    const beforeStamp =
      probe.method === 'readFile'
        ? regularFileReadStamp(probe.path, lstatCache)
        : undefined;
    const value = readInput(host, probe);
    if (probe.method === 'readDirectory') {
      const resultFiles = value as readonly string[];
      const directoryStamps = captureReadDirectoryStamps({
        depth: probe.depth,
        excludes: probe.excludes,
        includes: probe.includes,
        lstatCache,
        resultFiles,
        rootDirectory: probe.rootDirectory,
      });
      if (directoryStamps === undefined) {
        trace.reusable = false;
      }
      trace.inputs.push({
        ...(directoryStamps !== undefined && { directoryStamps }),
        probe,
        value: resultFiles,
      });
      return resultFiles;
    }
    const fileStamp =
      beforeStamp !== undefined &&
      value !== undefined &&
      probe.method === 'readFile' &&
      beforeStamp === regularFileReadStamp(probe.path)
        ? beforeStamp
        : undefined;
    trace.inputs.push({
      ...(fileStamp !== undefined && { fileStamp }),
      probe,
      value,
    });
    return value;
  }
  return new Proxy(host, {
    get(target, method) {
      if (method === 'useCaseSensitiveFileNames') return target[method];
      if (method === 'getCurrentDirectory') return () => read({ method });
      if (method === 'readFile' || method === 'fileExists')
        return (filePath: string) => read({ method, path: filePath });
      if (method === 'readDirectory')
        return (
          rootDirectory: string,
          extensions: readonly string[],
          excludes: readonly string[] | undefined,
          includes: readonly string[],
          depth?: number,
        ) =>
          read({
            depth,
            excludes: excludes?.slice(),
            extensions: extensions.slice(),
            includes: includes.slice(),
            method: 'readDirectory',
            rootDirectory,
          }) as readonly string[];
      trace.reusable = false;
      return Reflect.get(target, method);
    },
  });
}

function cloneOptionValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(cloneOptionValue);
  const copy: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    copy[key] = cloneOptionValue(entry);
  }
  return copy;
}

function copyCommandLine(parsed: ts.ParsedCommandLine): ts.ParsedCommandLine {
  return {
    errors: [],
    fileNames: parsed.fileNames.slice(),
    options: cloneOptionValue(parsed.options) as ts.CompilerOptions,
    ...(parsed.projectReferences !== undefined && {
      projectReferences: parsed.projectReferences.map((reference) => ({
        ...reference,
      })),
    }),
  };
}

function isIgnorableEmptyGeneratedConfig(
  diagnostic: ts.Diagnostic,
  parsed: ts.ParsedCommandLine,
  configPath: string,
): boolean {
  return (
    diagnostic.code === 18_002 &&
    parsed.fileNames.length === 0 &&
    normalizeAbsolutePath(configPath).split(path.sep).includes('.limina')
  );
}

function getParseErrors(options: {
  configPath: string;
  diagnostics: readonly ts.Diagnostic[];
  parsed: ts.ParsedCommandLine;
}): ts.Diagnostic[] {
  return [...options.diagnostics, ...options.parsed.errors].filter(
    (diagnostic) =>
      !isIgnorableEmptyGeneratedConfig(
        diagnostic,
        options.parsed,
        options.configPath,
      ),
  );
}

function throwConfigDiagnostics(
  configPath: string,
  diagnostics: readonly ts.Diagnostic[],
): never {
  throw new ManagedCheckerEmitBoundaryError(
    ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCanonicalFileName: (fileName) => fileName,
      getCurrentDirectory: () => path.dirname(configPath),
      getNewLine: () => '\n',
    }),
  );
}

function requireParsedConfig(
  configPath: string,
  parsed: ts.ParsedCommandLine | undefined,
): ts.ParsedCommandLine {
  if (parsed !== undefined) return parsed;
  throw new ManagedCheckerEmitBoundaryError(
    `Unable to parse generated checker config: ${configPath}.`,
  );
}

function assertNoOutFile(
  configPath: string,
  parsed: ts.ParsedCommandLine,
): void {
  if (parsed.options.outFile === undefined) return;
  throw new ManagedCheckerEmitBoundaryError(
    [
      'Managed checker effective compiler options contain outFile:',
      `  config: ${configPath}`,
      `  outFile: ${parsed.options.outFile}`,
      '  reason: outFile is not an authorized Limina managed-output namespace.',
    ].join('\n'),
  );
}

function assertNoParseErrors(options: {
  configPath: string;
  diagnostics: readonly ts.Diagnostic[];
  parsed: ts.ParsedCommandLine;
}): void {
  const errors = getParseErrors(options);
  if (errors.length === 0) return;
  throwConfigDiagnostics(options.configPath, errors);
}

function readCommandLine(
  configPath: string,
  reads: Set<string>,
  cache?: Map<string, CachedCommandLine>,
  lstatCache?: Map<string, BigIntStats | undefined>,
): ts.ParsedCommandLine {
  const diagnostics: ts.Diagnostic[] = [];
  const host = createParseHost(reads, diagnostics);
  const trace: ParseTrace = { inputs: [], reusable: true };
  const previous = cache?.get(configPath);
  const isReusable =
    previous !== undefined &&
    hasMatchingInputs(host, reads, previous.inputs, trace, lstatCache);
  if (previous && (!isReusable || !trace.reusable)) {
    cache?.delete(configPath);
  } else if (previous && isReusable && trace.refreshed) {
    cache?.set(configPath, { inputs: trace.inputs, parsed: previous.parsed });
  }
  const parsed = isReusable
    ? copyCommandLine(previous.parsed)
    : requireParsedConfig(
        configPath,
        ts.getParsedCommandLineOfConfigFile(
          configPath,
          {},
          cache ? observeHost(host, trace, lstatCache) : host,
        ),
      );
  assertNoOutFile(configPath, parsed);
  assertNoParseErrors({ configPath, diagnostics, parsed });
  if (cache && !isReusable && trace.reusable && parsed.errors.length === 0) {
    let detached: ts.ParsedCommandLine;
    try {
      detached = copyCommandLine(parsed);
    } catch {
      return parsed;
    }
    cache.set(configPath, { inputs: trace.inputs, parsed: detached });
  }
  return parsed;
}

function resolveConfigDependencyIdentity(options: {
  filePath: string;
  graphCache?: GraphConfigCache;
  identityCache?: Map<string, ConfigDependencyIdentity>;
  lstatCache?: Map<string, BigIntStats | undefined>;
}): ConfigDependencyIdentity {
  const cachedInPass = options.identityCache?.get(options.filePath);
  if (cachedInPass !== undefined) return cachedInPass;

  if (options.graphCache !== undefined) {
    const cached = options.graphCache.fileIdentities.get(options.filePath);
    if (cached !== undefined) {
      const currentStamp = regularFileIdentityStamp(
        options.filePath,
        options.lstatCache,
      );
      if (
        currentStamp !== undefined &&
        currentStamp === cached.stamp &&
        directoryIdentityStamp(cached.parentPath, options.lstatCache) ===
          cached.parentStamp
      ) {
        options.identityCache?.set(options.filePath, cached.identity);
        return cached.identity;
      }
    }
  }

  const identity = captureConfigDependencyIdentity(options.filePath);
  options.identityCache?.set(options.filePath, identity);

  if (options.graphCache !== undefined && identity.kind === 'file') {
    const stamp = regularFileIdentityStamp(options.filePath);
    const parentPath = normalizedParentDirectory(options.filePath);
    const parentStamp = directoryIdentityStamp(parentPath, options.lstatCache);
    if (stamp !== undefined && parentStamp !== undefined) {
      options.graphCache.fileIdentities.set(options.filePath, {
        identity,
        parentPath,
        parentStamp,
        stamp,
      });
    }
  }

  return identity;
}

export function parseConfigWithDependencyProof(
  configPath: string,
  identityCache?: Map<string, ConfigDependencyIdentity>,
  graph?: PreparedTsconfigGraph,
  lstatCache?: Map<string, BigIntStats | undefined>,
): ParsedConfigProof {
  const reads = new Set<string>();
  const graphCache =
    graph !== undefined && canReuseConfigProjection(ts)
      ? getGraphCache(graph)
      : undefined;
  const parsed = readCommandLine(
    configPath,
    reads,
    graph?.generatedFiles.has(configPath) ? managedParses(graph) : undefined,
    lstatCache,
  );
  reads.add(normalizeAbsolutePath(configPath));
  return {
    configDependencies: [...reads].sort(compareCodeUnits).map((filePath) =>
      resolveConfigDependencyIdentity({
        filePath,
        graphCache,
        identityCache,
        lstatCache,
      }),
    ),
    parsed,
  };
}

function addUserOutputBuilds(options: {
  buildsBySource: PreparedTsconfigGraph['configToOutputBuild'] extends Map<
    string,
    infer T
  >
    ? T
    : never;
  checkerName: string;
  classifications: Map<string, ManagedLeafClassification>;
}): void {
  for (const [sourceConfigPath, buildModule] of options.buildsBySource) {
    if (buildModule.kind !== 'project') continue;
    options.classifications.set(normalizeAbsolutePath(buildModule.path), {
      checkerName: options.checkerName,
      kind: 'user-output',
      sourceConfigPath: normalizeAbsolutePath(sourceConfigPath),
    });
  }
}

function addUserOutputClassifications(
  graph: PreparedTsconfigGraph,
  classifications: Map<string, ManagedLeafClassification>,
): void {
  for (const [checkerName, buildsBySource] of graph.configToOutputBuild) {
    addUserOutputBuilds({ buildsBySource, checkerName, classifications });
  }
}

function addInternalDtsClassifications(
  graph: PreparedTsconfigGraph,
  classifications: Map<string, ManagedLeafClassification>,
): void {
  for (const [checkerName, dtsToSource] of graph.dtsToSource) {
    for (const [dtsConfigPath, sourceConfigPath] of dtsToSource) {
      classifications.set(normalizeAbsolutePath(dtsConfigPath), {
        checkerName,
        kind: 'internal-dts',
        sourceConfigPath: normalizeAbsolutePath(sourceConfigPath),
      });
    }
  }
}

function collectLeafClassificationsUncached(
  graph: PreparedTsconfigGraph,
): Map<string, ManagedLeafClassification> {
  const classifications = new Map<string, ManagedLeafClassification>();
  addUserOutputClassifications(graph, classifications);
  addInternalDtsClassifications(graph, classifications);
  return classifications;
}

function collectLeafClassifications(
  graph: PreparedTsconfigGraph,
): ReadonlyMap<string, ManagedLeafClassification> {
  return getGraphCache(graph).classifications;
}

interface LeafClosureState {
  graph: PreparedTsconfigGraph;
  dependencies: Map<string, ConfigDependencyIdentity>;
  identityCache: Map<string, ConfigDependencyIdentity>;
  lstatCache: Map<string, BigIntStats | undefined>;
  leafPaths: Set<string>;
  pass?: TargetLeafConfigPassCache;
  parsedProofs: Map<string, ParsedConfigProof>;
  queue: string[];
  seen: Set<string>;
  references: { from: string; to: string }[];
}

function addConfigDependencies(
  state: LeafClosureState,
  dependencies: readonly ConfigDependencyIdentity[],
): void {
  for (const dependency of dependencies) {
    state.dependencies.set(dependency.path, dependency);
  }
}

function resolveNodeReferences(
  configPath: string,
  references: readonly ts.ProjectReference[] | undefined,
): { from: string; to: string }[] {
  if (references === undefined || references.length === 0) return [];
  const edges: { from: string; to: string }[] = [];
  for (const reference of references) {
    const resolvedPath = ts.resolveProjectReferencePath(reference);
    edges.push({
      from: configPath,
      to: normalizeAbsolutePath(resolvedPath),
    });
  }
  return edges;
}

function visitConfig(
  configPath: string,
  classifications: ReadonlyMap<string, ManagedLeafClassification>,
  state: LeafClosureState,
): void {
  if (state.seen.has(configPath)) return;
  state.seen.add(configPath);

  let node = state.pass?.nodes.get(configPath);
  if (node === undefined) {
    const proof = parseConfigWithDependencyProof(
      configPath,
      state.identityCache,
      state.graph,
      state.lstatCache,
    );
    node = {
      isLeaf: classifications.has(configPath),
      proof,
      references: resolveNodeReferences(
        configPath,
        proof.parsed.projectReferences,
      ),
    };
    state.pass?.nodes.set(configPath, node);
  }

  addConfigDependencies(state, node.proof.configDependencies);
  if (node.isLeaf) {
    state.leafPaths.add(configPath);
    state.parsedProofs.set(configPath, node.proof);
  }
  for (const edge of node.references) {
    state.references.push(edge);
    state.queue.push(edge.to);
  }
}

export function collectTargetLeafConfigs(options: {
  graph: PreparedTsconfigGraph;
  identityCache?: Map<string, ConfigDependencyIdentity>;
  rootConfigPath: string;
}): {
  classifications: ReadonlyMap<string, ManagedLeafClassification>;
  dependencies: ConfigDependencyIdentity[];
  configPaths: string[];
  parsedProofs: Map<string, ParsedConfigProof>;
  references: { from: string; to: string }[];
  leafPaths: string[];
} {
  const classifications = collectLeafClassifications(options.graph);
  const activePass = activePasses.getStore();
  const pass =
    activePass !== undefined && activePass.graph === options.graph
      ? activePass
      : undefined;
  const state: LeafClosureState = {
    graph: options.graph,
    dependencies: new Map(),
    identityCache: options.identityCache ?? pass?.identityCache ?? new Map(),
    lstatCache: new Map(),
    leafPaths: new Set(),
    pass,
    parsedProofs: new Map(),
    queue: [normalizeAbsolutePath(options.rootConfigPath)],
    seen: new Set(),
    references: [],
  };
  let queueIndex = 0;
  while (queueIndex < state.queue.length) {
    const configPath = state.queue[queueIndex]!;
    queueIndex += 1;
    visitConfig(configPath, classifications, state);
  }
  return {
    classifications,
    configPaths: [...state.seen],
    parsedProofs: state.parsedProofs,
    references: state.references,
    dependencies: state.dependencies
      .values()
      .toArray()
      .sort((left, right) => compareCodeUnits(left.path, right.path)),
    leafPaths: [...state.leafPaths].sort(compareCodeUnits),
  };
}
