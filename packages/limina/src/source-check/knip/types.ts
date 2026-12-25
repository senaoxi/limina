import type { ResolvedLiminaConfig } from '#config/runner';
import type { WorkspacePackage } from '#core/workspace/actions';
import type { PackageOwnerIdentity } from '../../core/workspace/owner-identity';
import type { ValidatedWorkspaceContext } from '../../core/workspace/validated-context';
import type { KnipConfiguredFields, LoadedRootKnipConfig } from './root-config';
import type { OwnerSourceModuleSet } from './unused/types';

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
  // Exact workspace-relative members. Custom project globs stay in knip.json.
  projectFiles: string[];
}

export interface KnipSourceIssues {
  unusedSourceFiles: KnipUnusedSourceFileIssue[];
  unusedWorkspaceDependencies: KnipUnusedWorkspaceDependencyIssue[];
}

export interface KnipSourceAnalysisGroup {
  tsConfigFile?: string;
  references?: readonly string[];
  workspaceNames: string[];
}

export type KnipSourceIssueType = 'dependencies' | 'files';

export interface KnipCliInvocation {
  cacheLocation?: string;
  coverageReporter?: string;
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
  cacheLocation?: string;
  packageConfig?: KnipConfig;
  modules?: readonly OwnerSourceModuleSet[];
  onCoverage?: (plugins: readonly string[]) => void;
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
