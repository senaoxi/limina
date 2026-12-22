import type { VueSemanticToolchain } from '#checkers';
import { residentAnalysis } from '#utils/resident-analysis';
import { createHash } from 'node:crypto';
import {
  type CompressedEvidencePage,
  compressEvidenceBytes,
  decodeEvidencePage,
} from './compressed-evidence-page';
import type { DiscoveryRecord } from './contracts';
import { type EpochInputReplay, EpochInputs } from './epoch-inputs';
import { serializeEvidence } from './evidence-encoding';
import { analysisHash } from './identity';
import type { NativeAnalysisCache } from './native-cache';
import { vueConfigProviderBinding } from './vue-toolchain-inputs';

export interface VueCandidateCache {
  readonly analysis: NativeAnalysisCache;
  readonly replay: EpochInputReplay;
}

interface WorkerEvidence {
  readonly stdout: string;
  readonly reads: DiscoveryRecord[];
  readonly overlay?: readonly [string, string][];
}

// Only the isolated compiler's observations are candidates. A hit still
// passes through the worker response decoder, host checks and member checks.
export function vueCandidateHistory(
  cache: VueCandidateCache | undefined,
  prepared: {
    toolchain: VueSemanticToolchain;
    payload: string;
    identityPayload?: string;
    overlay?: { files: ReadonlyMap<string, string>; namespace: string };
    cwd: string;
    executionEntry: string;
  },
  config: string,
):
  | {
      read(): string | undefined;
      retain(
        stdout: string,
        inputs: EpochInputs,
        files?: readonly string[],
      ): void;
    }
  | undefined {
  const resident = residentAnalysis();
  if (
    !resident ||
    !cache?.analysis.allowResidentReuse ||
    cache.analysis.configVersion === undefined ||
    cache.analysis.inputs.toolchainChanged
  )
    return undefined;
  const { analysis, replay } = cache;
  const binding = vueConfigProviderBinding(analysis, prepared.toolchain);
  if (binding === undefined || analysis.inputs.toolchainChanged)
    return undefined;
  const key = `vue-candidate:${analysisHash([analysis.identity, config])}`;
  const identity = analysisHash([
    analysis.configVersion,
    binding,
    prepared.cwd,
    prepared.executionEntry,
    createHash('sha256')
      .update(
        prepared.overlay?.namespace ??
          prepared.identityPayload ??
          prepared.payload,
      )
      .digest('hex'),
  ]);
  return {
    read(): string | undefined {
      const previous = resident.get<{
        identity: string;
        page: CompressedEvidencePage;
      }>(key);
      if (previous?.identity !== identity) return undefined;
      try {
        const { stdout, reads, overlay } = decodeEvidencePage<WorkerEvidence>(
          previous.page,
        );
        if (
          prepared.overlay &&
          !overlay?.every(
            ([file, digest]) =>
              analysisHash(prepared.overlay!.files.get(file)) === digest,
          )
        )
          return undefined;
        if (new EpochInputs().validateSynchronous(reads, replay)) return stdout;
      } catch {
        // Insufficient evidence requires a fresh isolated compiler.
      }
      return undefined;
    },
    retain(stdout: string, inputs: EpochInputs, files?: readonly string[]) {
      try {
        const reads = inputs.snapshot({ physicalOnly: true });
        if (
          !reads?.length ||
          reads.some(({ descriptor }) => descriptor.kind === 'glob')
        )
          return;
        const source = prepared.overlay;
        if (source && !files?.every((file) => source.files.has(file))) return;
        const overlay =
          source &&
          files?.map((file): [string, string] => [
            file,
            analysisHash(source.files.get(file)),
          ]);
        const page = compressEvidenceBytes(
          serializeEvidence({
            stdout,
            reads,
            overlay,
          } satisfies WorkerEvidence),
          undefined,
        );
        resident.retain(
          key,
          { identity, page },
          page.bytes.byteLength + 256,
          [],
          source ? 'projection' : 'index',
        );
      } catch {
        // Admission is optional. The current candidate has already been checked.
      }
    },
  };
}
