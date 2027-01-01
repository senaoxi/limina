import type { ResolvedCheckerConfig } from '#config/runner';
import {
  type GeneratedTsconfigGraphResult,
  OutputTargetError,
} from '#core/build-graph/runner';
import { toRelativePath } from '#utils/path';
import path from 'pathe';
import type { LiminaPreflightManager } from '../../preflight';
import type { RunBuildOptions } from '../runner-types';
import { resolveBuildConfigPath } from './config-path';
import {
  type BuildTargetDescriptor,
  collectManagedOutputBuildTargets,
} from './target-descriptors';

export {
  collectManagedDeclarationBuildTargets,
  getOutputDeclarationCopyContexts,
} from './target-descriptors';
export type {
  BuildTargetDescriptor,
  ManagedDeclarationBuildTarget,
} from './target-descriptors';

export interface ResolvedBuildTarget {
  allCheckers: ResolvedCheckerConfig[];
  descriptor: BuildTargetDescriptor;
  generatedGraph: GeneratedTsconfigGraphResult;
  sourceConfigPath: string;
}

export function resolveOutputBuildPath(options: RunBuildOptions): string {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  return resolveBuildConfigPath({
    command: 'build',
    configPath: options.configPath,
    project: options.project,
    cwd,
    rootDir: options.config.rootDir,
  });
}

export async function resolveBuildTarget(
  preflight: LiminaPreflightManager,
  sourceConfigPath: string,
): Promise<ResolvedBuildTarget> {
  const { graph } = await preflight.ensureGeneratedArtifactsMaterialized();
  const allCheckers = graph.checkers;
  const targets = collectManagedOutputBuildTargets({
    allCheckers,
    generatedGraph: graph,
    sourceConfigPath,
  });
  const [descriptor] = targets;
  const scope = graph.artifactPlan.scope;
  if (
    targets.length !== 1 ||
    (scope !== undefined &&
      (scope.sourceConfigPath !== sourceConfigPath ||
        scope.checkerName !== descriptor.checker.name))
  )
    throw new OutputTargetError(
      `Expected one managed output entry for ${toRelativePath(preflight.config.rootDir, sourceConfigPath)}.`,
    );
  return { allCheckers, descriptor, generatedGraph: graph, sourceConfigPath };
}
