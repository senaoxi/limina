import type { ResolvedLiminaInputs } from '#config/runner';
import { collectRawWorkspacePackages } from '#core/workspace/actions';
import {
  observeAnalysisRead,
  withoutAnalysisReads,
} from '#utils/analysis-input';
import { compareCodeUnits } from '#utils/collections';
import { packageManifestState } from '../analysis-cache/directory-fingerprint';
import {
  collectValidatedWorkspaceContext,
  type ValidatedWorkspaceContext,
} from '../workspace/validated-context';
import { descriptorStamp } from '../workspace/validated/descriptor-stamp';

function areDescriptorStampsCurrent(
  stamps: ReadonlyMap<string, string | undefined>,
): boolean {
  for (const [file, stamp] of stamps) {
    if (stamp === undefined || descriptorStamp(file) !== stamp) return false;
  }
  return true;
}

export async function getBuildGraphWorkspace(options: {
  config: ResolvedLiminaInputs;
  workspaceContext?: ValidatedWorkspaceContext;
}): Promise<ValidatedWorkspaceContext> {
  const context =
    options.workspaceContext ??
    (await collectValidatedWorkspaceContext({
      config: options.config,
      rawPackages: await collectRawWorkspacePackages(options.config),
    }));
  const topology = manifestTopology(context);
  let stamps = context.descriptorStamps;
  observeAnalysisRead({
    key: JSON.stringify(['region-package-scopes', options.config.rootDir]),
    path: options.config.rootDir,
    workspaceTopology: true,
    value: topology,
    read: () => {
      if (stamps !== undefined && areDescriptorStampsCurrent(stamps))
        return topology;
      return withoutAnalysisReads(async () => {
        const refreshed = await collectValidatedWorkspaceContext({
          config: options.config,
          rawPackages: await collectRawWorkspacePackages(options.config),
        });
        const nextTopology = manifestTopology(refreshed);
        if (
          nextTopology.length === topology.length &&
          nextTopology.every((entry, index) => entry === topology[index])
        )
          stamps = refreshed.descriptorStamps;
        return nextTopology;
      });
    },
  });
  return context;
}

function manifestTopology(context: ValidatedWorkspaceContext): string[] {
  return [
    ...context.packages.map((package_) =>
      JSON.stringify(['active', package_.directory]),
    ),
    ...context.extendedPackageScopes.map((scope) =>
      JSON.stringify(['extended', scope.rootDir, scope.ownerDirectory]),
    ),
    ...context.boundaries.map((boundary) =>
      JSON.stringify([boundary.kind, boundary.rootDir]),
    ),
    ...context.descriptorCandidates
      .filter((candidate) => candidate.kind === 'package-json')
      .map((candidate) =>
        JSON.stringify([
          candidate.path,
          candidate.canonicalPath,
          packageManifestState(candidate.path),
        ]),
      ),
  ].sort(compareCodeUnits);
}
