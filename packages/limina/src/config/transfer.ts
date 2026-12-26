import { deserialize, serialize } from 'node:v8';
import type { ConfigModuleSnapshot } from '../core/analysis-cache/contracts';
import {
  bindEffectiveConfigVersion,
  effectiveConfigVersion,
} from './analysis-version';
import {
  bindConfigModuleSnapshot,
  markDaemonConfigSlice,
} from './input-observation';
import {
  captureInvocationData,
  invocationDataVersion,
} from './invocation-data';
import type { ResolvedLiminaConfig } from './root-types';
import { isSourceKnipEnabled } from './runtime';
import type { SourceKnipCheckConfig } from './source-types';

interface Transfer {
  data: ResolvedLiminaConfig;
  effectiveVersion: string;
  version: string;
  configHash?: string;
  configModules?: ConfigModuleSnapshot;
}

export interface TransferConfigOptions {
  readonly configHash?: string;
  readonly configModules?: ConfigModuleSnapshot;
  readonly effectiveVersion?: string;
}

function daemonKnipConfig(
  config: ResolvedLiminaConfig,
): boolean | SourceKnipCheckConfig {
  const knip = config.source?.knip;
  if (typeof knip !== 'object') return isSourceKnipEnabled(config);
  const dependencies = knip.root?.dependencies;
  const root = dependencies?.length ? { root: { dependencies } } : undefined;
  const workspaces = new Map<string, { dependencies: string[] }>();
  const entries = Object.entries(knip.workspaces ?? {});
  for (const [key, owner] of entries) {
    // Owner selection trims package names and the last declaration wins.
    const name = key.trim();
    if (owner.dependencies?.length)
      workspaces.set(name, { dependencies: owner.dependencies });
    else workspaces.delete(name);
  }
  return workspaces.size > 0
    ? { ...root, workspaces: Object.fromEntries(workspaces) }
    : (root ?? true);
}

/**
Extract the minimal pure-data configuration slice required by the daemon for
workspace validation, watching, and pure-memory graph derivation. Client-only
governance policies (`graph`, `proof`, `release`, `pipelines`, `concurrency`)
and executable `plugins` remain exclusively on the client.
*/
export function extractDaemonConfigSlice(
  config: ResolvedLiminaConfig,
): ResolvedLiminaConfig {
  const slice: ResolvedLiminaConfig = {
    configPath: config.configPath,
    governanceRoot: config.governanceRoot,
    rootDir: config.rootDir,
  };
  if (config.regions !== undefined) slice.regions = config.regions;
  if (config.cache === false) slice.cache = false;
  if (config.package !== undefined) slice.package = config.package;
  if (config.source !== undefined) {
    slice.source = { knip: daemonKnipConfig(config) };
  }
  return slice;
}

export function transferConfig(
  config: ResolvedLiminaConfig,
  options?: TransferConfigOptions,
): Buffer | undefined {
  const effectiveVersion =
    options?.effectiveVersion ?? effectiveConfigVersion(config);
  if (effectiveVersion === undefined) return undefined;
  const slice = extractDaemonConfigSlice(config);
  const version = invocationDataVersion(slice);
  if (version === undefined) return undefined;
  // V8 carries Maps, Sets, Buffers and undefined. Non-enumerable fields, opaque
  // configuration or other lossy shapes must execute in their original realm.
  const data = deserialize(serialize(slice)) as ResolvedLiminaConfig;
  if (invocationDataVersion(data) !== version) return undefined;
  const payload: Transfer = {
    data,
    effectiveVersion,
    version,
    ...(options?.configHash !== undefined && {
      configHash: options.configHash,
    }),
    ...(options?.configModules !== undefined && {
      configModules: options.configModules,
    }),
  };
  return serialize(payload);
}

export function receiveConfig(payload: Buffer): ResolvedLiminaConfig {
  const { data, effectiveVersion, version, configModules } = deserialize(
    payload,
  ) as Transfer;
  if (
    typeof version !== 'string' ||
    typeof effectiveVersion !== 'string' ||
    invocationDataVersion(data) !== version
  ) {
    throw new Error('Invalid configuration transfer.');
  }
  const captured = markDaemonConfigSlice(captureInvocationData(data));
  bindEffectiveConfigVersion(captured, effectiveVersion);
  if (configModules !== undefined) {
    bindConfigModuleSnapshot(captured, configModules);
  }
  return captured;
}
