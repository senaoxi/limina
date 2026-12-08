import { getResolvedCheckers } from '#checkers';
import { validateLiminaConfig } from '#config/schema';
import type {
  AutoCheckerConfig,
  CheckerConfigMode,
  ResolvedCheckerConfig,
} from './pipeline-checker-types';
import type { LiminaConfig } from './root-types';

function isSourceKnipConfig(value: unknown): boolean {
  return typeof value === 'object' && value !== null;
}

export function isSourceKnipEnabled(
  config: Pick<LiminaConfig, 'source'>,
): boolean {
  const knip = config.source?.knip;
  return knip === true || isSourceKnipConfig(knip);
}

export function getAutoCheckerConfig(
  checkers: CheckerConfigMode | undefined,
): AutoCheckerConfig {
  return checkers?.auto ?? {};
}

export { defineConfig } from './define';

function isResolvedConfig(config: LiminaConfig): boolean {
  return 'governanceRoot' in config && 'rootDir' in config;
}

function toUserConfig(config: LiminaConfig): LiminaConfig {
  if (!isResolvedConfig(config)) return config;
  const internalFields = new Set([
    'configPath',
    'rootDir',
    'governanceRoot',
    'virtualFiles',
  ]);
  const properties = Object.getOwnPropertyDescriptors(config);
  for (const key of internalFields) delete properties[key];
  const userConfig = Object.defineProperties({}, properties);
  return userConfig as LiminaConfig;
}

export function getActiveCheckers(
  config: LiminaConfig,
): ResolvedCheckerConfig[] {
  validateLiminaConfig(toUserConfig(config));
  return getResolvedCheckers(config);
}

export function normalizeConfig(value: unknown): LiminaConfig {
  const config = value as LiminaConfig;
  validateLiminaConfig(config);
  return config;
}
