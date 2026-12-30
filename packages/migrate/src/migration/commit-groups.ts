import { collectReferencePathInfosFromConfigObject } from 'limina/internal/core/tsconfig/actions';
import { collectStronglyConnectedComponents } from 'limina/internal/utils/strongly-connected-components';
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

function joinGroups(
  groups: MigrationWritePlanItem[][],
  files: ReadonlySet<string>,
): MigrationWritePlanItem[][] {
  const related = groups.filter((group) =>
    group.some((item) => files.has(item.configPath)),
  );
  const relatedSet = new Set(related);
  const independent = groups.filter((group) => !relatedSet.has(group));
  return related.length === 0 ? independent : [related.flat(), ...independent];
}

/**
Only edits of a solution cycle or a split source are coupled. An automatic
exclusion must never require rewriting a reference to the excluded project.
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
  return groups;
}
