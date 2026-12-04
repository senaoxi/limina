import type { CheckerPreset } from '#config/runner';
import { compareCodeUnits, uniqueValues } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import { statSync } from 'node:fs';
import {
  hashVirtualFiles,
  readVirtualFileDigest,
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
): string | undefined {
  return virtualFiles === undefined
    ? undefined
    : hashVirtualFiles(
        virtualFiles,
        virtualFiles.keys().toArray().sort(compareCodeUnits),
      );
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

export function createParsedProjectConfigCacheKey(options: {
  allowNoInputDiagnostics?: boolean;
  checkerPresets: CheckerPreset[];
  configPath: string;
  extensions: string[];
  generation: number;
  projectRootDir: string;
  virtualFiles?: ReadonlyMap<string, string>;
  vueSemanticIdentity?: CheckerProjectParseContext['vueSemanticIdentity'];
}): string {
  const configPath = normalizeAbsolutePath(options.configPath);
  const configDigest = readVirtualFileDigest(options.virtualFiles, configPath);
  const identity =
    configDigest === undefined
      ? getConfigIdentity({
          configPath: options.configPath,
          virtualContent: options.virtualFiles?.get(configPath),
        })
      : undefined;
  return JSON.stringify({
    allowNoInputDiagnostics: options.allowNoInputDiagnostics,
    checkerPresets: options.checkerPresets,
    configPath,
    configSize: identity?.size,
    configTime: identity?.time,
    configDigest,
    extensions: normalizeExtensions(options.extensions),
    generation: options.generation,
    projectRootDir: normalizeAbsolutePath(options.projectRootDir),
    virtualFilesIdentity: createVirtualFilesIdentity(options.virtualFiles),
    vueSemanticIdentity: options.vueSemanticIdentity?.id,
  });
}
