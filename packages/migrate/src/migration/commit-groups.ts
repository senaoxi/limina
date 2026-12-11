import { collectReferencePathInfosFromConfigObject } from 'limina/internal/core/tsconfig/actions';
import { collectStronglyConnectedComponents } from 'limina/internal/utils/strongly-connected-components';
import { isPlainRecord } from 'limina/internal/utils/values';
import path from 'pathe';
import type { MigrationPlanningState } from './planning-state';
import type { MigrationWritePlanItem } from './transaction';

function solutionEdges(state: MigrationPlanningState): Map<string, string[]> {
  const splitSolutions = new Set(
    state.createdConfigs.values().map((item) => item.fromConfigPath),
  );
  const targets = state.targets
    .values()
    .filter((target) => target.isTypeScriptSolution);
  return new Map(
    targets.map((target) => [
      target.configPath,
      collectReferencePathInfosFromConfigObject(
        state.config.rootDir,
        target.configPath,
        splitSolutions.has(target.configPath)
          ? (state.objects.get(target.configPath) ?? target.configObject)
          : target.configObject,
      ).references.map((reference) => reference.resolvedPath),
    ]),
  );
}

function isReachesIsolation(
  state: MigrationPlanningState,
  edges: ReadonlyMap<string, string[]>,
  from: string,
): boolean {
  const pending = [from];
  const seen = new Set<string>();
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (state.isolated.has(file)) return true;
    enqueueUnvisited(edges, seen, { file, pending });
  }
  return false;
}
function enqueueUnvisited(
  edges: ReadonlyMap<string, string[]>,
  seen: Set<string>,
  traversal: { file: string; pending: string[] },
): void {
  if (seen.has(traversal.file)) return;
  seen.add(traversal.file);
  traversal.pending.push(...(edges.get(traversal.file) ?? []));
}
function implicitIsolationDependents(state: MigrationPlanningState): string[] {
  return state.records
    .filter((record) => record.kind === 'removed-implicit-reference')
    .filter((record) => isIsolatedTarget(state, record.details))
    .map((record) => record.configPath);
}
function isIsolatedTarget(
  state: MigrationPlanningState,
  details: unknown,
): boolean {
  return (
    isPlainRecord(details) &&
    typeof details.target === 'string' &&
    state.isolated.has(details.target)
  );
}
function joinGroups(
  groups: MigrationWritePlanItem[][],
  files: ReadonlySet<string>,
): MigrationWritePlanItem[][] {
  const related = groups.filter((group) =>
    group.some((item) => files.has(item.configPath)),
  );
  const independent = groups.filter((group) => !related.includes(group));
  return related.length === 0 ? independent : [related.flat(), ...independent];
}

/**
Only edits of a solution cycle or a shared persisted isolation are coupled.
*/
export function createCommitGroups(
  state: MigrationPlanningState,
  patches: MigrationWritePlanItem[],
  membershipChanges: ReadonlySet<string>,
): MigrationWritePlanItem[][] {
  const edges = solutionEdges(state);
  const components = collectStronglyConnectedComponents(
    edges.keys().toArray(),
    (file) => edges.get(file)!.filter((target) => edges.has(target)),
  );
  let groups = patches.map((item) => [item]);
  for (const component of components)
    groups = joinGroups(
      groups,
      new Set(component.filter((file) => membershipChanges.has(file))),
    );
  for (const [splitPath, { fromConfigPath }] of state.createdConfigs)
    groups = joinGroups(groups, new Set([splitPath, fromConfigPath]));
  return coupleIsolation(state, { edges, groups, patches });
}
function coupleIsolation(
  state: MigrationPlanningState,
  input: {
    edges: Map<string, string[]>;
    groups: MigrationWritePlanItem[][];
    patches: MigrationWritePlanItem[];
  },
): MigrationWritePlanItem[][] {
  const isolationConfigPath =
    state.config.configPath ??
    path.join(state.config.rootDir, 'limina.config.mjs');
  if (input.patches.every((item) => item.configPath !== isolationConfigPath))
    return input.groups;
  const parents = input.edges
    .keys()
    .filter((file) => isReachesIsolation(state, input.edges, file));
  return joinGroups(
    input.groups,
    new Set([
      isolationConfigPath,
      ...parents,
      ...implicitIsolationDependents(state),
      ...nativeIsolationDependents(state),
    ]),
  );
}

function nativeIsolationDependents(state: MigrationPlanningState): string[] {
  return state.config.configPath === undefined
    ? state.records
        .filter(
          (record) =>
            record.kind === 'removed-native-reference' &&
            isIsolatedTarget(state, record.details),
        )
        .map((record) => record.configPath)
    : [];
}
