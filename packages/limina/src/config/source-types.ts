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

export interface SourceKnipCacheOptions {
  /**
  Exact Knip cache inputs, relative to this package's directory.
  */
  dependencies: string[];
}

export interface SourceKnipWorkspaceConfig {
  /**
  Per-package Knip cache policy. Defaults to true, respecting Limina's cache setting.
  */
  cache?: boolean | SourceKnipCacheOptions;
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
  /**
  Defaults to true with Knip. Explicit false conflicts with enabled Knip.
  */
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
