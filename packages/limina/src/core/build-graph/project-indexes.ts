import {
  type CheckerBuildEngine,
  getCheckerBuildEngine,
  isBuildCapablePreset,
} from '#checkers';
import type { SourceProject } from './types';

export function createSourceProjectsByDtsPath(
  projects: SourceProject[],
): Map<string, SourceProject> {
  return new Map(projects.map((project) => [project.dtsConfigPath, project]));
}

export function createDtsProjectsBySourcePath(
  projects: readonly SourceProject[],
): Map<string, SourceProject[]> {
  return Map.groupBy(projects, (project) => project.configPath);
}

export function getDtsConfigPathForSourcePath(options: {
  checkerName: string;
  dtsProjectsBySourcePath: ReadonlyMap<string, readonly SourceProject[]>;
  sourceConfigPath: string;
}): string | undefined {
  const candidates =
    options.dtsProjectsBySourcePath.get(options.sourceConfigPath) ?? [];
  return candidates.find(
    (project) => project.checkerName === options.checkerName,
  )?.dtsConfigPath;
}

export function getDtsProjectsForSourcePath(options: {
  dtsProjectsBySourcePath: ReadonlyMap<string, readonly SourceProject[]>;
  sourceConfigPath: string;
}): readonly SourceProject[] {
  return options.dtsProjectsBySourcePath.get(options.sourceConfigPath) ?? [];
}

export function isBuildCapableProject(
  project: Pick<SourceProject, 'context'>,
): boolean {
  const preset = project.context.checkerPresets[0];
  return Boolean(preset) && isBuildCapablePreset(preset);
}

export function getSourceProjectPreset(
  project: Pick<SourceProject, 'context'>,
): string {
  return project.context.checkerPresets[0] ?? 'unknown';
}

export function getSourceProjectBuildEngine(
  project: Pick<SourceProject, 'context'>,
): CheckerBuildEngine {
  const preset = project.context.checkerPresets[0];
  return preset ? getCheckerBuildEngine(preset) : 'unknown';
}
