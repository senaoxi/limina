import type { ResolvedLiminaConfig } from '#config/runner';
import {
  type GovernanceCapabilityId,
  planCapabilitySubscriptions,
} from '../core/facts/subscription';
import { LiminaPreflightManager } from './manager';
import type { PreflightCapableOptions } from './types';

export function resolvePreflight(
  config: ResolvedLiminaConfig,
  options: PreflightCapableOptions = {},
  capability?: GovernanceCapabilityId,
): LiminaPreflightManager {
  return (
    options.preflight ??
    new LiminaPreflightManager({
      config,
      analysisCache: 'read-only',
      outputBuildTarget: options.outputBuildTarget,
      generatedGraphProvider: options.generatedGraphProvider,
      providers: options.providers,
      subscriptionPlan:
        capability === undefined || options.providers !== undefined
          ? undefined
          : planCapabilitySubscriptions([capability]),
    })
  );
}

export function disposeOwnedPreflight(
  preflight: LiminaPreflightManager,
  options: PreflightCapableOptions,
): void {
  if (options.preflight === undefined && options.providers === undefined)
    preflight.dispose();
}

export async function withPreflight<T>(
  config: ResolvedLiminaConfig,
  options: PreflightCapableOptions,
  capability: GovernanceCapabilityId | undefined,
  run: (preflight: LiminaPreflightManager) => Promise<T>,
): Promise<T> {
  const preflight = resolvePreflight(config, options, capability);
  try {
    return await run(preflight);
  } finally {
    disposeOwnedPreflight(preflight, options);
  }
}
