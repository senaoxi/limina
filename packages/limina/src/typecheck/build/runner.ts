import { OutputTargetError } from '#core/build-graph/runner';
import { normalizeAbsolutePath } from '#utils/path';
import path from 'pathe';
import type { ExecutionPhaseItemSnapshot } from '../../check-reporting/snapshot';
import { measureTaskProgress } from '../../execution/progress';
import { resolvePreflight } from '../../preflight';
import { runManagedBuild } from '../managed-build-runner';
import { createSelectionFailure } from '../managed-build-support';
import type { RunBuildOptions, RunBuildResult } from '../runner-types';
import {
  resolveBuildTarget,
  resolveOutputBuildPath,
} from './target-resolution';

export async function runBuildImpl(
  options: RunBuildOptions,
  sourceConfigPath: string = resolveOutputBuildPath(options),
): Promise<RunBuildResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const projectRootDirectory = normalizeAbsolutePath(options.config.rootDir);
  const preflight = resolvePreflight(options.config, {
    ...options,
    outputBuildTarget: sourceConfigPath,
  });
  const phases: ExecutionPhaseItemSnapshot[] = [];
  try {
    const target = await measureTaskProgress(
      options.progress,
      'prepare output graph',
      () => resolveBuildTarget(preflight, sourceConfigPath),
      undefined,
      (phase) => {
        phases.push(phase);
      },
    );
    const workspaceContext = await preflight.ensureWorkspaceValidated();
    const result = await runManagedBuild({
      cwd,
      preflight,
      projectRootDir: projectRootDirectory,
      request: options,
      target,
      workspaceContext,
    });
    return { ...result, phases: [...phases, ...(result.phases ?? [])] };
  } catch (error) {
    if (!(error instanceof OutputTargetError)) throw error;
    return {
      ...createSelectionFailure({
        options,
        projectRootDir: projectRootDirectory,
        sourceConfigPath,
        problem: error.message,
      }),
      phases,
    };
  }
}
