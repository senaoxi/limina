import type { ResolvedGovernanceRoot } from '#utils/workspace-root';
import type { ExecutionConfig } from '../execution/config';
import type { GraphConfig, ProofConfig } from './graph-proof-types';
import type { PackageConfig } from './package-types';
import type { CheckerConfigMode, PipelineStep } from './pipeline-checker-types';
import type { ReleaseConfig } from './release-types';
import type { SourceBoundaryConfig, SourceCheckConfig } from './source-types';

export type RegionExcludeKind =
  | 'package-scope'
  | 'workspace-package'
  | 'tsconfig';

export interface RegionExcludeConfig {
  include: string[];
  kind: RegionExcludeKind;
  reason: string;
}

export interface RegionScopeConfig {
  exclude?: RegionExcludeConfig[];
  extendNestedPackageScopes?: boolean;
}

export interface CacheOptions {
  /**
  Exact file inputs outside module loading, relative to the config file.
  */
  dependencies: string[];
}

export interface RegionsConfig {
  /**
  Select workspace packages, nested package boundaries and project configs.
  */
  scope?: RegionScopeConfig;
  /**
  Select source files that require coverage inside active regions.
  */
  source?: SourceBoundaryConfig;
  /**
  Select checker entries and assign ownership.
  */
  checkers?: CheckerConfigMode;
}

export interface LiminaConfig {
  regions?: RegionsConfig;
  /**
  Additional graph rules; graph:check also runs when this domain is omitted.
  */
  graph?: GraphConfig;
  /**
  Source policies and optional Knip analysis; base source:check runs by default.
  */
  source?: SourceCheckConfig;
  /**
  Coverage exceptions; omitted proof or allowlist: [] grants no exceptions.
  */
  proof?: ProofConfig;
  package?: PackageConfig;
  release?: ReleaseConfig;
  pipelines?: Record<string, PipelineStep[]>;
  concurrency?: ExecutionConfig;
  /**
  Persistent analysis caching defaults to enabled; checker caches are separate.
  */
  cache?: boolean | CacheOptions;
}

export type LiminaCommand =
  | 'check'
  | 'graph'
  | 'package'
  | 'proof'
  | 'release'
  | 'source'
  | (string & {});

export interface LiminaConfigEnvironment {
  command: LiminaCommand;
  mode: string;
}

export type LiminaConfigFunctionObject = (
  environment: LiminaConfigEnvironment,
) => LiminaConfig;
export type LiminaConfigFunctionPromise = (
  environment: LiminaConfigEnvironment,
) => Promise<LiminaConfig>;
export type LiminaConfigFunction = (
  environment: LiminaConfigEnvironment,
) => LiminaConfig | Promise<LiminaConfig>;

export type LiminaConfigExport =
  | LiminaConfig
  | Promise<LiminaConfig>
  | LiminaConfigFunctionObject
  | LiminaConfigFunctionPromise
  | LiminaConfigFunction;

/**
Input readers can also consume defaults without a loaded module.
*/
export interface ResolvedLiminaInputs extends LiminaConfig {
  /**
  Internal, generation-local config input. Never serialized as user configuration.
  */
  virtualFiles?: ReadonlyMap<string, string>;
  configPath?: string;
  governanceRoot: ResolvedGovernanceRoot;
  /**
  Compatibility projection of governanceRoot.rootDir.
  */
  rootDir: string;
}

export interface ResolvedLiminaConfig extends ResolvedLiminaInputs {
  configPath: string;
}

export type LiminaConfigLoader = 'native' | 'tsx';

export interface LoadConfigOptions {
  command?: LiminaCommand;
  configLoader?: LiminaConfigLoader;
  configPath?: string;
  cwd?: string;
  mode?: string;
}
