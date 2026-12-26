import { analysisHash } from '#utils/analysis-hash';
import { residentAnalysis } from '#utils/resident-analysis';
import { workflowMode } from '#utils/workflow-mode';
import { currentProfile } from '../../application/analysis/observability';
import {
  type CompressedEvidencePage,
  compressEvidenceBytes,
  decodeEvidencePage,
} from './compressed-evidence-page';
import { serializeEvidence } from './evidence-encoding';
import type { NativeAnalysisCache } from './native-cache';
import { detachResidentData } from './resident-data';

type ProjectionEntry<T> = { version: string } & (
  | { data: T; page?: never }
  | { page: CompressedEvidencePage; data?: never }
);

type Projection =
  | 'project-dependencies'
  | 'native-dependencies'
  | 'checker-promotion'
  | 'checker-component'
  | 'producer-references';

export function canProject(
  analysis?: NativeAnalysisCache,
): analysis is NativeAnalysisCache {
  return (
    analysis?.allowResidentReuse === true &&
    analysis.configVersion !== undefined &&
    !analysis.inputs.toolchainChanged &&
    workflowMode() === 'active' &&
    residentAnalysis() !== undefined
  );
}

// The version describes the inputs of a pure projection. The page owns its
// bytes, never a request's spool, bindings, execution receipt or compiler.
export function residentProjection<T>(
  analysis: NativeAnalysisCache,
  kind: Projection,
  project: string,
) {
  const resident = residentAnalysis()!;
  const key = `projection:${analysisHash([
    analysis.identity,
    analysis.configVersion,
    kind,
    project,
  ])}`;
  return {
    borrow(version: string): T | undefined {
      return analysis.inputs.toolchainChanged
        ? undefined
        : resident.borrow<ProjectionEntry<T>>(
            key,
            (entry) => entry.version === version && entry.page === undefined,
          )?.data;
    },
    read(version: string): T | undefined {
      const entry = resident.get<ProjectionEntry<T>>(key);
      if (
        entry?.version !== version ||
        !entry.page ||
        analysis.inputs.toolchainChanged
      )
        return undefined;
      try {
        return decodeEvidencePage<T>(entry.page);
      } catch {
        return undefined;
      }
    },
    hit(): void {
      const profile = currentProfile();
      profile?.metric(
        `daemon.${kind}.reused`,
        ['project', profile.project(project)],
        'calls',
        1,
      );
    },
    retain(
      version: string,
      value: T,
      prepare?: 'immutable' | ((copy: T) => void),
    ): void {
      if (analysis.inputs.toolchainChanged) return;
      // Keep one representation per project. Only explicitly shareable
      // projections can replace a private decoded page with frozen data.
      if (prepare) {
        const owned = detachResidentData(value, true);
        if (owned) {
          try {
            if (prepare !== 'immutable') prepare(owned.data);
            resident.retain(
              key,
              { version, data: owned.data },
              owned.bytes + 256,
              [],
              'projection',
            );
            return;
          } catch {
            // A failed restoration can still fall back to the original page.
          }
        }
      }
      if (prepare === 'immutable') return;
      try {
        const page = compressEvidenceBytes(serializeEvidence(value), undefined);
        resident.retain(
          key,
          { version, page },
          page.bytes.byteLength + 256,
          [],
          'projection',
        );
      } catch {
        // Optional admission must not change the computed result.
      }
    },
  };
}
