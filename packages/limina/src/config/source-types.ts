export interface SourceKnipIgnoredDependencyConfig {
  dep: string;
  reason: string;
}

export interface SourceKnipIgnoredFileConfig {
  file: string;
  reason: string;
}

export interface SourceKnipEntryConfig {
  files: string[];
  reason: string;
}

export interface SourceKnipWorkspaceConfig {
  entry?: SourceKnipEntryConfig[];
  ignoreDependencies?: SourceKnipIgnoredDependencyConfig[];
  ignoreFiles?: SourceKnipIgnoredFileConfig[];
}

interface SourceKnipOptions {
  root?: SourceKnipWorkspaceConfig;
  workspaces?: Record<string, SourceKnipWorkspaceConfig>;
}

export type SourceKnipCheckConfig = SourceKnipOptions &
  (
    | { root: SourceKnipWorkspaceConfig }
    | { workspaces: Record<string, SourceKnipWorkspaceConfig> }
  );

export interface SourceImportAuthorityWorkspaceRootGrant {
  include?: string[];
  reason: string;
  workspaceRootDependencies: string[];
}

export interface SourceImportAuthorityConfig {
  allow: Record<string, SourceImportAuthorityWorkspaceRootGrant[]>;
}

export interface SourceRuleDependencyDenyEntry {
  /**
   * Package root (also matching subpaths and resolved target package names),
   * `package.json#imports` pattern (such as `#internal/*`), or Node.js built-in
   * (such as `fs`, `node:fs`, or `node:*`).
   */
  dep: string;
  reason: string;
}

export interface SourceRule {
  from: string | string[];
  deny: SourceRuleDependencyDenyEntry[];
}

interface SourceCheckOptions {
  forbidCrossPackageRelativeImports?: boolean;
  importAuthority?: SourceImportAuthorityConfig;
  knip?: boolean | SourceKnipCheckConfig;
  rules?: SourceRule[];
  runtimeModules?: string[];
}

export type SourceCheckConfig = SourceCheckOptions &
  (
    | { forbidCrossPackageRelativeImports: boolean }
    | { importAuthority: SourceImportAuthorityConfig }
    | { knip: boolean | SourceKnipCheckConfig }
    | { rules: SourceRule[] }
    | { runtimeModules: string[] }
  );

export interface SourceBoundaryConfig {
  exclude?: string[];
  include?: string[];
}
