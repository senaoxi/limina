import { residentAnalysis } from '#utils/resident-analysis';
import { currentProfile } from '../../application/analysis/observability';
import { profileSnapshot } from './profile-decisions';
import { inspectShardContainerHeader } from './shard-container';
import { parseStoredSnapshotRecords } from './snapshot-schema';
import {
  type AnalysisBlockReference,
  decodeCheckedBlock,
  type SnapshotRecordGroups,
} from './snapshot-shards';

function decodeRecords(block: AnalysisBlockReference, bytes: Buffer) {
  const value = profileSnapshot('snapshot.decode', () =>
    decodeCheckedBlock(block, bytes),
  );
  return profileSnapshot('snapshot.schema', () =>
    parseStoredSnapshotRecords(value),
  );
}

// Verify the physical digest before looking up a decoded block. Never expose a
// resident copy to the pager: it can acquire invocation-owned spool references
// through side tables even when the records themselves have been frozen.
export function readVerifiedRecords(
  block: AnalysisBlockReference,
  bytes: Buffer,
): SnapshotRecordGroups {
  const resident = residentAnalysis();
  if (!resident) return decodeRecords(block, bytes);
  const key = JSON.stringify([
    'records',
    block.kind,
    block.scope,
    block.digest,
  ]);
  const previous = resident.get<SnapshotRecordGroups>(key);
  if (previous) {
    const profile = currentProfile();
    const began = profile && performance.now();
    profile?.metric('daemon.restored-blocks', ['invocation'], 'calls', 1);
    profile?.metric(
      'snapshot.clone-raw-bytes',
      ['invocation'],
      'bytes',
      inspectShardContainerHeader(bytes).rawByteLength,
    );
    const copy = profileSnapshot('snapshot.clone', () =>
      structuredClone(previous),
    );
    const restored = profileSnapshot('snapshot.schema', () =>
      parseStoredSnapshotRecords(copy),
    );
    if (began !== undefined)
      profile?.metric(
        'daemon.memory-restore',
        ['invocation'],
        'us',
        Math.round((performance.now() - began) * 1000),
      );
    return restored;
  }
  const rows = decodeRecords(block, bytes);
  const size = inspectShardContainerHeader(bytes).rawByteLength * 8;
  if (size <= 128 * 1024 * 1024) {
    try {
      const copy = structuredClone(rows);
      resident.retain(
        key,
        copy,
        size,
        Object.values(copy.inputs).map((input) => input.path),
      );
    } catch {
      // Non-transferable or paged representations remain invocation-local.
    }
  }
  currentProfile()?.metric('daemon.decoded-blocks', ['invocation'], 'calls', 1);
  return rows;
}
