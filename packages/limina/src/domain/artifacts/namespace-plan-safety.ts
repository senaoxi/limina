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
const maxConcurrentPlanSafetyChecks = 16;

interface PlanNodeEntry {
  readonly depth: number;
  readonly parentPath: string | undefined;
  readonly roles: Set<ArtifactPathSafetyRole>;
}

function addRole(
  nodes: Map<string, PlanNodeEntry>,
  targetPath: string,
  role: ArtifactPathSafetyRole,
  depth: number,
  parentPath: string | undefined,
  isNormalized: boolean,
): void {
  const normalizedTarget = isNormalized
    ? targetPath
    : normalizeArtifactAbsolutePath(targetPath);
  let entry = nodes.get(normalizedTarget);
  if (entry === undefined) {
    entry = { depth, parentPath, roles: new Set() };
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
    undefined,
    options.isPosixRoot,
  );
  const segments = getRelativeSegments(options.namespace, normalizedTarget);
  let cursor = options.namespace.rootDir;

  for (let index = 0; index < segments.length; index += 1) {
    const parent = options.isPosixRoot
      ? cursor
      : normalizeArtifactAbsolutePath(cursor);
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
      parent,
      options.isPosixRoot,
    );
  }

  if (segments.length === 0) {
    addRole(options.nodes, normalizedTarget, 'target-file', 0, undefined, true);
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

interface OrderedPlanNode {
  readonly depth: number;
  readonly parentPath: string | undefined;
  readonly roles: Set<ArtifactPathSafetyRole>;
  readonly targetPath: string;
}

function sortPlanNodes(
  nodes: ReadonlyMap<string, PlanNodeEntry>,
): OrderedPlanNode[] {
  return [...nodes]
    .sort(
      ([leftPath, left], [rightPath, right]) =>
        left.depth - right.depth || compareCodeUnits(leftPath, rightPath),
    )
    .map(([targetPath, entry]) => ({
      depth: entry.depth,
      parentPath: entry.parentPath,
      roles: entry.roles,
      targetPath,
    }));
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

async function isSafeExistingPlanNode(options: {
  metrics: ArtifactSafetyMetricsRecorder | undefined;
  roles: ReadonlySet<ArtifactPathSafetyRole>;
  targetPath: string;
}): Promise<boolean> {
  options.metrics?.record({
    kind: 'batch',
    name: 'artifact-safety-lstat',
    provider: 'artifact-namespace',
  });
  const stats = await lstatIfPresent(options.targetPath);

  if (stats !== undefined) {
    assertArtifactPathStatsSafe(options.targetPath, stats, options.roles);
    return true;
  }

  return false;
}

async function checkDepthLevel(options: {
  levelNodes: readonly OrderedPlanNode[];
  metrics: ArtifactSafetyMetricsRecorder | undefined;
  missingDirectories: Set<string>;
}): Promise<void> {
  const { levelNodes, metrics, missingDirectories } = options;
  const toInspect: OrderedPlanNode[] = [];
  for (const node of levelNodes) {
    if (
      node.parentPath !== undefined &&
      missingDirectories.has(node.parentPath)
    ) {
      if (node.roles.has('parent-directory')) {
        missingDirectories.add(node.targetPath);
      }
      continue;
    }
    toInspect.push(node);
  }
  if (toInspect.length === 0) return;

  let nextIndex = 0;
  let firstErrorIndex = Infinity;
  let firstError: unknown;
  const runWorker = async (): Promise<void> => {
    while (true) {
      const current = nextIndex++;
      if (current >= toInspect.length || current >= firstErrorIndex) return;
      const node = toInspect[current]!;
      try {
        const didExist = await isSafeExistingPlanNode({
          metrics,
          roles: node.roles,
          targetPath: node.targetPath,
        });
        if (!didExist && node.roles.has('parent-directory')) {
          missingDirectories.add(node.targetPath);
        }
      } catch (error) {
        if (current < firstErrorIndex) {
          firstErrorIndex = current;
          firstError = error;
        }
        return;
      }
    }
  };
  await Promise.allSettled(
    Array.from(
      { length: Math.min(maxConcurrentPlanSafetyChecks, toInspect.length) },
      runWorker,
    ),
  );
  if (firstErrorIndex !== Infinity) {
    throw firstError;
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

  const missingDirectories = new Set<string>();
  let index = 0;
  while (index < orderedNodes.length) {
    const currentDepth = orderedNodes[index]!.depth;
    const start = index;
    while (
      index < orderedNodes.length &&
      orderedNodes[index]!.depth === currentDepth
    ) {
      index += 1;
    }
    await checkDepthLevel({
      levelNodes: orderedNodes.slice(start, index),
      metrics: options.metrics,
      missingDirectories,
    });
  }
}
