import type { CheckerPreset } from '#config/runner';
import { compareCodeUnits, uniqueValues } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import { statSync } from 'node:fs';
import {
  readVirtualFileDigest,
  type VirtualFileHashCache,
} from '../domain/artifacts/virtual-files';
import { normalizeExtensions } from './extensions';
import type { CheckerProjectParseContext } from './types';

function uniqueSortedPresets(
  presets: readonly CheckerPreset[],
): CheckerPreset[] {
  return uniqueValues([...presets]).sort(compareCodeUnits);
}

export function resolveContextCheckerPresets(
  context: CheckerProjectParseContext,
): CheckerPreset[] {
  return context.checkerPresets.length > 0
    ? uniqueSortedPresets(context.checkerPresets)
    : ['tsc'];
}

function createVirtualFilesIdentity(
  virtualFiles: ReadonlyMap<string, string> | undefined,
  cache: VirtualFileHashCache,
): string | undefined {
  if (virtualFiles === undefined) return undefined;
  const paths = virtualFiles.keys().toArray().sort(compareCodeUnits);
  return cache.hash(virtualFiles, paths);
}

function getConfigIdentity(options: {
  configPath: string;
  virtualContent: string | undefined;
}): { size: number; time: number | string } {
  if (options.virtualContent !== undefined) {
    return {
      size: options.virtualContent.length,
      time: options.virtualContent,
    };
  }
  const stats = statSync(options.configPath);
  return { size: stats.size, time: stats.mtimeMs };
}

export function readRootConfigIdentity(options: {
  configPath: string;
  virtualFiles?: ReadonlyMap<string, string>;
}): {
  configPath: string;
  configSize: number | undefined;
  configTime: number | string | undefined;
  configDigest: string | undefined;
} {
  const configPath = normalizeAbsolutePath(options.configPath);
  const configDigest = readVirtualFileDigest(options.virtualFiles, configPath);
  const identity =
    configDigest === undefined
      ? getConfigIdentity({
          configPath: options.configPath,
          virtualContent: options.virtualFiles?.get(configPath),
        })
      : undefined;
  return {
    configPath,
    configSize: identity?.size,
    configTime: identity?.time,
    configDigest,
  };
}

export function createParsedProjectConfigCacheKey(
  options: {
    allowNoInputDiagnostics?: boolean;
    checkerPresets: CheckerPreset[];
    configPath: string;
    extensions: string[];
    generation: number;
    projectRootDir: string;
    virtualFiles?: ReadonlyMap<string, string>;
    vueSemanticIdentity?: CheckerProjectParseContext['vueSemanticIdentity'];
  },
  virtualFileHashes: VirtualFileHashCache,
): string {
  const root = readRootConfigIdentity(options);
  return JSON.stringify({
    allowNoInputDiagnostics: options.allowNoInputDiagnostics,
    checkerPresets: options.checkerPresets,
    ...root,
    extensions: normalizeExtensions(options.extensions),
    generation: options.generation,
    projectRootDir: normalizeAbsolutePath(options.projectRootDir),
    virtualFilesIdentity: createVirtualFilesIdentity(
      options.virtualFiles,
      virtualFileHashes,
    ),
    vueSemanticIdentity: options.vueSemanticIdentity?.id,
  });
}
