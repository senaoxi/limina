import type { ResolvedLiminaInputs } from '#config/runner';
import { normalizeAbsolutePath } from '#utils/path';
import { findWorkspaceRootDescriptor } from '#utils/workspace-root';
import { realpath } from 'node:fs/promises';
import path from 'pathe';
import { LiminaStructuredError } from '../../../check-reporting/errors';
import type { LiminaCheckIssue } from '../../../check-reporting/snapshot';
import type { WorkspacePackage } from '../actions';
import { createWorkspaceIssue, displayWorkspacePath } from './shared';
import type { WorkspacePackageIdentity } from './types';

function groupPackageIdentities(
  identities: readonly WorkspacePackageIdentity[],
): Map<string, WorkspacePackageIdentity[]> {
  return Map.groupBy(identities, (identity) => identity.canonicalDirectory);
}

function createIdentityConflictIssue(options: {
  canonicalDirectory: string;
  config: ResolvedLiminaInputs;
  group: readonly WorkspacePackageIdentity[];
}): LiminaCheckIssue {
  return createWorkspaceIssue({
    code: 'LIMINA_WORKSPACE_PACKAGE_IDENTITY_CONFLICT',
    config: options.config,
    evidence: [
      `canonical root: ${options.canonicalDirectory}`,
      ...options.group.map(
        (identity) => `lexical root: ${identity.displayDirectory}`,
      ),
    ],
    filePath: path.join(options.group[0]!.package.directory, 'package.json'),
    fix: 'Remove duplicate or symlink-alias workspace package roots.',
    reason:
      'Two activated workspace package roots resolve to the same physical directory.',
    title: 'Workspace package identity conflict',
  });
}

export async function collectPackageIdentities(options: {
  config: ResolvedLiminaInputs;
  packages: readonly WorkspacePackage[];
}): Promise<WorkspacePackageIdentity[]> {
  const identities = await Promise.all(
    options.packages.map(async (workspacePackage) => ({
      canonicalDirectory: normalizeAbsolutePath(
        await realpath(workspacePackage.directory),
      ),
      displayDirectory: displayWorkspacePath(
        options.config.rootDir,
        workspacePackage.directory,
      ),
      package: workspacePackage,
    })),
  );
  const issues = [...groupPackageIdentities(identities)]
    .filter(([, group]) => group.length > 1)
    .map(([canonicalDirectory, group]) =>
      createIdentityConflictIssue({
        canonicalDirectory,
        config: options.config,
        group,
      }),
    );
  if (issues.length > 0) {
    throw new LiminaStructuredError('Workspace validation failed.', issues);
  }
  return identities;
}

function createSameRootOverlapIssue(options: {
  config: ResolvedLiminaInputs;
  packageRoot: string;
  descriptorPath: string;
}): LiminaCheckIssue {
  return createWorkspaceIssue({
    code: 'LIMINA_WORKSPACE_REGION_OVERLAP',
    config: options.config,
    evidence: [
      `activated workspace package: ${displayWorkspacePath(options.config.rootDir, options.packageRoot)}`,
      `workspace descriptor: ${displayWorkspacePath(options.config.rootDir, options.descriptorPath)}`,
    ],
    filePath: options.descriptorPath,
    fix: 'Exclude the activated package from this run, remove its workspace membership, or remove the package-root workspace declaration.',
    reason:
      'An activated non-root workspace package is also the root of another workspace.',
    title: 'Workspace package and workspace root overlap',
  });
}

async function collectOverlapIssue(options: {
  config: ResolvedLiminaInputs;
  workspacePackage: WorkspacePackage;
  workspaceRootDir: string;
}): Promise<LiminaCheckIssue | null> {
  const packageRoot = normalizeAbsolutePath(options.workspacePackage.directory);
  if (packageRoot === options.workspaceRootDir) return null;
  const descriptor = findWorkspaceRootDescriptor(
    packageRoot,
    options.workspacePackage.manifest,
  );
  if (descriptor === null) return null;
  return createSameRootOverlapIssue({
    config: options.config,
    packageRoot,
    descriptorPath: descriptor.path,
  });
}

export async function assertNoSameRootOverlap(options: {
  config: ResolvedLiminaInputs;
  packages: readonly WorkspacePackage[];
}): Promise<void> {
  const workspaceRootDirectory = options.config.governanceRoot.rootDir;
  const issues = (
    await Promise.all(
      options.packages.map((workspacePackage) =>
        collectOverlapIssue({
          config: options.config,
          workspacePackage,
          workspaceRootDir: workspaceRootDirectory,
        }),
      ),
    )
  ).filter((issue): issue is LiminaCheckIssue => issue !== null);
  if (issues.length > 0) {
    throw new LiminaStructuredError('Workspace validation failed.', issues);
  }
}
