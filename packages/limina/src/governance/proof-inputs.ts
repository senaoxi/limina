import type { ResolvedLiminaConfig } from '#config/runner';
import {
  collectDirectMembers,
  type GeneratedTsconfigGraphResult,
} from '#core/build-graph/runner';
import path from 'pathe';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import type { CacheOrigin } from '../core/analysis-cache/profile-decisions';
import type { ActiveFrameworkSourceFamily } from '../core/workspace/expected-source-files';
import type { PreflightReadQueries } from '../preflight/read-queries';
import type { TaskReadView } from '../preflight/task-read-view';
import {
  projectProofMembership,
  type ProofMembership,
} from './proof-membership';

export interface CoverageGap {
  readonly file: string;
  readonly packageName?: string;
  readonly packageManifestPath?: string;
}

export interface ProofCoverage {
  readonly files: number;
  readonly gaps: readonly CoverageGap[];
}

export interface AncestorInput {
  readonly configPath: string;
  readonly commonDirectory: string;
  readonly entries: readonly string[];
  readonly witnesses: readonly string[];
}

export interface ProofInputs {
  readonly membership: ProofMembership;
  readonly changes: {
    readonly compared: number;
    readonly removed: number;
    readonly configs: number;
  };
  readonly coverage: ProofCoverage;
  readonly ancestors: readonly AncestorInput[];
}

export async function collectProofInputs(
  config: ResolvedLiminaConfig,
  reads: PreflightReadQueries,
  graph?: GeneratedTsconfigGraphResult,
  readView?: TaskReadView,
  previous?: ProofMembership,
  origin?: CacheOrigin,
): Promise<ProofInputs> {
  const context = await reads.ensureWorkspaceValidated();
  const regions = await reads.ensureWorkspacePathIndex();
  // Replay only config parsing. Discovery, role, Checker choice, package
  // boundaries and physical membership are established on the current tree.
  const cache =
    !graph && origin
      ? new NativeAnalysisCache('proof', undefined, {
          discoveryHistory: previous?.history,
          previousOrigin: origin,
        })
      : undefined;
  const collect = () =>
    collectDirectMembers({
      config,
      context,
      graph,
      regions,
      cache,
      projectConfigCache: reads.providers.projectConfigs,
    });
  const projects = await (cache ? cache.configReads.run(collect) : collect());
  const families = new Set<ActiveFrameworkSourceFamily>();
  for (const project of projects)
    if (project.family !== 'typescript') families.add(project.family);
  const expected = await reads.ensureExpectedSourceFiles(families);
  readView?.observe('validatedWorkspaceContext', context);
  readView?.observe('expectedSourceFiles', expected);
  readView?.observeProjectConfigs(reads.providers.projectConfigs);
  return projectProofMembership(
    expected,
    projects,
    (file) => {
      const owner = regions.findPackageForPath(file);
      return {
        file,
        packageName: owner?.name,
        packageManifestPath: owner
          ? path.join(owner.directory, 'package.json')
          : undefined,
      };
    },
    previous,
    cache
      ? {
          packageScopes: cache.packageScopes,
          sourceConfigs: cache.sourceConfigProjections.snapshotRecords(),
        }
      : undefined,
  );
}
