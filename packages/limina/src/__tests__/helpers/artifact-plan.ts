import { readMaterializationStateSnapshot } from '../../core/build-graph/materialization-state';
import {
  type LiminaArtifactNamespace,
  resolveArtifactNamespaceRelativePath,
  toArtifactNamespaceRelativePath,
} from '../../domain/artifacts/namespace';
import {
  type ArtifactChange,
  type ArtifactPlan,
  createMaterializationRevision,
  createRevisionedArtifactPlan,
} from '../../domain/artifacts/plan';
import { compareCodeUnits } from '../../utils/collections';

export function createEmptyFixtureArtifactPlan(
  namespace: LiminaArtifactNamespace,
): ArtifactPlan {
  return createRevisionedArtifactPlan(namespace, [], {
    baseOwnedPaths: [],
    baseRevision: createMaterializationRevision([]),
    ownedPaths: [],
  });
}

export async function createFixtureArtifactPlan(
  namespace: LiminaArtifactNamespace,
  changes: readonly ArtifactChange[],
  ownedPaths: readonly string[],
): Promise<ArtifactPlan> {
  const base = await readMaterializationStateSnapshot(namespace);
  return createRevisionedArtifactPlan(namespace, changes, {
    baseOwnedPaths: base.ownedPaths.map((relativePath) =>
      resolveArtifactNamespaceRelativePath(namespace, relativePath),
    ),
    baseRevision: base.revision,
    ownedPaths,
  });
}

export function fixtureArtifactLedgerContent(
  ownedArtifacts: readonly string[],
): string {
  return `${JSON.stringify({
    version: 3,
    generatedBy: 'limina',
    ownedArtifacts: [...ownedArtifacts].sort(compareCodeUnits),
  })}\n`;
}

export function createFixtureMaterializationPlan(
  namespace: LiminaArtifactNamespace,
  changes: readonly ArtifactChange[],
): Promise<ArtifactPlan> {
  const manifestPath = resolveArtifactNamespaceRelativePath(
    namespace,
    'manifest.json',
  );
  const ownedPaths = [
    ...changes.flatMap((change) =>
      change.status === 'delete' ? [] : [change.artifact.path],
    ),
    manifestPath,
  ];
  const manifest: ArtifactChange = {
    artifact: {
      content: fixtureArtifactLedgerContent(
        ownedPaths.map((filePath) =>
          toArtifactNamespaceRelativePath(namespace, filePath),
        ),
      ),
      kind: 'generated-manifest',
      origin: { domain: 'test' },
      path: manifestPath,
    },
    status: 'update',
  };
  return createFixtureArtifactPlan(
    namespace,
    [...changes, manifest],
    ownedPaths,
  );
}
