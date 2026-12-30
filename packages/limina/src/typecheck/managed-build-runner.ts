import type { ValidatedWorkspaceContext } from '../core/workspace/validated-context';
import type { LiminaPreflightManager } from '../preflight';
import type { ResolvedBuildTarget } from './build/target-resolution';
import { executeCheckerBuildTargets } from './checker/build-execution';
import {
  createManagedExecutionFailure,
  createManagedPeerFailure,
  createManagedSuccess,
  logManagedBuildStart,
  type ManagedBuildContext,
  reportManagedFailure,
  reportManagedSuccess,
} from './managed-build-support';
import type { RunBuildOptions, RunBuildResult } from './runner-types';
import {
  collectCheckerPeerDependencyProblems,
  createCheckerTarget,
} from './targets';

export async function runManagedBuild(options: {
  cwd: string;
  preflight: LiminaPreflightManager;
  projectRootDir: string;
  request: RunBuildOptions;
  target: ResolvedBuildTarget;
  workspaceContext: ValidatedWorkspaceContext;
}): Promise<RunBuildResult> {
  const { projectRootDir, request, target } = options;
  const { buildModule, checker, sourceConfigPath } = target.descriptor;
  const context: ManagedBuildContext = {
    flowDepth: request.flowDepth ?? 0,
    options: request,
    projectRootDir,
    target,
  };
  const peerFailure = createManagedPeerFailure({
    context,
    problems: collectCheckerPeerDependencyProblems({
      checkers: [checker],
      projectRootDir,
      resolvePackage: request.checkerPackageResolver,
    }),
  });
  if (peerFailure !== null) return peerFailure;
  const entry = createCheckerTarget({
    checker,
    commandOverride: request.tscCommand,
    configPath: buildModule.path,
    executionKind: 'build',
    projectRootDir,
    sourceConfigPath,
  });
  const rootConfigPaths = [buildModule.path];
  logManagedBuildStart({
    context,
    cwd: options.cwd,
    rootConfigPaths,
    targetCount: 1,
  });
  const execution = await executeCheckerBuildTargets({
    allCheckers: target.allCheckers,
    config: request.config,
    flowDepth: context.flowDepth,
    generatedGraph: target.generatedGraph,
    label: 'build',
    preflight: options.preflight,
    projectRootDir,
    runnerOptions: request,
    targets: [entry],
    watch: false,
    workspaceContext: options.workspaceContext,
  });
  const result = { context, execution, rootConfigPaths };
  if (!execution.passed) {
    reportManagedFailure(result);
    return createManagedExecutionFailure(result);
  }
  reportManagedSuccess({ context, targetCount: 1 });
  return createManagedSuccess(result);
}
