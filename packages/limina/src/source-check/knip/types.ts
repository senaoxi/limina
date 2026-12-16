import type { ResolvedLiminaConfig } from '#config/runner';
import type { WorkspacePackage } from '#core/workspace/actions';
import type { PackageOwnerIdentity } from '../../core/workspace/owner-identity';
import type { ValidatedWorkspaceContext } from '../../core/workspace/validated-context';
import type { KnipConfiguredFields, LoadedRootKnipConfig } from './root-config';

export interface KnipUnusedWorkspaceDependencyIssue {
  ownerIdentity: PackageOwnerIdentity;
  dependencyName: string;
  externalCode: 'dependencies' | 'devDependencies' | 'optionalPeerDependencies';
  packageJsonPath: string;
}

export interface KnipUnusedSourceFileIssue {
  externalCode: 'files';
  filePath: string;
}

export interface KnipOwnerProject {
  directory: string;
  entryFiles: string[];
  ignoreFiles: string[];
  projectFiles: string[];
  virtualEntrySourceFiles: string[];
}

export interface KnipSourceIssues {
  unusedSourceFiles: KnipUnusedSourceFileIssue[];
  unusedWorkspaceDependencies: KnipUnusedWorkspaceDependencyIssue[];
}

export interface KnipSourceAnalysisGroup {
  tsConfigFile?: string;
  workspaceNames?: string[];
}

export type KnipSourceIssueType = 'dependencies' | 'files';

export interface KnipCliInvocation {
  configPath: string;
  include: KnipSourceIssueType[];
  rootDir: string;
  tsConfigFile?: string;
  workspaceNames?: string[];
}

export type KnipCliRunner = (options: KnipCliInvocation) => Promise<string>;

export interface KnipWorkspaceConfig {
  [key: string]: unknown;
  entry?: string | string[];
  ignoreDependencies?: string[];
  ignoreFiles?: string | string[];
  project?: string | string[];
}

export interface KnipConfig extends KnipWorkspaceConfig {
  $schema: string;
  ignoreWorkspaces?: string[];
  workspaces?: Record<string, KnipWorkspaceConfig>;
}

export interface CollectKnipSourceIssuesOptions {
  analysisGroups?: KnipSourceAnalysisGroup[];
  config: ResolvedLiminaConfig;
  configuredFieldsByOwner?: ReadonlyMap<
    PackageOwnerIdentity,
    KnipConfiguredFields
  >;
  ignoredKeys: Set<string>;
  includeFiles: boolean;
  knipRunner?: KnipCliRunner;
  knipWorkspacePackages?: WorkspacePackage[];
  ownerProjects: KnipOwnerProject[];
  rootKnipConfig?: LoadedRootKnipConfig | null;
  workspacePackages: WorkspacePackage[];
  workspaceContext: ValidatedWorkspaceContext;
}
