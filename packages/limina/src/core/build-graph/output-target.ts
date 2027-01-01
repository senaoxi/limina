import { isBuildCapablePreset } from '#checkers';
import type { ResolvedLiminaInputs } from '#config/runner';
import { compareCodeUnits } from '#utils/collections';
import { toRelativePath } from '#utils/path';
import type { OutputTargetSelection } from '../../domain/analysis/output-target';
import { formatMissingOutputDependencyProblem } from './output-graph';
import type { GeneratedGraphPreparationState } from './prepare-state';
import { createSourceProjectsByDtsPath } from './project-indexes';
import { orderedProjectReferences } from './reference-order';
import type { SourceProject } from './types';

interface TargetInput {
  state: GeneratedGraphPreparationState;
  config: ResolvedLiminaInputs;
  sourceConfigPath: string;
}

function problem(...lines: string[]): OutputTargetSelection {
  return { kind: 'problem', problem: lines.join('\n') };
}

function noOutput(
  input: TargetInput,
  members: readonly string[],
): OutputTargetSelection {
  const { config, sourceConfigPath, state } = input;
  const plan = state.checkerOwnershipPlan;
  const configLine = `  config: ${toRelativePath(config.rootDir, sourceConfigPath)}`;
  const owners = new Set(
    members.flatMap((path) => plan.typeConfigs.get(path)?.finalOwner ?? []),
  );
  if (owners.size > 0 && ![...owners].some(isBuildCapablePreset))
    return problem(
      'No build-capable Limina checker found for source tsconfig:',
      configLine,
      `  reason: the matching checkers are typecheck-only (${[...owners].sort(compareCodeUnits).join(', ')}).`,
      '  fix: choose a source config owned by a build-capable checker.',
    );
  return plan.solutions.has(sourceConfigPath)
    ? problem(
        'No output-enabled source configs were found under this solution config.',
        configLine,
        '  fix: add liminaOptions.outputs to at least one referenced source leaf.',
      )
    : problem(
        'Missing Limina output build options:',
        configLine,
        '  fix: add liminaOptions.outputs to this source config.',
      );
}

function selectOwner(
  input: TargetInput,
  projects: Set<SourceProject>,
): OutputTargetSelection {
  const { rootDir } = input.config;
  const paths = new Set<string>();
  const owners = new Set<string>();
  const descriptions: string[] = [];
  for (const project of projects) {
    const owner = input.state.checkerOwnershipPlan.typeConfigs.get(
      project.configPath,
    )?.finalOwner;
    const relative = toRelativePath(rootDir, project.configPath);
    if (
      owner === undefined ||
      owner !== project.checkerName ||
      !isBuildCapablePreset(owner)
    )
      return problem(`No unique build-capable checker owner for ${relative}.`);
    paths.add(project.configPath);
    owners.add(owner);
    descriptions.push(`  - ${relative} (${owner})`);
  }
  if (owners.size !== 1)
    return problem(
      `Limina build requires a single checker (found ${[...owners].sort(compareCodeUnits).join(', ')}):`,
      `  config: ${toRelativePath(rootDir, input.sourceConfigPath)}`,
      ...descriptions.sort(compareCodeUnits),
      '  fix: run limina build <target> separately for independent source configs, or align the checkers of dependent projects.',
    );
  return {
    kind: 'selected',
    checkerName: [...owners][0],
    sourceConfigPaths: paths,
  };
}

export function createOutputTargetSelector({
  state,
  config,
}: Omit<TargetInput, 'sourceConfigPath'>): (
  sourceConfigPath: string,
) => OutputTargetSelection {
  const all = state.projectsByChecker.values().toArray().flat();
  const bySource = new Map(all.map((project) => [project.configPath, project]));
  const byDeclaration = createSourceProjectsByDtsPath(all);
  return (sourceConfigPath) =>
    selectOutputTarget(
      { state, config, sourceConfigPath },
      bySource,
      byDeclaration,
    );
}

// Use the same resolved declaration references as the output writer. A solution
// contributes its output-enabled leaves. A required dependency cannot opt out.
function selectOutputTarget(
  input: TargetInput,
  bySource: ReadonlyMap<string, SourceProject>,
  byDeclaration: ReadonlyMap<string, SourceProject>,
): OutputTargetSelection {
  const { state, sourceConfigPath, config } = input;
  const plan = state.checkerOwnershipPlan;
  const solution = plan.solutions.get(sourceConfigPath);
  if (solution === undefined && !plan.typeConfigs.has(sourceConfigPath))
    return problem(
      'Unmanaged Limina output build config:',
      `  config: ${toRelativePath(config.rootDir, sourceConfigPath)}`,
      '  fix: include the owning tsconfig.json in regions or reference this config from a managed solution.',
    );
  const members = solution?.sourceConfigPaths ?? [sourceConfigPath];
  const diagnostics = state.outputBuild?.diagnostics;
  if (diagnostics?.size) {
    const pending = [sourceConfigPath];
    const seen = new Set<string>();
    while (pending.length > 0) {
      const path = pending.pop()!;
      if (seen.has(path)) continue;
      seen.add(path);
      const issues = diagnostics.get(path);
      if (issues !== undefined) return problem(...issues);
      const nested = plan.solutions.get(path);
      if (!nested) continue;
      const children = nested.directReferencePaths ?? nested.sourceConfigPaths;
      for (const child of children) pending.push(child);
    }
  }
  const selected = new Set<SourceProject>();
  for (const path of members) {
    const project = bySource.get(path);
    if (project?.outputOptions) selected.add(project);
  }
  if (selected.size === 0) return noOutput(input, members);
  const pending = [...selected];
  while (pending.length > 0) {
    const project = pending.pop()!;
    for (const reference of orderedProjectReferences(
      project.references,
      project.selectedDeclarationReferences,
    )) {
      const provider = byDeclaration.get(reference);
      if (provider === undefined || selected.has(provider)) continue;
      const issues = diagnostics?.get(provider.configPath);
      if (issues !== undefined) return problem(...issues);
      if (!provider.outputOptions)
        return problem(
          formatMissingOutputDependencyProblem({
            config,
            project,
            targetProject: provider,
          }),
        );
      selected.add(provider);
      pending.push(provider);
    }
  }
  return selectOwner(input, selected);
}
