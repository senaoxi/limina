import type { ResolvedCheckerModuleName } from '#checkers';
import { normalizeAbsolutePath } from '#utils/path';
import type ts from 'typescript';
import { observedResolutionHost } from '../typescript-semantic/observed-resolution-host';
import {
  getResolutionOrigin,
  requiresReceipt,
  resolveModuleWithOrigin,
} from '../typescript-semantic/resolution-origin';
import type { SvelteSemanticProject } from './types';

function getVirtualSource(
  fileName: string,
  host: ts.ModuleResolutionHost,
): string | undefined {
  if (!fileName.endsWith('.d.svelte.ts')) return undefined;
  if (host.fileExists(fileName)) return undefined;
  const source = fileName.replace(/\.d\.svelte\.ts$/, '.svelte');
  return getExistingSource(source, host);
}

export function createSvelteResolutionHost(
  tsModule: typeof ts,
): ts.ModuleResolutionHost {
  const host = {
    ...observedResolutionHost(tsModule, tsModule.sys.getCurrentDirectory()),
    getCurrentDirectory: tsModule.sys.getCurrentDirectory,
  };
  return {
    ...host,
    fileExists: (fileName) =>
      getVirtualSource(fileName, host) !== undefined ||
      host.fileExists(fileName),
    readFile: (fileName) =>
      host.readFile(getVirtualSource(fileName, host) ?? fileName),
  };
}

function getMode(options: {
  literal: ts.StringLiteralLike;
  project: SvelteSemanticProject;
  sourceFile: ts.SourceFile;
  tsModule: typeof ts;
}): ts.ResolutionMode {
  // Svelte's explicit component extension has no ESM/CJS declaration variant.
  return options.literal.text.endsWith('.svelte')
    ? undefined
    : options.tsModule.getModeForUsageLocation(
        options.sourceFile,
        options.literal,
        options.project.options,
      );
}

export function createSvelteModuleTarget(
  resolved: ts.ResolvedModuleFull | undefined,
  tsModule: typeof ts,
): ResolvedCheckerModuleName | null {
  return resolved === undefined
    ? null
    : createResolvedTarget(resolved, tsModule);
}

function resolvedVirtualSource(
  resolved: ts.ResolvedModuleFull,
  tsModule: typeof ts,
): string | undefined {
  const file = resolved.resolvedFileName;
  return file.endsWith('.d.svelte.ts')
    ? getVirtualSource(file, observedResolutionHost(tsModule, file))
    : undefined;
}

function createResolvedTarget(
  resolved: ts.ResolvedModuleFull,
  tsModule: typeof ts,
): ResolvedCheckerModuleName {
  const source = resolvedVirtualSource(resolved, tsModule);
  return {
    isExternalLibraryImport: resolved.isExternalLibraryImport === true,
    resolvedBy: source === undefined ? 'typescript' : 'checker-source',
    resolutionOrigin: getResolutionOrigin(resolved),
    resolvedFileName: normalizeAbsolutePath(
      source ?? resolved.resolvedFileName,
    ),
  };
}

interface SvelteModuleOccurrence {
  literal: ts.StringLiteralLike;
  project: SvelteSemanticProject;
  redirectedReference?: ts.ResolvedProjectReference;
  host: ts.ModuleResolutionHost;
  cache: ts.ModuleResolutionCache;
  sourceFile: ts.SourceFile;
  tsModule: typeof ts;
}

function resolveOccurrence(
  options: SvelteModuleOccurrence,
  mode: ts.ResolutionMode,
) {
  return resolveModuleWithOrigin(
    options.tsModule,
    options.literal.text,
    options.sourceFile.fileName,
    options.project.options,
    options.host,
    options.cache,
    options.redirectedReference,
    mode,
  ).resolvedModule;
}

export function observeSvelteModuleOccurrence(
  options: SvelteModuleOccurrence,
): void {
  const { tsModule, literal, sourceFile, cache, project } = options;
  const mode = getMode(options);
  // The Program can select a different package condition or shadow declaration.
  const cached =
    !project.options.traceResolution &&
    options.redirectedReference === undefined
      ? tsModule.resolveModuleNameFromCache?.(
          literal.text,
          sourceFile.fileName,
          cache,
          mode,
        )
      : undefined;
  const resolved =
    cached !== undefined && !requiresReceipt(tsModule, cached.resolvedModule)
      ? cached.resolvedModule
      : resolveOccurrence(options, mode);
  if (resolved !== undefined) resolvedVirtualSource(resolved, tsModule);
}

export function resolveSvelteModuleOccurrence(
  options: SvelteModuleOccurrence,
): { resolutionMode: string; target: ResolvedCheckerModuleName | null } {
  const mode = getMode(options);
  const resolved = resolveOccurrence(options, mode);
  return {
    resolutionMode: String(mode),
    target: createSvelteModuleTarget(resolved, options.tsModule),
  };
}

function getExistingSource(
  source: string,
  host: ts.ModuleResolutionHost,
): string | undefined {
  if (host.fileExists(`${source}.d.ts`)) return undefined;
  return host.fileExists(source) ? source : undefined;
}
