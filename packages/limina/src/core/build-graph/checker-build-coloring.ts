import { isBuildCapablePreset } from '#checkers';
import type { CheckerName, ResolvedLiminaInputs } from '#config/runner';
import { analysisHash } from '#utils/analysis-hash';
import { compareCodeUnits } from '#utils/collections';
import { toRelativePath } from '#utils/path';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import {
  canProject,
  residentProjection,
} from '../analysis-cache/resident-projection';
import type { CheckerOwnershipDiscovery } from './checker-ownership-discovery';
import { addLocalCheckerRequirement } from './checker-ownership-evidence';
import {
  assertLockedDependencyFacts,
  declarationDependencyTarget,
} from './checker-ownership-fact-qualification';
import { createActualMembershipIndex } from './checker-ownership-membership';
import { lockedOwnershipFacts } from './checker-ownership-pages';
import type {
  CheckerDependencyFact,
  TypeConfigOwnershipState,
} from './checker-ownership-types';
import type { FileOwnerLookup } from './file-owner-lookup';
import { readImplicitReferences } from './generated/config-readers';

interface ColoringEdge {
  from: string;
  reason: string;
  to: string;
}
interface ColoringGraph {
  adjacency: Map<string, Set<string>>;
  edges: ColoringEdge[];
}

function isBuildCandidate(state: TypeConfigOwnershipState): boolean {
  return isBuildColoringCandidate(state, isBuildCapablePreset);
}

function addEdge(options: { edge: ColoringEdge; graph: ColoringGraph }): void {
  if (options.edge.from === options.edge.to) return;
  options.graph.adjacency.get(options.edge.from)!.add(options.edge.to);
  options.graph.adjacency.get(options.edge.to)!.add(options.edge.from);
  options.graph.edges.push(options.edge);
}

function createBuildDependencyEdge(options: {
  config: ResolvedLiminaInputs;
  consumer: TypeConfigOwnershipState;
  fact: CheckerDependencyFact;
  provider: TypeConfigOwnershipState;
}): ColoringEdge | null {
  if (![options.consumer, options.provider].every(isBuildCandidate))
    return null;
  return {
    from: options.consumer.configPath,
    reason: `${toRelativePath(options.config.rootDir, options.fact.importRecord.filePath)}:${options.fact.importRecord.line} imports ${options.fact.importRecord.specifier}`,
    to: options.provider.configPath,
  };
}

function createManagedDependencyEdge(options: {
  config: ResolvedLiminaInputs;
  discovery: CheckerOwnershipDiscovery;
  fact: CheckerDependencyFact;
  target: string;
}): ColoringEdge | null {
  const consumer = options.discovery.plan.typeConfigs.get(
    options.fact.consumerConfigPath,
  );
  const provider = options.discovery.plan.typeConfigs.get(options.target);
  return consumer === undefined || provider === undefined
    ? null
    : createBuildDependencyEdge({ ...options, consumer, provider });
}

function createDependencyEdge(options: {
  config: ResolvedLiminaInputs;
  discovery: CheckerOwnershipDiscovery;
  fact: CheckerDependencyFact;
  membership: FileOwnerLookup;
}): ColoringEdge | null {
  const target = declarationDependencyTarget(options.fact, options.membership);
  return target === null
    ? null
    : createManagedDependencyEdge({ ...options, target });
}

function addDependencyEdges(options: {
  config: ResolvedLiminaInputs;
  discovery: CheckerOwnershipDiscovery;
  graph: ColoringGraph;
}): void {
  const membership = createActualMembershipIndex(
    options.discovery.projectByConfigPath,
  );
  for (const fact of lockedOwnershipFacts(options.discovery.plan)) {
    const edge = createDependencyEdge({
      ...options,
      fact,
      membership,
    });
    if (edge !== null) addEdge({ edge, graph: options.graph });
  }
}

function createImplicitReferenceEdge(options: {
  consumer: TypeConfigOwnershipState;
  discovery: CheckerOwnershipDiscovery;
  path: string;
  targetConfigPath: string;
}): ColoringEdge | null {
  const provider = options.discovery.plan.typeConfigs.get(
    options.targetConfigPath,
  );
  if (provider === undefined) return null;
  return isBuildCandidate(provider)
    ? {
        from: options.consumer.configPath,
        reason: `liminaOptions.implicitRefs ${options.path}`,
        to: provider.configPath,
      }
    : null;
}

function addConsumerImplicitEdges(options: {
  config: ResolvedLiminaInputs;
  consumer: TypeConfigOwnershipState;
  discovery: CheckerOwnershipDiscovery;
  graph: ColoringGraph;
  problems: string[];
}): void {
  const references = readImplicitReferences(
    options.config,
    options.consumer.configPath,
  );
  options.problems.push(...references.problems);
  for (const reference of references.implicitRefs) {
    const edge = createImplicitReferenceEdge({
      ...options,
      path: reference.path,
      targetConfigPath: reference.targetConfigPath,
    });
    if (edge !== null) addEdge({ edge, graph: options.graph });
  }
}

function addImplicitReferenceEdges(options: {
  config: ResolvedLiminaInputs;
  discovery: CheckerOwnershipDiscovery;
  graph: ColoringGraph;
  problems: string[];
}): void {
  const consumers = options.discovery.plan.typeConfigs
    .values()
    .filter(isBuildCandidate)
    .toArray();
  for (const consumer of consumers)
    addConsumerImplicitEdges({ ...options, consumer });
}

export function colorBuildCheckerComponents(options: {
  analysis?: NativeAnalysisCache;
  config: ResolvedLiminaInputs;
  discovery: CheckerOwnershipDiscovery;
}): string[] {
  assertLockedDependencyFacts(options.discovery.plan);
  const candidates = options.discovery.plan.typeConfigs
    .values()
    .filter(isBuildCandidate)
    .toArray();
  const graph: ColoringGraph = {
    adjacency: new Map(
      candidates.map((state) => [state.configPath, new Set<string>()]),
    ),
    edges: [],
  };
  const problems: string[] = [];
  addDependencyEdges({ ...options, graph });
  const declarationContexts = options.discovery.plan.declarationContexts ?? [];
  for (const decision of declarationContexts) {
    if (decision.selection.state !== 'selected') continue;
    const from = decision.consumerConfig;
    const to = decision.selection.config;
    if (graph.adjacency.has(from) && graph.adjacency.has(to))
      addEdge({
        graph,
        edge: {
          from,
          to,
          reason: `declaration context: ${decision.file.lexicalPath}`,
        },
      });
  }
  addImplicitReferenceEdges({ ...options, graph, problems });
  colorAllBuildComponents({ ...options, ...graph, problems });
  return problems;
}

function collectComponent(
  adjacency: ReadonlyMap<string, Set<string>>,
  start: string,
  visited: Set<string>,
): string[] {
  const component: string[] = [];
  const queue = [start];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    component.push(current);
    queue.push(...adjacency.get(current)!);
  }
  return component.sort(compareCodeUnits);
}

function addKnownColor(
  colors: Map<CheckerName, string[]>,
  checker: CheckerName | undefined,
  configPath: string,
): void {
  if (checker === undefined) return;
  const paths = colors.get(checker);
  if (paths === undefined) colors.set(checker, [configPath]);
  else paths.push(configPath);
}

function collectKnownColors(options: {
  component: readonly string[];
  discovery: CheckerOwnershipDiscovery;
}): Map<CheckerName, string[]> {
  const colors = new Map<CheckerName, string[]>();
  for (const configPath of options.component) {
    addKnownColor(
      colors,
      getKnownBuildColor(options.discovery.plan.typeConfigs.get(configPath)!),
      configPath,
    );
  }
  return colors;
}

function formatConflictMember(options: {
  checker: CheckerName;
  config: ResolvedLiminaInputs;
  configPath: string;
  discovery: CheckerOwnershipDiscovery;
}): string[] {
  const relative = (value: string) =>
    toRelativePath(options.config.rootDir, value);
  const state = options.discovery.plan.typeConfigs.get(options.configPath)!;
  return [
    `    - ${relative(options.configPath)}`,
    ...state.evidence
      .filter((evidence) => evidence.checker === options.checker)
      .map(
        (evidence) =>
          `      origin: ${evidence.source} at ${relative(evidence.configPath)} (${evidence.detail})`,
      ),
  ];
}

function formatConflict(options: {
  component: readonly string[];
  config: ResolvedLiminaInputs;
  discovery: CheckerOwnershipDiscovery;
  edges: readonly ColoringEdge[];
}): string {
  const colors = collectKnownColors(options);
  const members = new Set(options.component);
  return [
    'Build checker ownership conflict:',
    ...[...colors]
      .sort(([left], [right]) => compareCodeUnits(left, right))
      .flatMap(([checker, paths]) => [
        `  checker: ${checker}`,
        ...paths.flatMap((configPath) =>
          formatConflictMember({ ...options, checker, configPath }),
        ),
      ]),
    '  declaration relations:',
    ...options.edges
      .filter((edge) => members.has(edge.from) && members.has(edge.to))
      .slice(0, 8)
      .map(
        (edge) =>
          `    - ${toRelativePath(options.config.rootDir, edge.from)} -> ${toRelativePath(options.config.rootDir, edge.to)} (${edge.reason})`,
      ),
    '  reason: one internal declaration reference component must use one identical build checker.',
    '  fix: align the named checker scopes or split the declaration boundary.',
  ].join('\n');
}

function getComponentChecker(
  known: ReadonlyMap<CheckerName, string[]>,
  fallback: CheckerName,
): CheckerName {
  return known.keys().next().value ?? fallback;
}

function createColorEvidence(
  checker: CheckerName,
  configPath: string,
  isInherited: boolean,
) {
  return {
    checker,
    configPath,
    detail: isInherited
      ? 'inherited the unique build checker in the declaration component'
      : 'ordinary TypeScript fallback for the declaration component',
    source: isInherited ? ('build-closure' as const) : ('fallback' as const),
  };
}

function applyComponentColor(options: {
  checker: CheckerName;
  config: ResolvedLiminaInputs;
  configPath: string;
  discovery: CheckerOwnershipDiscovery;
  inherited: boolean;
  problems: string[];
}): void {
  const state = options.discovery.plan.typeConfigs.get(options.configPath)!;
  if (state.localOwner.kind === 'resolved') return;
  const problem = addLocalCheckerRequirement({
    config: options.config,
    evidence: createColorEvidence(
      options.checker,
      options.configPath,
      options.inherited,
    ),
    state,
  });
  if (problem !== null) options.problems.push(problem);
}

function colorComponent(options: {
  component: readonly string[];
  config: ResolvedLiminaInputs;
  discovery: CheckerOwnershipDiscovery;
  edges: readonly ColoringEdge[];
  problems: string[];
}): void {
  const known = collectKnownColors(options);
  if (known.size > 1) {
    options.problems.push(formatConflict(options));
    return;
  }
  const checker = getComponentChecker(known, options.discovery.autoChecker);
  for (const configPath of options.component) {
    applyComponentColor({
      ...options,
      checker,
      configPath,
      inherited: known.size === 1,
    });
  }
}

// Declaration connectivity is rebuilt from qualified targets, including
// implicit references. A split, merge or changed seed invalidates that
// component only. Conflicts still use the current graph and diagnostics.
function resolveComponent(
  options: Parameters<typeof colorComponent>[0] & {
    analysis?: NativeAnalysisCache;
  },
): void {
  const { analysis, component, discovery, problems } = options;
  if (!canProject(analysis)) {
    colorComponent(options);
    return;
  }
  const states = component.map((path) => discovery.plan.typeConfigs.get(path)!);
  const version = analysisHash([discovery.autoChecker, states]);
  const candidate = residentProjection<
    Pick<TypeConfigOwnershipState, 'localOwner' | 'evidence'>[]
  >(analysis, 'checker-component', component[0]!);
  const previous = candidate.read(version);
  if (previous) {
    for (const [index, state] of states.entries())
      Object.assign(state, previous[index]);
    candidate.hit();
    return;
  }
  const count = problems.length;
  colorComponent(options);
  if (problems.length === count)
    candidate.retain(
      version,
      states.map(({ localOwner, evidence }) => ({ localOwner, evidence })),
    );
}

function colorAllBuildComponents(options: {
  analysis?: NativeAnalysisCache;
  adjacency: ReadonlyMap<string, Set<string>>;
  config: ResolvedLiminaInputs;
  discovery: CheckerOwnershipDiscovery;
  edges: readonly ColoringEdge[];
  problems: string[];
}): void {
  const visited = new Set<string>();
  for (const configPath of options.adjacency
    .keys()
    .toArray()
    .sort(compareCodeUnits)) {
    if (visited.has(configPath)) continue;
    resolveComponent({
      ...options,
      component: collectComponent(options.adjacency, configPath, visited),
    });
  }
}

function getKnownBuildColor(
  state: TypeConfigOwnershipState,
): CheckerName | undefined {
  return state.localOwner.kind === 'resolved'
    ? state.localOwner.checker
    : undefined;
}

function isBuildColoringCandidate(
  state: TypeConfigOwnershipState,
  isBuildChecker: (checker: CheckerName) => boolean,
): boolean {
  const checker = getKnownBuildColor(state);
  return checker === undefined || isBuildChecker(checker);
}
