import type { InputTopologyResult } from 'limina/internal/core/build-graph/input-topology';
import path from 'pathe';
import { type AutoExclusion, rejectIsolation } from './automatic-isolation';
import { createCommitGroups } from './commit-groups';
import { addStaticConfigExclusions } from './config-edit';
import { isExpectedInputFailure } from './discovery';
import { MigrationJsoncInputError } from './jsonc-validation';
import type { MigrationPlanningState } from './planning-state';
import type { MigrationWritePlanItem } from './transaction';
import { createMigrationWritePlanItem } from './transform';

function sourcePatch(
  state: MigrationPlanningState,
  file: string,
): MigrationWritePlanItem | undefined {
  if (state.createdConfigs.has(file)) {
    return {
      operation: 'create',
      configPath: file,
      originalBytes: null,
      originalContent: null,
      nextContent: `${JSON.stringify(state.objects.get(file)!, null, 2)}\n`,
      status: 'modified',
    };
  }
  return state.blockedTargets.has(file) || !state.objects.has(file)
    ? undefined
    : readSourcePatch(state, file);
}
function readSourcePatch(
  state: MigrationPlanningState,
  file: string,
): MigrationWritePlanItem | undefined {
  try {
    return createMigrationWritePlanItem({
      config: state.config,
      target: state.targets.get(file)!,
      migratedConfig: state.objects.get(file)!,
    });
  } catch (error) {
    if (!(error instanceof MigrationJsoncInputError)) throw error;
    state.incomplete = true;
    state.records.push({
      configPath: file,
      kind: 'patch-unavailable',
      message: error.message,
    });
    return undefined;
  }
}
function isolationPatch(
  state: MigrationPlanningState,
  exclusions: readonly AutoExclusion[],
): MigrationWritePlanItem | undefined {
  if (exclusions.length === 0) return undefined;
  const patterns = exclusions.map(({ pattern }) => pattern);
  const configPath =
    state.config.configPath ??
    path.join(state.config.rootDir, 'limina.config.mjs');
  const original = state.snapshot.get(configPath);
  try {
    const nextContent =
      state.config.configPath === undefined
        ? `export default ${JSON.stringify({ regions: { checkers: { auto: { exclude: patterns } } } }, null, 2)};\n`
        : addStaticConfigExclusions(configPath, original!, patterns);
    state.records.push({
      configPath,
      kind: 'exclusions-planned',
      message: 'Exclude failed automatic Checker entries only.',
      details: patterns,
    });
    for (const { file, reason, pattern } of exclusions)
      state.records.push({
        configPath: file,
        kind: 'isolated',
        message: reason,
        details: pattern,
      });
    const content = { configPath, nextContent, status: 'modified' as const };
    return state.config.configPath === undefined
      ? {
          ...content,
          operation: 'create',
          originalBytes: null,
          originalContent: null,
        }
      : {
          ...content,
          originalBytes: Buffer.from(original!),
          originalContent: original!,
        };
  } catch (error) {
    if (!isExpectedInputFailure(error)) throw error;
    rejectIsolation(state, error.message);
    state.records.push({
      configPath,
      kind: 'exclusions-not-persisted',
      message: error.message,
      details: patterns,
    });
    return undefined;
  }
}
export function freezePatches(
  state: MigrationPlanningState,
  topology: InputTopologyResult,
  membershipChanges: ReadonlySet<string>,
  exclusions: readonly AutoExclusion[],
): MigrationWritePlanItem[][] {
  const files = [
    ...new Set([
      ...topology.sources,
      ...topology.solutions,
      ...state.createdConfigs.keys(),
      ...retainedCandidatePaths(state, topology, membershipChanges),
    ]),
  ];
  const patches = files
    .map((file) => sourcePatch(state, file))
    .filter((item) => item !== undefined);
  const configPatch = isolationPatch(state, exclusions);
  if (configPatch) patches.push(configPatch);
  return createCommitGroups(state, patches, membershipChanges);
}

function retainedCandidatePaths(
  state: MigrationPlanningState,
  topology: InputTopologyResult,
  membershipChanges: ReadonlySet<string>,
): string[] {
  if (!topology.workspace) return [];
  return [
    ...membershipChanges,
    ...state.objects
      .keys()
      .filter((file) => !state.targets.get(file)!.isTypeScriptSolution),
  ];
}
