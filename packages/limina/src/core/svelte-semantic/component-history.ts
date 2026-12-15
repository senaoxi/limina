import { digestAnalysisTool } from '#utils/file-digest';
import { pathBindingHash } from '#utils/path-binding';
import { residentAnalysis } from '#utils/resident-analysis';
import { canReuseConfigProjection } from '../../checker/project-base';
import {
  type CompressedEvidencePage,
  compressEvidenceBytes,
  decodeEvidencePage,
} from '../analysis-cache/compressed-evidence-page';
import type { DiscoveryRecord } from '../analysis-cache/contracts';
import { EpochInputReplay, EpochInputs } from '../analysis-cache/epoch-inputs';
import { serializeEvidence } from '../analysis-cache/evidence-encoding';
import { analysisHash } from '../analysis-cache/identity';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import type { FrameworkCompilerRequest } from '../framework-semantic/compiler-requests';
import type { FrameworkSemanticDependencyPreparation } from '../framework-semantic/contracts';
import { nativeHostContract } from '../typescript-semantic/compiler-path-key';
import {
  areVirtualResolutionInputsCurrent,
  VirtualResolutionInputs,
} from '../typescript-semantic/virtual-resolution-host';
import type { SvelteSemanticToolchain } from './toolchain';
import type { SvelteSemanticProject } from './types';

export interface ComponentScope {
  analysis: NativeAnalysisCache;
  boundary: string;
}

export interface PreparedFile {
  preparation: FrameworkSemanticDependencyPreparation;
  reads: EpochInputs;
  sourceText: string;
}

// Only the compiler's actual import record and resolution are needed to
// recompute source associations. ASTs and the Program stay in the request.
export type SvelteNativeImport = Pick<
  FrameworkCompilerRequest,
  'record' | 'raw'
>;

interface ComponentEvidence {
  native?: SvelteNativeImport[];
  overlayReads?: VirtualResolutionInputs;
  files: Map<string, Omit<PreparedFile, 'reads'>>;
  records: DiscoveryRecord[];
}

interface RestoredComponents {
  files: Map<string, PreparedFile>;
  native?: SvelteNativeImport[];
  reads: EpochInputs;
}

export interface ComponentHistory {
  restore(): RestoredComponents | undefined;
  captureNative(native: FrameworkCompilerRequest[], reads: EpochInputs): void;
  overlayReads?: VirtualResolutionInputs;
  capture(key: string, file: PreparedFile): void;
  invalidate(): void;
}

// A component can resolve a sibling through its generated script. Reopen
// only a complete set from one Program, including every peer's source reads.
export function componentHistory(
  scope: ComponentScope,
  project: SvelteSemanticProject,
  toolchain: SvelteSemanticToolchain,
  projectIdentity: string,
  keys: readonly string[],
  purpose: 'source' | 'consumer' = 'source',
): ComponentHistory | undefined {
  const isConsumer = purpose === 'consumer';
  const cache = residentAnalysis();
  if (
    !cache ||
    !scope.analysis.allowResidentReuse ||
    !scope.analysis.configVersion ||
    scope.analysis.inputs.toolchainChanged ||
    !canReuseConfigProjection(toolchain.tsModule) ||
    (!isConsumer && project.virtualFiles?.size) ||
    (isConsumer &&
      (!project.virtualFiles?.size ||
        project.fileNames.some((file) => project.virtualFiles!.has(file)))) ||
    project.options.traceResolution
  )
    return undefined;
  const slot = `svelte-components:${analysisHash([
    scope.analysis.identity,
    project.configPath,
    project.packageRootDir,
    project.resolverConfigPath,
    // Provisional and final check configurations can differ in one invocation.
    isConsumer && project.virtualFiles?.get(project.resolverConfigPath),
  ])}`;
  let identity: string;
  try {
    identity = analysisHash([
      scope.analysis.configVersion,
      scope.boundary,
      projectIdentity,
      project.extensions,
      keys,
      nativeHostContract(toolchain.tsModule),
      toolchain.compilerVersion,
      toolchain.transformVersion,
      toolchain.typeScriptVersion,
      [
        toolchain.compilerPath,
        toolchain.transformPath,
        toolchain.typeScriptPath,
      ].map((file) => [
        file,
        pathBindingHash(file, analysisHash),
        digestAnalysisTool(file).hash,
      ]),
    ]);
  } catch {
    return undefined;
  }
  const group = new Map<string, Omit<PreparedFile, 'reads'>>();
  const required = new Set(keys);
  const inputs = new EpochInputs();
  let isComplete = true;
  let native: SvelteNativeImport[] | undefined;
  const overlayReads = isConsumer ? new VirtualResolutionInputs() : undefined;
  function retain(): void {
    if (!isComplete || group.size !== required.size || (isConsumer && !native))
      return;
    const records = inputs.snapshot();
    if (!records?.length) return;
    const page = compressEvidenceBytes(
      serializeEvidence({
        files: group,
        records,
        native,
        overlayReads,
      } satisfies ComponentEvidence),
      undefined,
    );
    cache!.retain(
      slot,
      { identity, page },
      page.bytes.byteLength + 256,
      [],
      'index',
    );
    isComplete = false;
    group.clear();
  }
  return {
    overlayReads,
    captureNative(requests, reads) {
      try {
        inputs.append(reads);
        native = requests.map(({ record, raw }) => ({
          record,
          raw: raw && { resolvedModule: raw.resolvedModule },
        }));
        retain();
      } catch {
        isComplete = false;
      }
    },
    invalidate() {
      isComplete = false;
    },
    restore(): RestoredComponents | undefined {
      const prior = cache.get<{
        identity: string;
        page: CompressedEvidencePage;
      }>(slot);
      if (prior?.identity !== identity) return undefined;
      try {
        const { files, records, native, overlayReads } =
          decodeEvidencePage<ComponentEvidence>(prior.page);
        if (
          isConsumer &&
          (!native ||
            !overlayReads ||
            !project.virtualFiles ||
            !areVirtualResolutionInputsCurrent(
              overlayReads,
              project.virtualFiles,
            ))
        )
          return undefined;
        const reads = new EpochInputs();
        if (
          !reads.validateSynchronous(
            records,
            new EpochInputReplay({ strictConfigContents: true }),
          )
        )
          return undefined;
        const result = new Map<string, PreparedFile>();
        for (const key of keys) {
          const file = files.get(key);
          if (!file) return undefined;
          result.set(key, { ...file, reads });
        }
        return { files: result, reads, native };
      } catch {
        return undefined;
      }
    },
    capture(key, file) {
      if (
        !isComplete ||
        file.preparation.kind !== 'supported' ||
        !required.has(key)
      )
        return;
      try {
        inputs.append(file.reads);
        group.set(key, {
          sourceText: file.sourceText,
          preparation: file.preparation,
        });
        retain();
      } catch {
        isComplete = false;
      }
    },
  };
}
