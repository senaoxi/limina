import { LiminaStructuredError } from 'limina/internal/check-reporting/errors';
import { TypeScriptConfigInputError } from 'limina/internal/checker/project-base';
import type { ResolvedLiminaInputs } from 'limina/internal/config/runner';
import { TsconfigInputError } from 'limina/internal/core/tsconfig/config-paths';
import { collectRawWorkspacePackages } from 'limina/internal/core/workspace/actions';
import {
  collectValidatedWorkspaceContext,
  collectWorkspaceInputSnapshot,
  type WorkspaceDescriptorCandidate,
} from 'limina/internal/core/workspace/validated-context';
import { resolveStableDescriptors } from 'limina/internal/core/workspace/validated/descriptors/stability';
import { collectPackageOutputDeclarations } from 'limina/internal/core/workspace/validated/outputs/collection';
import { MigrationInputError } from './declarations';

function isReadableIoFailure(error: Error): boolean {
  return (
    'code' in error &&
    ['EACCES', 'EPERM', 'ENOENT', 'EISDIR'].includes(String(error.code))
  );
}
export function isExpectedInputFailure(error: unknown): error is Error {
  if (!(error instanceof Error)) return false;
  const isKnown = [
    MigrationInputError,
    TypeScriptConfigInputError,
    TsconfigInputError,
  ].some((Type) => error instanceof Type);
  return isKnown || isReadableIoFailure(error);
}

function assertRecoverableOutputFailure(error: unknown): void {
  if (!(error instanceof LiminaStructuredError)) throw error;
  if (
    error.issues.some(
      (issue) =>
        ![
          'LIMINA_WORKSPACE_OUTPUT_CYCLE',
          'LIMINA_WORKSPACE_OUTPUT_ROOT_INVALID',
        ].includes(issue.code),
    )
  )
    throw error;
}

function configOwners(
  candidates: readonly WorkspaceDescriptorCandidate[],
): Map<string, string> {
  return new Map(
    candidates
      .filter((candidate) => candidate.kind === 'tsconfig')
      .map((candidate) => [candidate.path, candidate.ownerDirectory] as const),
  );
}

export async function discover(
  config: ResolvedLiminaInputs,
): Promise<Map<string, string>> {
  const rawPackages = await collectRawWorkspacePackages(config);
  try {
    const workspace = await collectValidatedWorkspaceContext({
      config,
      rawPackages,
    });
    return configOwners(workspace.descriptorCandidates);
  } catch (error) {
    assertRecoverableOutputFailure(error);
    const snapshot = await collectWorkspaceInputSnapshot({
      config,
      rawPackages,
    });
    const declarations = await collectPackageOutputDeclarations({
      config,
      activatedPackageRoots: snapshot.activatedPackageRoots,
    });
    const stable = await resolveStableDescriptors({
      activatedPackageRoots: snapshot.activatedPackageRoots,
      boundaries: snapshot.islands.boundaries,
      config,
      packageOutputs: declarations.packageOutputs,
      packageOutputsOnly: true,
      universe: snapshot.islands.universe,
    });
    return configOwners(stable.candidates);
  }
}
