import { beforeEach, vi } from 'vitest';
import * as reader from '../../core/build-graph/evidence-reader';
import type { NativeAnalysisEvidence } from '../../core/build-graph/native-analysis-evidence';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';

// Observe the compiler at issuance. Production graph handles never return raw evidence.
export function observeNativeIssuance() {
  const snapshots = new WeakMap<
    NativeAnalysisEvidence,
    NativeEvidenceSnapshot
  >();
  beforeEach(() => {
    const bind = reader.bindEvidenceEntry;
    const observer = vi
      .spyOn(reader, 'bindEvidenceEntry')
      .mockImplementation((entry, snapshot) => {
        bind(entry, snapshot);
        snapshots.set(entry, snapshot);
      });
    return () => observer.mockRestore();
  });
  return (entry: NativeAnalysisEvidence) => {
    if ('snapshot' in entry) return entry;
    const snapshot = snapshots.get(entry);
    if (!snapshot)
      throw new Error('No compiler observation for this graph entry.');
    return { snapshot };
  };
}
