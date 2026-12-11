import { compareCodeUnits } from '#utils/collections';
import { toPosixPath, toRelativePath } from '#utils/path';
import { nativeFingerprint } from '../typescript-semantic/native-file-identity';
import { createManifestDependencyEdges } from './manifest';
import {
  createExecutionTargets,
  createOwnershipManifest,
} from './manifest-ownership';
import { streamedManifestProjectionCheck } from './manifest-stream';
import type {
  GeneratedBuildModule,
  GeneratedTsconfigGraphResult,
} from './types';

type ManifestGraph = Pick<
  GeneratedTsconfigGraphResult,
  | 'manifest'
  | 'manifestPath'
  | 'artifactPlan'
  | 'ownershipPlan'
  | 'governedSources'
  | 'checkerEntries'
  | 'sourceToDts'
  | 'dtsToSource'
  | 'sourceToBuild'
  | 'configToOutputBuild'
  | 'dependencyEdges'
>;

function projectPaths<Value, Projected>(
  values: ReadonlyMap<string, Value> | undefined,
  relative: (path: string) => string,
  project: (value: Value) => Projected,
): Record<string, Projected> {
  return Object.fromEntries(
    [...(values ?? [])].map(([key, value]) => [relative(key), project(value)]),
  );
}

/**
The serialized manifest cannot redefine the source ownership or execution maps.
*/
export function assertGeneratedManifestBinding(
  graph: ManifestGraph,
  rootDirectory: string,
): void {
  const relative = (value: string) =>
    toPosixPath(toRelativePath(rootDirectory, value));
  const module = (value: GeneratedBuildModule) => ({
    kind: value.kind,
    path: relative(value.path),
  });
  const checkers = Object.fromEntries(
    [...graph.checkerEntries].map(([name, entry]) => [
      name,
      {
        name,
        entry: relative(entry),
        roots: graph.ownershipPlan.typeConfigs
          .values()
          .filter((source) => source.finalOwner === name)
          .map((source) => relative(source.configPath))
          .toArray()
          .sort(compareCodeUnits),
        sourceToDts: projectPaths(
          graph.sourceToDts.get(name),
          relative,
          relative,
        ),
        dtsToSource: projectPaths(
          graph.dtsToSource.get(name),
          relative,
          relative,
        ),
        sourceToBuild: projectPaths(
          graph.sourceToBuild.get(name),
          relative,
          module,
        ),
        configToOutputBuild: projectPaths(
          graph.configToOutputBuild.get(name),
          relative,
          module,
        ),
      },
    ]),
  );
  const expected = {
    checkers,

    ownership: createOwnershipManifest({
      ownershipPlan: graph.ownershipPlan,
      rootDir: rootDirectory,
    }),
    targets: createExecutionTargets({
      checkers,
      rootDir: rootDirectory,
      governedSourcesByChecker: new Map(
        [...graph.governedSources].map(([checker, sources]) => [
          checker,
          sources.values().toArray(),
        ]),
      ),
    }),
  };
  const manifestChange = graph.artifactPlan.changes.find(
    (change) =>
      change.status !== 'delete' &&
      change.artifact.path === graph.manifestPath &&
      change.artifact.byteSource !== undefined,
  );
  const byteSource =
    manifestChange?.status === 'delete'
      ? undefined
      : manifestChange?.artifact.byteSource;
  const checkProjection = streamedManifestProjectionCheck(byteSource);
  if (checkProjection !== undefined)
    checkProjection(graph.manifest, graph.dependencyEdges, rootDirectory);
  else if (
    nativeFingerprint(
      createManifestDependencyEdges(graph.dependencyEdges, rootDirectory),
    ) !== nativeFingerprint(graph.manifest.dependencyEdges)
  )
    throw new Error(
      'Manifest dependencyEdges differ from current source and execution projections.',
    );
  for (const field of ['checkers', 'ownership', 'targets'] as const)
    if (
      nativeFingerprint(expected[field]) !==
      nativeFingerprint(graph.manifest[field])
    )
      throw new Error(
        `Manifest ${field} differ from current source and execution projections.`,
      );
}
