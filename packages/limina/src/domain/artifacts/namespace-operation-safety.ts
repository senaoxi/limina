import { compareCodeUnits } from '#utils/collections';
import { isNormalizedPosixAbsolutePath } from '#utils/path';
import { lstat, mkdir } from 'node:fs/promises';
import path from 'pathe';
import {
  type ArtifactSafetyMetricsRecorder,
  assertLiminaArtifactNamespace,
  type LiminaArtifactNamespace,
} from './namespace-core';
import type {
  ArtifactPathSafetyRole,
  ArtifactTargetKind,
} from './namespace-safety-shared';
import {
  assertArtifactPathStatsSafe,
  assertProjectedCanonicalContainment,
  getRelativeSegments,
  lstatIfPresent,
} from './namespace-safety-shared';

const isWindows = process.platform === 'win32';
const maxConcurrentDirectoryChecks = 16;
const parentDirectoryRoles: ReadonlySet<ArtifactPathSafetyRole> = new Set([
  'parent-directory',
]);

const targetRoleByKind: Readonly<
  Record<ArtifactTargetKind, ArtifactPathSafetyRole>
> = {
  directory: 'target-directory',
  file: 'target-file',
};

function createTargetRoles(
  targetKind: ArtifactTargetKind | undefined,
): ReadonlySet<ArtifactPathSafetyRole> {
  return targetKind === undefined
    ? new Set()
    : new Set([targetRoleByKind[targetKind]]);
}

function createOperationRoles(options: {
  cursor: string;
  normalizedTarget: string;
  targetKind: ArtifactTargetKind | undefined;
}): ReadonlySet<ArtifactPathSafetyRole> {
  return options.cursor === options.normalizedTarget
    ? createTargetRoles(options.targetKind)
    : parentDirectoryRoles;
}

function collectOperationPaths(
  namespace: LiminaArtifactNamespace,
  normalizedTarget: string,
): string[] {
  const isPosixRoot =
    !isWindows && isNormalizedPosixAbsolutePath(namespace.rootDir);
  const paths = [namespace.rootDir];
  let cursor = namespace.rootDir;

  for (const segment of getRelativeSegments(namespace, normalizedTarget)) {
    cursor = isPosixRoot
      ? cursor === '/'
        ? `/${segment}`
        : `${cursor}/${segment}`
      : path.join(cursor, segment);
    paths.push(cursor);
  }

  return paths;
}

async function isSafeExistingOperationPath(options: {
  normalizedTarget: string;
  targetKind: ArtifactTargetKind | undefined;
  targetPath: string;
}): Promise<boolean> {
  const stats = await lstatIfPresent(options.targetPath);

  if (stats === undefined) {
    return false;
  }

  assertArtifactPathStatsSafe(
    options.targetPath,
    stats,
    createOperationRoles({
      cursor: options.targetPath,
      normalizedTarget: options.normalizedTarget,
      targetKind: options.targetKind,
    }),
  );
  return true;
}

function recordImmediateRecheck(options: {
  metrics: ArtifactSafetyMetricsRecorder | undefined;
  phase: 'immediate' | undefined;
  targetKind: ArtifactTargetKind | undefined;
}): void {
  if (options.phase !== 'immediate') {
    return;
  }

  options.metrics?.record({
    kind: options.targetKind,
    name: 'artifact-safety-immediate-recheck',
    provider: 'artifact-namespace',
  });
}

export async function assertArtifactPathOperationSafe(
  namespace: LiminaArtifactNamespace,
  targetPath: string,
  options: {
    metrics?: ArtifactSafetyMetricsRecorder;
    phase?: 'immediate';
    targetKind?: ArtifactTargetKind;
    verifiedAncestors?: ReadonlySet<string>;
  } = {},
): Promise<void> {
  const normalizedTarget = assertProjectedCanonicalContainment(
    namespace,
    targetPath,
  );
  recordImmediateRecheck({
    metrics: options.metrics,
    phase: options.phase,
    targetKind: options.targetKind,
  });

  const { verifiedAncestors } = options;
  for (const operationPath of collectOperationPaths(
    namespace,
    normalizedTarget,
  )) {
    if (
      verifiedAncestors !== undefined &&
      operationPath !== normalizedTarget &&
      verifiedAncestors.has(operationPath)
    ) {
      continue;
    }
    const didExist = await isSafeExistingOperationPath({
      normalizedTarget,
      targetKind: options.targetKind,
      targetPath: operationPath,
    });
    if (!didExist) {
      return;
    }
  }
}

export async function ensureArtifactParentDirectory(
  namespace: LiminaArtifactNamespace,
  targetPath: string,
  options: {
    metrics?: ArtifactSafetyMetricsRecorder;
    verifiedAncestors?: ReadonlySet<string>;
  } = {},
): Promise<void> {
  const normalizedTarget = assertProjectedCanonicalContainment(
    namespace,
    targetPath,
  );
  recordImmediateRecheck({
    metrics: options.metrics,
    phase: 'immediate',
    targetKind: 'file',
  });

  const operationPaths = collectOperationPaths(namespace, normalizedTarget);
  const parentIndex = operationPaths.length - 2;
  const { verifiedAncestors } = options;
  let missingIndex = -1;

  for (const [index, operationPath] of operationPaths.entries()) {
    if (
      verifiedAncestors !== undefined &&
      operationPath !== normalizedTarget &&
      verifiedAncestors.has(operationPath)
    ) {
      continue;
    }
    const didExist = await isSafeExistingOperationPath({
      normalizedTarget,
      targetKind: 'file',
      targetPath: operationPath,
    });
    if (!didExist) {
      missingIndex = index;
      break;
    }
  }

  if (missingIndex === -1 || missingIndex > parentIndex) {
    return;
  }

  await mkdir(path.dirname(normalizedTarget), { recursive: true });
  recordImmediateRecheck({
    metrics: options.metrics,
    phase: 'immediate',
    targetKind: 'file',
  });

  for (const operationPath of operationPaths.slice(missingIndex)) {
    const didExist = await isSafeExistingOperationPath({
      normalizedTarget,
      targetKind: 'file',
      targetPath: operationPath,
    });
    if (!didExist) {
      return;
    }
  }
}

async function runDirectoryLevel<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  let firstErrorIndex = Infinity;
  let firstError: unknown;
  const runWorker = async (): Promise<void> => {
    while (true) {
      const current = nextIndex++;
      if (current >= items.length || current >= firstErrorIndex) return;
      try {
        await worker(items[current]!);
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
    Array.from({ length: Math.min(limit, items.length) }, runWorker),
  );
  if (firstErrorIndex !== Infinity) {
    throw firstError;
  }
}

export async function ensureArtifactParentDirectories(
  namespace: LiminaArtifactNamespace,
  targetPaths: readonly string[],
  options: { createMissing?: boolean } = {},
): Promise<Set<string>> {
  assertLiminaArtifactNamespace(namespace);
  const shouldCreateMissing = options.createMissing !== false;
  const isPosixRoot =
    !isWindows && isNormalizedPosixAbsolutePath(namespace.rootDir);
  const directoriesByDepth: Map<string, string | undefined>[] = [];

  for (const targetPath of targetPaths) {
    const normalizedTarget = assertProjectedCanonicalContainment(
      namespace,
      targetPath,
    );
    const segments = getRelativeSegments(namespace, normalizedTarget);
    if (segments.length === 0) {
      continue;
    }
    let level = directoriesByDepth[0];
    if (level === undefined) {
      level = new Map();
      directoriesByDepth[0] = level;
    }
    level.set(namespace.rootDir, undefined);
    let cursor = namespace.rootDir;
    for (let index = 0; index < segments.length - 1; index += 1) {
      const parent = cursor;
      const segment = segments[index]!;
      cursor = isPosixRoot
        ? cursor === '/'
          ? `/${segment}`
          : `${cursor}/${segment}`
        : path.join(cursor, segment);
      const depth = index + 1;
      let depthMap = directoriesByDepth[depth];
      if (depthMap === undefined) {
        depthMap = new Map();
        directoriesByDepth[depth] = depthMap;
      }
      depthMap.set(cursor, parent);
    }
  }

  const verifiedDirectories = new Set<string>();
  const missingDirectories = new Set<string>();

  for (const depthMap of directoriesByDepth) {
    const entries = depthMap
      .entries()
      .toArray()
      .sort(([left], [right]) => compareCodeUnits(left, right));
    const toInspect: string[] = [];
    for (const [directory, parent] of entries) {
      if (
        !shouldCreateMissing &&
        parent !== undefined &&
        missingDirectories.has(parent)
      ) {
        missingDirectories.add(directory);
        continue;
      }
      toInspect.push(directory);
    }
    await runDirectoryLevel(
      toInspect,
      maxConcurrentDirectoryChecks,
      async (directory) => {
        const stats = await lstatIfPresent(directory);
        if (stats !== undefined) {
          assertArtifactPathStatsSafe(directory, stats, parentDirectoryRoles);
          verifiedDirectories.add(directory);
          return;
        }
        if (!shouldCreateMissing) {
          missingDirectories.add(directory);
          return;
        }
        await mkdir(directory, { recursive: true });
        const created = await lstat(directory);
        assertArtifactPathStatsSafe(directory, created, parentDirectoryRoles);
        verifiedDirectories.add(directory);
      },
    );
  }

  return verifiedDirectories;
}
