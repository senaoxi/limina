import { normalizeAbsolutePath } from '#utils/path';
import ts from 'typescript';
import type { NativeRequest } from '../../domain/analysis/native-evidence';
import { DeclarationObservationUnavailable } from '../declaration-governance/candidate';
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
          requiresJsonMembership,
        });
      }
      if (entries.length > 0) inputs.set(context.inputs.config, entries);
    }
  }
  return inputs;
}

interface ProjectionValidationInput {
  generatedConfig: string;
  parsed: ts.ParsedCommandLine;
  files: ReadonlyMap<string, string>;
  requests: readonly ModuleProjectionInput[];
}

export function validateModuleProjection(
  input: ProjectionValidationInput,
): void {
  const host = withVirtualResolutionFiles(
    observedResolutionHost(ts, input.generatedConfig),
    input.files,
  );
  validateJsonInputMembership(
    input.requests.flatMap((entry) =>
      entry.requiresJsonMembership && entry.target !== null
        ? [entry.target]
        : [],
    ),
    input.parsed.fileNames,
    input.generatedConfig,
  );
  const resolutions = new Map<string, ts.ResolvedModuleFull | null>();
  for (const entry of input.requests) {
    if (entry.channel !== 'module') continue;
    const { file, specifier } = entry;
    const mode = resolutionMode(entry);
    // The locked inventory already enforces the declaration frontier. A
    // consumer-retained declaration need not be a parsed root; do not drop its
    // requests or expand a delegated provider's private closure here.
    const key = JSON.stringify([file, specifier, mode ?? null]);
    let resolved = resolutions.get(key);
    if (resolved === undefined) {
      resolved =
        ts.resolveModuleName(
          specifier,
          file,
          input.parsed.options,
          host,
          undefined,
          undefined,
          mode,
        ).resolvedModule ?? null;
      resolutions.set(key, resolved);
    }
    // Projection uses the same semantic authority as source observation.
    // A preserved miss remains the execution Checker's diagnostic; another
    // compiler's versioned selection cannot change this graph's evidence.
    if (resolved === null && entry.target === null) continue;
    if (
      resolved === null ||
      normalizeAbsolutePath(resolved.resolvedFileName) !== entry.target ||
      Boolean(resolved.isExternalLibraryImport) !== entry.external
    )
      throw new DeclarationObservationUnavailable(
        `Generated module resolution changes a compiler request: ${input.generatedConfig}\n  ${file}: ${specifier}\n  source: ${entry.target ?? 'unresolved'}\n  generated: ${resolved?.resolvedFileName ?? 'unresolved'}. Preserve the source package mapping before generating references.`,
      );
  }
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
