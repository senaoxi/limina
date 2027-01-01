import type { GeneratedDependencyEdge } from '#core/build-graph/runner';
import { collectStronglyConnectedComponents } from '#utils/strongly-connected-components';
import type { CheckerTargetId, TypecheckTarget } from '../targets';

export interface BuildDependencyPlan {
  components: TypecheckTarget[][];
  executionDependenciesByTargetId?: Map<CheckerTargetId, CheckerTargetId[]>;
  dependenciesByComponentIndex: Map<number, Set<number>>;
  layers: number[][];
}

interface IndexedTarget {
  readonly index: number;
  readonly key: string;
  readonly target: TypecheckTarget;
}

interface TargetIndex {
  readonly byCheckerAndSource: Map<
    string | undefined,
    Map<string, IndexedTarget[]>
  >;
  readonly byId: Map<CheckerTargetId, IndexedTarget[]>;
  readonly entries: IndexedTarget[];
  readonly orderedKeys: string[];
  readonly targetByKey: Map<string, TypecheckTarget>;
  readonly wildcardByChecker: Map<string | undefined, IndexedTarget[]>;
}

interface TargetDependencyContext {
  declarationDependenciesByTargetKey: Map<string, Set<string>>;
  dependenciesByTargetKey: Map<string, Set<string>>;
  index: TargetIndex;
}

const emptyTargets: readonly IndexedTarget[] = [];

function getBuildTargetDependencyKey(target: TypecheckTarget): string {
  return [
    target.checkerName ?? '',
    target.sourceConfigPath ?? '',
    target.configPath,
  ].join('\0');
}

function appendIndexedTarget<K>(
  map: Map<K, IndexedTarget[]>,
  key: K,
  entry: IndexedTarget,
): void {
  const existing = map.get(key);
  if (existing === undefined) {
    map.set(key, [entry]);
  } else {
    existing.push(entry);
  }
}

function createTargetIndex(targets: readonly TypecheckTarget[]): TargetIndex {
  const byId = new Map<CheckerTargetId, IndexedTarget[]>();
  const byCheckerAndSource = new Map<
    string | undefined,
    Map<string, IndexedTarget[]>
  >();
  const wildcardByChecker = new Map<string | undefined, IndexedTarget[]>();
  const targetByKey = new Map<string, TypecheckTarget>();
  const entries: IndexedTarget[] = [];
  const orderedKeys: string[] = [];

  for (const [index, target] of targets.entries()) {
    const key = getBuildTargetDependencyKey(target);
    const entry: IndexedTarget = { index, key, target };
    entries.push(entry);
    orderedKeys.push(key);
    targetByKey.set(key, target);
    appendIndexedTarget(byId, target.id, entry);

    if (target.sourceConfigPath === undefined) {
      appendIndexedTarget(wildcardByChecker, target.checkerName, entry);
    } else {
      let bySource = byCheckerAndSource.get(target.checkerName);
      if (bySource === undefined) {
        bySource = new Map();
        byCheckerAndSource.set(target.checkerName, bySource);
      }
      appendIndexedTarget(bySource, target.sourceConfigPath, entry);
    }
  }

  return {
    byCheckerAndSource,
    byId,
    entries,
    orderedKeys,
    targetByKey,
    wildcardByChecker,
  };
}

function matchByCheckerAndConfig(
  index: TargetIndex,
  checkerName: string,
  configPath: string,
): readonly IndexedTarget[] {
  const exact = index.byCheckerAndSource.get(checkerName)?.get(configPath);
  const wildcard = index.wildcardByChecker.get(checkerName);
  if (wildcard === undefined) return exact ?? emptyTargets;
  if (exact === undefined) return wildcard;

  const merged: IndexedTarget[] = [];
  let left = 0;
  let right = 0;
  while (left < exact.length && right < wildcard.length) {
    if (exact[left]!.index <= wildcard[right]!.index) {
      merged.push(exact[left]!);
      left += 1;
    } else {
      merged.push(wildcard[right]!);
      right += 1;
    }
  }
  while (left < exact.length) {
    merged.push(exact[left]!);
    left += 1;
  }
  while (right < wildcard.length) {
    merged.push(wildcard[right]!);
    right += 1;
  }
  return merged;
}

function getEdgeConsumerTargets(
  edge: GeneratedDependencyEdge,
  index: TargetIndex,
): readonly IndexedTarget[] {
  return 'consumerTargetId' in edge
    ? (index.byId.get(edge.consumerTargetId as CheckerTargetId) ?? emptyTargets)
    : matchByCheckerAndConfig(index, edge.fromChecker, edge.fromConfigPath);
}

function getEdgeProviderTargets(
  edge: GeneratedDependencyEdge,
  index: TargetIndex,
): readonly IndexedTarget[] {
  return 'providerTargetId' in edge
    ? (index.byId.get(edge.providerTargetId as CheckerTargetId) ?? emptyTargets)
    : matchByCheckerAndConfig(index, edge.toChecker, edge.toConfigPath);
}

function getRequiredDependencies(
  dependenciesByTargetKey: ReadonlyMap<string, Set<string>>,
  targetKey: string,
): Set<string> {
  const dependencies = dependenciesByTargetKey.get(targetKey);
  if (dependencies === undefined) {
    throw new Error(`Missing dependency collection for target ${targetKey}.`);
  }
  return dependencies;
}

function addEdgeDependencies(
  edge: GeneratedDependencyEdge,
  context: TargetDependencyContext,
): void {
  const consumerTargets = getEdgeConsumerTargets(edge, context.index);
  if (consumerTargets.length === 0) return;
  const providerTargets = getEdgeProviderTargets(edge, context.index);
  if (providerTargets.length === 0) return;
  const isDeclaration = edge.kind === 'declaration-provider';

  for (const consumer of consumerTargets) {
    const consumerKey = consumer.key;
    const dependencies = getRequiredDependencies(
      context.dependenciesByTargetKey,
      consumerKey,
    );
    const declarationDependencies = isDeclaration
      ? getRequiredDependencies(
          context.declarationDependenciesByTargetKey,
          consumerKey,
        )
      : undefined;

    for (const provider of providerTargets) {
      if (provider.key === consumerKey) continue;
      dependencies.add(provider.key);
      declarationDependencies?.add(provider.key);
    }
  }
}

function createTargetDependencyContext(
  index: TargetIndex,
): TargetDependencyContext {
  const declarationDependenciesByTargetKey = new Map<string, Set<string>>();
  const dependenciesByTargetKey = new Map<string, Set<string>>();

  for (const entry of index.entries) {
    declarationDependenciesByTargetKey.set(entry.key, new Set<string>());
    dependenciesByTargetKey.set(entry.key, new Set<string>());
  }

  return {
    declarationDependenciesByTargetKey,
    dependenciesByTargetKey,
    index,
  };
}

export function createBuildDependencyPlan(
  targets: TypecheckTarget[],
  dependencyEdges: GeneratedDependencyEdge[],
  executionPrerequisites: GeneratedDependencyEdge[] = [],
): BuildDependencyPlan {
  const index = createTargetIndex(targets);
  const context = createTargetDependencyContext(index);

  for (const edge of dependencyEdges) {
    addEdgeDependencies(edge, context);
  }
  for (const edge of executionPrerequisites) {
    addEdgeDependencies(edge, context);
  }

  const execution = executionDependencies(index, executionPrerequisites);
  const components = collectStronglyConnectedComponents(
    index.orderedKeys,
    (key) => context.dependenciesByTargetKey.get(key) ?? [],
  );
  assertNoDeclarationCycles({
    components,
    declarationDependenciesByTargetKey:
      context.declarationDependenciesByTargetKey,
  });
  const dependenciesByComponentIndex = createComponentDependencies({
    components,
    dependenciesByTargetKey: context.dependenciesByTargetKey,
    orderedKeys: index.orderedKeys,
  });

  return {
    components: resolveComponentTargets({
      components,
      targetByKey: index.targetByKey,
    }),
    executionDependenciesByTargetId: targetPrerequisites(
      execution,
      index.targetByKey,
    ),
    dependenciesByComponentIndex,
    layers: createComponentLayers({
      componentCount: components.length,
      dependenciesByComponentIndex,
    }),
  };
}

function executionDependencies(
  index: TargetIndex,
  edges: GeneratedDependencyEdge[],
): TargetDependencyContext {
  const context = createTargetDependencyContext(index);
  for (const edge of edges) addEdgeDependencies(edge, context);
  return context;
}

function targetPrerequisites(
  context: TargetDependencyContext,
  targets: ReadonlyMap<string, TypecheckTarget>,
): Map<CheckerTargetId, CheckerTargetId[]> {
  const prerequisites = new Map<CheckerTargetId, CheckerTargetId[]>();
  for (const entry of context.index.entries) {
    const dependencyKeys = context.dependenciesByTargetKey.get(entry.key);
    const ids: CheckerTargetId[] = [];
    if (dependencyKeys !== undefined) {
      for (const key of dependencyKeys) {
        ids.push(targets.get(key)!.id);
      }
    }
    prerequisites.set(entry.target.id, ids);
  }
  return prerequisites;
}

function createComponentIndex(
  components: readonly (readonly string[])[],
): Map<string, number> {
  const componentIndexByKey = new Map<string, number>();

  for (const [componentIndex, component] of components.entries()) {
    for (const key of component) {
      componentIndexByKey.set(key, componentIndex);
    }
  }

  return componentIndexByKey;
}

function createComponentDependencies(options: {
  components: readonly (readonly string[])[];
  dependenciesByTargetKey: ReadonlyMap<string, ReadonlySet<string>>;
  orderedKeys: readonly string[];
}): Map<number, Set<number>> {
  const componentIndexByKey = createComponentIndex(options.components);
  const dependenciesByComponentIndex = new Map<number, Set<number>>();
  for (let index = 0; index < options.components.length; index += 1) {
    dependenciesByComponentIndex.set(index, new Set<number>());
  }

  for (const key of options.orderedKeys) {
    const componentIndex = componentIndexByKey.get(key);
    if (componentIndex === undefined) continue;
    const dependencyKeys = options.dependenciesByTargetKey.get(key);
    if (dependencyKeys === undefined || dependencyKeys.size === 0) continue;
    const componentDependencies =
      dependenciesByComponentIndex.get(componentIndex)!;

    for (const dependencyKey of dependencyKeys) {
      const dependencyComponentIndex = componentIndexByKey.get(dependencyKey);
      if (
        dependencyComponentIndex !== undefined &&
        dependencyComponentIndex !== componentIndex
      ) {
        componentDependencies.add(dependencyComponentIndex);
      }
    }
  }

  return dependenciesByComponentIndex;
}

function resolveComponentTargets(options: {
  components: readonly (readonly string[])[];
  targetByKey: ReadonlyMap<string, TypecheckTarget>;
}): TypecheckTarget[][] {
  return options.components.map((component) => {
    const resolved: TypecheckTarget[] = [];
    for (const key of component) {
      const target = options.targetByKey.get(key);
      if (target !== undefined) resolved.push(target);
    }
    return resolved;
  });
}

function createComponentLayers(options: {
  componentCount: number;
  dependenciesByComponentIndex: ReadonlyMap<number, ReadonlySet<number>>;
}): number[][] {
  const { componentCount, dependenciesByComponentIndex } = options;
  if (componentCount === 0) return [];

  const inDegree = new Int32Array(componentCount);
  const dependents: number[][] = Array.from(
    { length: componentCount },
    () => [],
  );
  let ready: number[] = [];

  for (
    let componentIndex = 0;
    componentIndex < componentCount;
    componentIndex += 1
  ) {
    const dependencies = dependenciesByComponentIndex.get(componentIndex);
    if (dependencies === undefined || dependencies.size === 0) {
      ready.push(componentIndex);
      continue;
    }
    inDegree[componentIndex] = dependencies.size;
    for (const dependencyIndex of dependencies) {
      dependents[dependencyIndex]!.push(componentIndex);
    }
  }

  const layers: number[][] = [];
  let scheduledCount = 0;

  while (ready.length > 0) {
    layers.push(ready);
    scheduledCount += ready.length;
    const nextReady: number[] = [];

    for (const completedIndex of ready) {
      const dependentIndices = dependents[completedIndex]!;
      for (const dependentIndex of dependentIndices) {
        const remaining = inDegree[dependentIndex]! - 1;
        inDegree[dependentIndex] = remaining;
        if (remaining === 0) {
          nextReady.push(dependentIndex);
        }
      }
    }

    if (nextReady.length > 1) {
      nextReady.sort((left, right) => left - right);
    }
    ready = nextReady;
  }

  if (scheduledCount < componentCount) {
    const remaining: number[] = [];
    for (
      let componentIndex = 0;
      componentIndex < componentCount;
      componentIndex += 1
    ) {
      if (inDegree[componentIndex]! > 0) {
        remaining.push(componentIndex);
      }
    }
    layers.push(remaining);
  }

  return layers;
}

function isTargetHasDeclarationDependency(options: {
  consumer: string;
  declarationDependenciesByTargetKey: ReadonlyMap<string, ReadonlySet<string>>;
  members: ReadonlySet<string>;
}): boolean {
  const dependencies = options.declarationDependenciesByTargetKey.get(
    options.consumer,
  );
  if (dependencies === undefined) return false;
  for (const provider of dependencies) {
    if (options.members.has(provider)) return true;
  }
  return false;
}

function isComponentHasDeclarationCycle(options: {
  component: readonly string[];
  declarationDependenciesByTargetKey: ReadonlyMap<string, ReadonlySet<string>>;
}): boolean {
  if (options.component.length < 2) return false;
  const members = new Set(options.component);
  return options.component.some((consumer) =>
    isTargetHasDeclarationDependency({
      consumer,
      declarationDependenciesByTargetKey:
        options.declarationDependenciesByTargetKey,
      members,
    }),
  );
}

function assertNoDeclarationCycles(options: {
  components: readonly (readonly string[])[];
  declarationDependenciesByTargetKey: ReadonlyMap<string, ReadonlySet<string>>;
}): void {
  for (const component of options.components) {
    if (!isComponentHasDeclarationCycle({ ...options, component })) continue;
    throw new Error(
      `Declaration dependency cycle is not schedulable: ${component.join(' -> ')}`,
    );
  }
}
