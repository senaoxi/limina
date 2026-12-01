import { normalizeAbsolutePath } from '#utils/path';
import ts from 'typescript';
import { currentProfile } from '../../application/analysis/observability';
import type { NativeRequest } from '../../domain/analysis/native-evidence';
import { readAnalysisRecord } from '../analysis-cache/analysis-record-origin';
import type {
  ModuleProjectionRecord,
  ModuleProjectionResolution,
} from '../analysis-cache/contracts';
import { EpochInputReplay, EpochInputs } from '../analysis-cache/epoch-inputs';
import { analysisHash } from '../analysis-cache/identity';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import {
  type CacheOrigin,
  recordCacheHit,
  recordCacheMiss,
} from '../analysis-cache/profile-decisions';
import { DeclarationObservationUnavailable } from '../declaration-governance/candidate';
import { configInputIdentity } from '../tsconfig/input-identity';
import { effectiveCompilerOptions } from '../typescript-semantic/compiler-options';
import { observedResolutionHost } from '../typescript-semantic/observed-resolution-host';
import { withVirtualResolutionFiles } from '../typescript-semantic/virtual-resolution-host';
import {
  jsonMembershipInputs,
  validateJsonInputMembership,
} from './json-input-membership';
import {
  nativeAnalysisContexts,
  readNativeAnalysisSnapshot,
} from './native-analysis-payload';
import type { DependencyAnalysisResult } from './types';

interface ModuleProjectionInput {
  file: string;
  channel: NativeRequest['channel'];
  specifier: string;
  resolutionMode: string | null;
  target: string | null;
  external: boolean | null;
  compilerVersion: string;
  compilerImplementation: string;
  toolchain: string;
  requiresJsonMembership: boolean;
}

/** Only actual locked requests supply the expected selection. These probes
 * validate configuration relocation; they create no source facts or edges. */
export function moduleProjectionInputs(
  analysis: DependencyAnalysisResult,
): Map<string, ModuleProjectionInput[]> {
  const inputs = new Map<string, ModuleProjectionInput[]>();
  const evidence = analysis.nativeEvidence ?? [];
  const inactive = new Set(analysis.inactiveDeclarationRequests);
  for (const entry of evidence) {
    for (const context of nativeAnalysisContexts(entry)) {
      if (
        context.authority.phase !== 'locked' ||
        context.authority.family !== 'typescript' ||
        context.inputs.config !== context.inputs.sourceConfig
      )
        continue;
      const snapshot = readNativeAnalysisSnapshot(entry);
      const entries = inputs.get(context.inputs.config) ?? [];
      const jsonInputs = jsonMembershipInputs(snapshot, context.id);
      const resolutionByRequestId = new Map(
        snapshot.resolutions.map((item) => [item.requestId, item]),
      );
      for (const request of snapshot.requests) {
        if (
          inactive.has(request.id) ||
          request.consumerContextId !== context.id ||
          !['module', 'path-directive'].includes(request.channel) ||
          request.sourceFile === null
        )
          continue;
        const resolution = resolutionByRequestId.get(request.id);
        if (
          resolution?.state !== 'unresolved' &&
          (resolution?.state !== 'resolved' || resolution.target === null)
        )
          continue;
        const requiresJsonMembership = jsonInputs.has(request.id);
        if (!requiresJsonMembership && request.channel === 'path-directive')
          continue;
        entries.push({
          file: request.sourceFile.lexicalPath,
          channel: request.channel,
          specifier: request.specifier,
          resolutionMode: request.resolutionMode,
          target: resolution.target?.lexicalPath ?? null,
          external: resolution.externalLibrary,
          compilerVersion: context.inputs.typescriptVersion,
          compilerImplementation: context.inputs.typescriptImplementation,
          toolchain: context.inputs.toolchain,
          requiresJsonMembership,
        });
      }
      if (entries.length > 0) inputs.set(context.inputs.config, entries);
    }
  }
  return inputs;
}

interface ProjectionValidationInput {
  sourceConfig: string;
  generatedConfig: string;
  parsed: ts.ParsedCommandLine;
  files: ReadonlyMap<string, string>;
  requests: readonly ModuleProjectionInput[];
  cache?: ModuleProjectionCache;
}

export interface ModuleProjectionCache {
  analysis: NativeAnalysisCache;
  files: ReadonlyMap<string, string>;
  overlayIdentity: string | undefined;
  replay: EpochInputReplay;
}

export function createModuleProjectionCache(
  analysis: NativeAnalysisCache | undefined,
  files: ReadonlyMap<string, string>,
): ModuleProjectionCache | undefined {
  if (analysis === undefined) return undefined;
  return {
    analysis,
    files,
    overlayIdentity: configInputIdentity(files),
    replay: new EpochInputReplay({ strictConfigContents: true }),
  };
}

interface ProjectionProbe {
  file: string;
  specifier: string;
  mode: ts.ResolutionMode;
  uses: ModuleProjectionInput[];
}

export function validateModuleProjection(
  input: ProjectionValidationInput,
): { reads: EpochInputs; stagedFiles: readonly string[] } | undefined {
  validateJsonInputMembership(
    input.requests.flatMap((entry) =>
      entry.requiresJsonMembership && entry.target !== null
        ? [entry.target]
        : [],
    ),
    input.parsed.fileNames,
    input.generatedConfig,
  );
  const probes = projectionProbes(input.requests);
  if (probes.length === 0) return undefined;
  const cache = input.cache?.files === input.files ? input.cache : undefined;
  const identity =
    cache === undefined ? undefined : projectionIdentity(input, probes, cache);
  const restored =
    identity === undefined || cache === undefined
      ? undefined
      : restoreProjection(input, cache, identity, probes.length);
  const reads = restored?.reads ?? new EpochInputs();
  const resolutions =
    restored?.record.resolutions ?? resolveProbes(input, probes, reads);
  for (const [index, probe] of probes.entries())
    for (const entry of probe.uses)
      validateSelection(input.generatedConfig, entry, resolutions[index]!);
  const stagedFiles = restored?.record.stagedFiles ?? reads.stagedFiles();
  if (restored !== undefined && cache !== undefined) {
    cache.analysis.moduleProjections[input.generatedConfig] = restored.record;
    recordCacheHit(
      'generated-module-projection',
      restored.origin,
      input.generatedConfig,
    );
  } else if (identity !== undefined && cache !== undefined) {
    const physical = reads.snapshot({ physicalOnly: true });
    if (physical !== undefined)
      cache.analysis.moduleProjections[input.generatedConfig] = {
        sourceConfig: input.sourceConfig,
        identity,
        resolutions,
        reads: physical,
        stagedFiles,
      };
  }
  reads.publish();
  reads.compact();
  return { reads, stagedFiles };
}

function projectionProbes(
  requests: readonly ModuleProjectionInput[],
): ProjectionProbe[] {
  const probes = new Map<string, ProjectionProbe>();
  for (const entry of requests) {
    if (entry.channel !== 'module') continue;
    const { file, specifier } = entry;
    const mode = resolutionMode(entry);
    const key = JSON.stringify([file, specifier, mode ?? null]);
    const existing = probes.get(key);
    if (existing === undefined)
      probes.set(key, { file, specifier, mode, uses: [entry] });
    else existing.uses.push(entry);
  }
  return probes.values().toArray();
}

function projectionIdentity(
  input: ProjectionValidationInput,
  probes: readonly ProjectionProbe[],
  cache: ModuleProjectionCache,
): string {
  return analysisHash([
    'generated-module-projection-v1',
    ts.version,
    ts.sys.useCaseSensitiveFileNames,
    input.sourceConfig,
    input.generatedConfig,
    input.parsed.fileNames,
    effectiveCompilerOptions(input.parsed.options),
    input.parsed.projectReferences ?? [],
    cache.overlayIdentity,
    [
      ...new Set(
        input.requests.map((entry) =>
          JSON.stringify([entry.compilerImplementation, entry.toolchain]),
        ),
      ),
    ],
    probes.map(({ file, specifier, mode }) => [file, specifier, mode ?? null]),
  ]);
}

function restoreProjection(
  input: ProjectionValidationInput,
  cache: ModuleProjectionCache,
  identity: string,
  count: number,
):
  | { record: ModuleProjectionRecord; reads: EpochInputs; origin: CacheOrigin }
  | undefined {
  const { analysis, replay } = cache;
  const file = input.generatedConfig;
  const current = analysis.moduleProjections[file];
  const previous =
    current ?? readAnalysisRecord(analysis.previous?.moduleProjections, file);
  if (previous === undefined) {
    recordCacheMiss(
      'generated-module-projection',
      'module-projection-record-absent',
      { file, absent: true },
    );
    return undefined;
  }
  if (
    previous.identity !== identity ||
    previous.sourceConfig !== input.sourceConfig ||
    previous.resolutions.length !== count ||
    previous.stagedFiles.some((path) => !input.files.has(path))
  ) {
    recordCacheMiss(
      'generated-module-projection',
      'module-projection-identity-changed',
      { file },
    );
    return undefined;
  }
  const reads = new EpochInputs();
  if (!reads.validateSynchronous(previous.reads, replay)) {
    recordCacheMiss(
      'generated-module-projection',
      'module-projection-input-changed',
      { file },
    );
    return undefined;
  }
  return {
    record: previous,
    reads,
    origin:
      current === undefined ? analysis.previousOrigin : 'invocation-memory',
  };
}

function resolveProbes(
  input: ProjectionValidationInput,
  probes: readonly ProjectionProbe[],
  reads: EpochInputs,
): ModuleProjectionResolution[] {
  const host = withVirtualResolutionFiles(
    observedResolutionHost(ts, input.generatedConfig),
    input.files,
    [],
    { observeStaged: true },
  );
  const resolutions = reads.run(() =>
    probes.map(({ file, specifier, mode }) => {
      const resolved = ts.resolveModuleName(
        specifier,
        file,
        input.parsed.options,
        host,
        undefined,
        undefined,
        mode,
      ).resolvedModule;
      return resolved === undefined
        ? null
        : {
            target: resolved.resolvedFileName,
            external: Boolean(resolved.isExternalLibraryImport),
          };
    }),
  );
  const profile = currentProfile();
  profile?.metric(
    'cache.generated-module-projection.resolve.calls',
    profile.currentScope,
    'calls',
    probes.length,
  );
  return resolutions;
}

function validateSelection(
  generatedConfig: string,
  entry: ModuleProjectionInput,
  resolved: ModuleProjectionResolution,
): void {
  if (resolved === null && entry.target === null) return;
  if (
    resolved === null ||
    normalizeAbsolutePath(resolved.target) !== entry.target ||
    resolved.external !== entry.external
  )
    throw new DeclarationObservationUnavailable(
      `Generated module resolution changes a compiler request: ${generatedConfig}\n  ${entry.file}: ${entry.specifier}\n  source: ${entry.target ?? 'unresolved'}\n  generated: ${resolved?.target ?? 'unresolved'}. Preserve the source package mapping before generating references.`,
    );
}

function resolutionMode(entry: ModuleProjectionInput): ts.ResolutionMode {
  if (entry.compilerVersion !== ts.version)
    throw new DeclarationObservationUnavailable(
      'Compiler request projection identity changed.',
    );
  const mode = entry.resolutionMode;
  if (mode === null) return undefined;
  if (mode === String(ts.ModuleKind.CommonJS)) return ts.ModuleKind.CommonJS;
  if (mode === String(ts.ModuleKind.ESNext)) return ts.ModuleKind.ESNext;
  throw new DeclarationObservationUnavailable(
    `Unqualified request resolution mode: ${mode}`,
  );
}
