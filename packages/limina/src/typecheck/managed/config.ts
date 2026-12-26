import type { PreparedTsconfigGraph } from '#core/build-graph/runner';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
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
  | { method: 'readFile' | 'fileExists'; path: string };

interface ConfigRead {
  probe: ConfigProbe;
  value: string | boolean | undefined;
  error?: unknown;
}

interface ParseTrace {
  inputs: ConfigRead[];
  reusable: boolean;
}

interface CachedCommandLine {
  inputs: readonly ConfigRead[];
  parsed: ts.ParsedCommandLine;
}

const graphParses = new WeakMap<
  PreparedTsconfigGraph,
  Map<string, CachedCommandLine>
>();

function managedParses(
  graph: PreparedTsconfigGraph,
): Map<string, CachedCommandLine> | undefined {
  if (!canReuseConfigProjection(ts)) return undefined;
  let entries = graphParses.get(graph);
  if (!entries) {
    entries = new Map();
    graphParses.set(graph, entries);
  }
  return entries;
}

function readInput(
  host: ts.ParseConfigFileHost,
  probe: ConfigProbe,
): ConfigRead['value'] {
  return probe.method === 'getCurrentDirectory'
    ? host.getCurrentDirectory()
    : host[probe.method](probe.path);
}

// Reissue every probe in compiler order, including failed extends lookups.
// On drift the compiler must see this prefix even if a retry would succeed.
function hasMatchingInputs(
  host: ts.ParseConfigFileHost,
  previous: readonly ConfigRead[],
  trace: ParseTrace,
): boolean {
  for (const input of previous) {
    let value: ConfigRead['value'];
    try {
      value = readInput(host, input.probe);
    } catch (error) {
      trace.reusable = false;
      trace.inputs.push({ ...input, error });
      return false;
    }
    if (value !== input.value) {
      trace.inputs.push({ probe: input.probe, value });
      return false;
    }
    trace.inputs.push(input);
  }
  return true;
}

function observeHost(
  host: ts.ParseConfigFileHost,
  trace: ParseTrace,
): ts.ParseConfigFileHost {
  let cursor = 0;
  function read(probe: ConfigProbe): ConfigRead['value'] {
    const replayed = trace.inputs[cursor++];
    if (replayed) {
      if (
        replayed.probe.method === probe.method &&
        replayed.probe.path === probe.path
      ) {
        if ('error' in replayed) throw replayed.error;
        return replayed.value;
      }
      trace.reusable = false;
      trace.inputs.length = cursor - 1;
    }
    const value = readInput(host, probe);
    trace.inputs.push({ probe, value });
    return value;
  }
  return new Proxy(host, {
    get(target, method) {
      if (method === 'useCaseSensitiveFileNames') return target[method];
      if (method === 'getCurrentDirectory') return () => read({ method });
      if (method === 'readFile' || method === 'fileExists')
        return (path: string) => read({ method, path });
      trace.reusable = false;
      return Reflect.get(target, method);
    },
  });
}

function copyCommandLine(parsed: ts.ParsedCommandLine): ts.ParsedCommandLine {
  return {
    errors: [],
    fileNames: parsed.fileNames.slice(),
    ...structuredClone({
      options: parsed.options,
      projectReferences: parsed.projectReferences,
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
): ts.ParsedCommandLine {
  const diagnostics: ts.Diagnostic[] = [];
  const host = createParseHost(reads, diagnostics);
  const trace: ParseTrace = { inputs: [], reusable: true };
  const previous = cache?.get(configPath);
  const reusable = previous && hasMatchingInputs(host, previous.inputs, trace);
  if (previous && !reusable) cache?.delete(configPath);
  const parsed = reusable
    ? copyCommandLine(previous.parsed)
    : requireParsedConfig(
        configPath,
        ts.getParsedCommandLineOfConfigFile(
          configPath,
          {},
          cache ? observeHost(host, trace) : host,
        ),
      );
  assertNoOutFile(configPath, parsed);
  assertNoParseErrors({ configPath, diagnostics, parsed });
  if (cache && !reusable && trace.reusable && parsed.errors.length === 0) {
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

export function parseConfigWithDependencyProof(
  configPath: string,
  identityCache?: Map<string, ConfigDependencyIdentity>,
  graph?: PreparedTsconfigGraph,
): ParsedConfigProof {
  const reads = new Set<string>();
  const parsed = readCommandLine(
    configPath,
    reads,
    graph?.generatedFiles.has(configPath) ? managedParses(graph) : undefined,
  );
  reads.add(normalizeAbsolutePath(configPath));
  return {
    configDependencies: [...reads].sort(compareCodeUnits).map((filePath) => {
      const cached = identityCache?.get(filePath);
      if (cached !== undefined) return cached;
      const identity = captureConfigDependencyIdentity(filePath);
      identityCache?.set(filePath, identity);
      return identity;
    }),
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

function collectLeafClassifications(
  graph: PreparedTsconfigGraph,
): Map<string, ManagedLeafClassification> {
  const classifications = new Map<string, ManagedLeafClassification>();
  addUserOutputClassifications(graph, classifications);
  addInternalDtsClassifications(graph, classifications);
  return classifications;
}

interface LeafClosureState {
  graph: PreparedTsconfigGraph;
  dependencies: Map<string, ConfigDependencyIdentity>;
  identityCache: Map<string, ConfigDependencyIdentity>;
  leafPaths: Set<string>;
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

function enqueueReferences(
  state: LeafClosureState,
  references: readonly ts.ProjectReference[] | undefined,
): void {
  if (references === undefined) return;
  for (const reference of references) {
    state.queue.push(normalizeAbsolutePath(reference.path));
  }
}

function visitConfig(
  configPath: string,
  classifications: ReadonlyMap<string, ManagedLeafClassification>,
  state: LeafClosureState,
): void {
  if (state.seen.has(configPath)) return;
  state.seen.add(configPath);
  const proof = parseConfigWithDependencyProof(
    configPath,
    state.identityCache,
    state.graph,
  );
  addConfigDependencies(state, proof.configDependencies);
  if (classifications.has(configPath)) {
    state.leafPaths.add(configPath);
    state.parsedProofs.set(configPath, proof);
  }
  recordReferences(state, configPath, proof.parsed.projectReferences);
}

export function collectTargetLeafConfigs(options: {
  graph: PreparedTsconfigGraph;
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
  const state: LeafClosureState = {
    graph: options.graph,
    dependencies: new Map(),
    identityCache: new Map(),
    leafPaths: new Set(),
    parsedProofs: new Map(),
    queue: [normalizeAbsolutePath(options.rootConfigPath)],
    seen: new Set(),
    references: [],
  };
  while (state.queue.length > 0) {
    const configPath = state.queue.shift();
    if (configPath !== undefined) {
      visitConfig(configPath, classifications, state);
    }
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

function recordReferences(
  state: LeafClosureState,
  configPath: string,
  references: readonly ts.ProjectReference[] | undefined,
): void {
  const resolved = (references ?? []).map((reference) => ({
    ...reference,
    path: ts.resolveProjectReferencePath(reference),
  }));
  state.references.push(
    ...resolved.map((reference) => ({
      from: configPath,
      to: normalizeAbsolutePath(reference.path),
    })),
  );
  enqueueReferences(state, resolved);
}
