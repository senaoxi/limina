import { compareCodeUnits } from '#utils/collections';
import { isNormalizedPosixAbsolutePath } from '#utils/path';
import path from 'pathe';
import type {
  ArtifactSafetyMetricsRecorder,
  LiminaArtifactNamespace,
} from './namespace-core';
import {
  assertLiminaArtifactNamespace,
  normalizeArtifactAbsolutePath,
} from './namespace-core';
import type { ArtifactPathSafetyRole } from './namespace-safety-shared';
import {
  assertArtifactPathStatsSafe,
  assertProjectedCanonicalContainment,
  getRelativeSegments,
  lstatIfPresent,
} from './namespace-safety-shared';

const isWindows = process.platform === 'win32';

interface PlanNodeEntry {
  readonly depth: number;
  readonly roles: Set<ArtifactPathSafetyRole>;
}

function addRole(
  nodes: Map<string, PlanNodeEntry>,
  targetPath: string,
  role: ArtifactPathSafetyRole,
  depth: number,
  isNormalized: boolean,
): void {
  const normalizedTarget = isNormalized
    ? targetPath
    : normalizeArtifactAbsolutePath(targetPath);
  let entry = nodes.get(normalizedTarget);
  if (entry === undefined) {
    entry = { depth, roles: new Set() };
    nodes.set(normalizedTarget, entry);
  }
  entry.roles.add(role);
}

function getSegmentRole(
  index: number,
  segmentCount: number,
): ArtifactPathSafetyRole {
  return index === segmentCount - 1 ? 'target-file' : 'parent-directory';
}

function addTargetNodes(options: {
  isPosixRoot: boolean;
  namespace: LiminaArtifactNamespace;
  nodes: Map<string, PlanNodeEntry>;
  targetPath: string;
}): void {
  const normalizedTarget = assertProjectedCanonicalContainment(
    options.namespace,
    options.targetPath,
  );
  addRole(
    options.nodes,
    options.namespace.rootDir,
    'parent-directory',
    0,
    options.isPosixRoot,
  );
  const segments = getRelativeSegments(options.namespace, normalizedTarget);
  let cursor = options.namespace.rootDir;

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    cursor = options.isPosixRoot
      ? cursor === '/'
        ? `/${segment}`
        : `${cursor}/${segment}`
      : path.join(cursor, segment);
    addRole(
      options.nodes,
      cursor,
      getSegmentRole(index, segments.length),
      index + 1,
      options.isPosixRoot,
    );
  }

  if (segments.length === 0) {
    addRole(options.nodes, normalizedTarget, 'target-file', 0, true);
  }
}

function collectPlanNodes(
  namespace: LiminaArtifactNamespace,
  targetPaths: readonly string[],
): Map<string, PlanNodeEntry> {
  const nodes = new Map<string, PlanNodeEntry>();
  const isPosixRoot =
    !isWindows && isNormalizedPosixAbsolutePath(namespace.rootDir);

  for (const targetPath of targetPaths) {
    addTargetNodes({ isPosixRoot, namespace, nodes, targetPath });
  }

  return nodes;
}

function sortPlanNodes(
  nodes: ReadonlyMap<string, PlanNodeEntry>,
): [string, Set<ArtifactPathSafetyRole>][] {
  return [...nodes]
    .sort(
      ([leftPath, left], [rightPath, right]) =>
        left.depth - right.depth || compareCodeUnits(leftPath, rightPath),
    )
    .map(([targetPath, entry]) => [targetPath, entry.roles]);
}

function recordPlanNodeCount(
  metrics: ArtifactSafetyMetricsRecorder | undefined,
  count: number,
): void {
  metrics?.record({
    count,
    kind: 'batch',
    name: 'artifact-safety-unique-node',
    provider: 'artifact-namespace',
  });
}

async function checkPlanNode(options: {
  metrics: ArtifactSafetyMetricsRecorder | undefined;
  roles: ReadonlySet<ArtifactPathSafetyRole>;
  targetPath: string;
}): Promise<void> {
  options.metrics?.record({
    kind: 'batch',
    name: 'artifact-safety-lstat',
    provider: 'artifact-namespace',
  });
  const stats = await lstatIfPresent(options.targetPath);

  if (stats !== undefined) {
    assertArtifactPathStatsSafe(options.targetPath, stats, options.roles);
  }
}

export async function assertArtifactPlanPathsOperationSafe(
  namespace: LiminaArtifactNamespace,
  targetPaths: readonly string[],
  options: { metrics?: ArtifactSafetyMetricsRecorder } = {},
): Promise<void> {
  assertLiminaArtifactNamespace(namespace);
  const orderedNodes = sortPlanNodes(collectPlanNodes(namespace, targetPaths));
  recordPlanNodeCount(options.metrics, orderedNodes.length);

  for (const [targetPath, roles] of orderedNodes) {
    await checkPlanNode({ metrics: options.metrics, roles, targetPath });
  }
}
