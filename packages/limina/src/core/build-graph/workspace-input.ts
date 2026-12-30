import type { ResolvedLiminaInputs } from '#config/runner';
import {
  collectRawWorkspacePackages,
  readSelectedWorkspacePackages,
} from '#core/workspace/actions';
import {
  observeAnalysisRead,
  withoutAnalysisReads,
} from '#utils/analysis-input';
import { compareCodeUnits } from '#utils/collections';
import { normalizedParentDirectory } from '#utils/path';
import { packageManifestState } from '../analysis-cache/directory-fingerprint';
import {
  collectValidatedWorkspaceContext,
  type ValidatedWorkspaceContext,
} from '../workspace/validated-context';
import {
  areDescriptorStampsCurrent,
  boundDirectoryListings,
  boundWorkspaceSelection,
} from '../workspace/validated/source-inventory';

export async function getBuildGraphWorkspace(options: {
  deferOutputFields?: boolean;
  config: ResolvedLiminaInputs;
  workspaceContext?: ValidatedWorkspaceContext;
}): Promise<ValidatedWorkspaceContext> {
  const context =
    options.workspaceContext ??
    (await collectValidatedWorkspaceContext({
      deferOutputFields: options.deferOutputFields,
      config: options.config,
      rawPackages: await collectRawWorkspacePackages(options.config),
    }));
  const topology = manifestTopology(context);
  const boundStamps = context.descriptorStamps;
  let stamps = boundStamps;
  const selection = boundWorkspaceSelection(stamps);
  let listings = selection && boundDirectoryListings(stamps);
  const read = () => {
    if (stamps !== undefined && areDescriptorStampsCurrent(stamps))
      return topology;
    return withoutAnalysisReads(async () => {
      const replay = listings && { previous: listings, current: new Map() };
      const refreshed = await collectValidatedWorkspaceContext({
        deferOutputFields: options.deferOutputFields,
        config: options.config,
        replay,
        rawPackages: selection
          ? readSelectedWorkspacePackages(selection)
          : await collectRawWorkspacePackages(options.config),
      });
      const nextTopology = manifestTopology(refreshed);
      if (
        nextTopology.length === topology.length &&
        nextTopology.every((entry, index) => entry === topology[index])
      ) {
        stamps = refreshed.descriptorStamps;
        listings = replay?.current;
      }
      return nextTopology;
    });
  };
  observeAnalysisRead({
    key: JSON.stringify(['region-package-scopes', options.config.rootDir]),
    path: options.config.rootDir,
    workspaceTopology:
      !selection ||
      !boundStamps ||
      ((paths) => {
        const targets = new Set(paths);
        let baseline = boundStamps;
        let selected = executionDescriptors(context, targets, baseline);
        return () => {
          // Only a full replay proving the same topology can advance this
          // baseline. Reproject each target independently when it does.
          if (stamps && baseline !== stamps) {
            baseline = stamps;
            selected = executionDescriptors(context, targets, baseline);
          }
          return areDescriptorStampsCurrent(selected) ? topology : read();
        };
      }),
    value: topology,
    read,
  });
  return context;
}

// A selected Checker launch needs existing package cuts, every descriptor
// and the possible ancestors of its selected inputs. A new descriptor in an
// unrelated empty subtree cannot change that selection. Full graph reads,
// publication and unknown selections still validate the complete inventory.
function executionDescriptors(
  context: ValidatedWorkspaceContext,
  paths: ReadonlySet<string>,
  all: ReadonlyMap<string, string | undefined>,
): Map<string, string | undefined> {
  const selected = new Map<string, string | undefined>();
  const include = (file: string) => {
    for (let current = file; !selected.has(current); ) {
      if (all.has(current)) selected.set(current, all.get(current));
      const parent = normalizedParentDirectory(current);
      if (parent === current) break;
      current = parent;
    }
  };
  for (const { directory } of context.packages) include(directory);
  for (const descriptor of context.descriptorCandidates)
    include(descriptor.path);
  for (const file of paths) include(file);
  return selected;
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
