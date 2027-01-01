import assert from 'node:assert/strict';
import {
  cpSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { writeJson } from '../cli-benchmark';
import {
  type CheckSnapshotVerification,
  type GraphPrepareVerification,
  invokeBenchmarkLimina,
  observeCheckSnapshot,
  observeGraphPrepareArtifacts,
} from '../walltime-harness';
import { appEdits } from './fixture';
import {
  checkGeneratedReferences,
  observeCheckArtifacts,
  observeDefaultWarm,
} from './observation';

const cases = [
  ['graph-prepare-cold', 'Vue graph prepare (cold)'],
  ['graph-prepare-warm', 'Vue graph prepare (warm)'],
  ['cold', 'Vue check (cold)'],
  ['warm', 'Vue check (warm)'],
  ['same-edge', 'Vue check (existing project dependency edit)'],
  ['edited', 'Vue check (cross-project dependency edit)'],
] as const;

export async function runVueIncrementalCases(options: {
  readonly cli: string;
  readonly dryRun: boolean;
  readonly output: string;
  readonly work: string;
}) {
  const { cli, dryRun, output, work } = options;
  const cache = path.join(work, '.limina');
  const seed = path.join(path.dirname(work), 'seed');
  const entry = path.join(work, 'packages/app/src/index.ts');
  const original = readFileSync(entry, 'utf8');
  const originalTime = Math.floor(statSync(entry).mtimeMs / 1000);
  utimesSync(entry, originalTime, originalTime);

  const results = [];
  let coldGraph: GraphPrepareVerification | undefined;
  let coldCheck: CheckSnapshotVerification | undefined;

  try {
    for (const [caseId, name] of cases) {
      const folder = path.join(output, `000-${caseId}`);
      const isGraph =
        caseId === 'graph-prepare-cold' || caseId === 'graph-prepare-warm';
      const edit =
        caseId === 'same-edge' || caseId === 'edited'
          ? appEdits[caseId]
          : undefined;
      const shouldRestore = caseId === 'warm' || edit !== undefined;
      if (!dryRun && (caseId === 'graph-prepare-cold' || caseId === 'cold')) {
        rmSync(cache, { force: true, recursive: true });
      }
      if (!dryRun && shouldRestore) {
        cpSync(seed, cache, {
          preserveTimestamps: true,
          recursive: true,
          verbatimSymlinks: true,
        });
      }
      try {
        if (!dryRun && edit !== undefined)
          writeFileSync(entry, original + edit);
        const timing = await invokeBenchmarkLimina({
          args: isGraph ? ['graph', 'prepare'] : ['check'],
          caseId,
          cli,
          dryRun,
          fixtureRoot: work,
          folder,
          name,
        });

        let verification: Record<string, unknown>;
        if (dryRun) {
          verification = { dryRun: true };
        } else if (isGraph) {
          const artifacts = observeGraphPrepareArtifacts(work, coldGraph);
          if (caseId === 'graph-prepare-cold') coldGraph = artifacts;
          verification = {
            ...artifacts,
            profiled: false,
            references: checkGeneratedReferences(work, 'cold'),
          };
        } else {
          const snapshot = observeCheckSnapshot(work, {
            expectedCacheRevision:
              caseId === 'warm'
                ? (coldCheck?.cacheRevision ?? undefined)
                : undefined,
            previousStartedAt: coldCheck?.startedAt,
            requireAnalysisCache: true,
          });
          if (caseId === 'cold') coldCheck = snapshot;
          if (edit !== undefined) {
            assert.notEqual(
              snapshot.cacheRevision,
              coldCheck?.cacheRevision,
              `${caseId} edit unexpectedly preserved the pre-edit cache revision`,
            );
          }
          verification = {
            ...snapshot,
            ...(caseId === 'warm'
              ? observeDefaultWarm(work, folder, seed)
              : { profiled: false, ...observeCheckArtifacts(work, caseId) }),
          };
        }

        if (!dryRun) {
          writeJson(path.join(folder, 'sample.json'), {
            ...verification,
            elapsedMs: timing.elapsedMs,
          });
          if (caseId === 'cold') renameSync(cache, seed);
        }
        results.push({ caseId, name, ...timing, verification });
      } finally {
        if (!dryRun && shouldRestore) {
          rmSync(cache, { force: true, recursive: true });
          if (edit !== undefined) {
            writeFileSync(entry, original);
            utimesSync(entry, originalTime, originalTime);
          }
        }
      }
    }
  } finally {
    rmSync(seed, { force: true, recursive: true });
  }

  return results;
}
