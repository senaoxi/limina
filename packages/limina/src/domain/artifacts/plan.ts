import { compareCodeUnits } from '#utils/collections';
import { createHash } from 'node:crypto';
import {
  identifier,
  type MaterializationRevision,
} from '../shared/identifiers';
import {
  assertArtifactScope,
  type BuildArtifactScope,
  toOwnedArtifactRelativePath,
} from './build-scope';
import type {
  ArtifactRevisionContent,
  BoundArtifactByteSource,
} from './content';
import type { ArtifactNamespaceGenerationToken } from './namespace-core';
import {
  assertLiminaArtifactNamespace,
  type LiminaArtifactNamespace,
  toArtifactNamespaceRelativePath,
} from './namespace-core';

export {
  createBuildArtifactScope,
  type BuildArtifactScope,
} from './build-scope';

const artifactPlanBrand: unique symbol = Symbol('ArtifactPlan');
const authenticatedArtifactPlans = new WeakSet<object>();
const remoteArtifactPlans = new WeakSet<object>();

export type ArtifactKind =
  | 'generated-config'
  | 'generated-manifest'
  | 'tool-config';

export interface ArtifactOrigin {
  readonly domain: string;
  readonly generation?: string;
}

export interface GeneratedArtifact {
  readonly content: string | Uint8Array;
  readonly byteSource?: BoundArtifactByteSource;
  readonly kind: ArtifactKind;
  readonly origin: ArtifactOrigin;
  readonly path: string;
}

export type ArtifactChange =
  | {
      readonly artifact: GeneratedArtifact;
      readonly status: 'create' | 'update';
    }
  | { readonly artifact: GeneratedArtifact; readonly status: 'unchanged' }
  | { readonly path: string; readonly status: 'delete' };

export interface ArtifactPlan {
  readonly [artifactPlanBrand]: true;
  readonly baseOwnedPaths: readonly string[];
  readonly baseRevision: MaterializationRevision;
  readonly changes: readonly ArtifactChange[];
  readonly generationToken: ArtifactNamespaceGenerationToken;
  readonly ownedPaths: readonly string[];
  readonly desiredRevision: MaterializationRevision;
  readonly scope?: BuildArtifactScope;
}

function updateHashContent(
  hash: ReturnType<typeof createHash>,
  content: ArtifactRevisionContent,
): void {
  if (content === null) {
    hash.update('missing');
    return;
  }
  if (typeof content === 'string' || ArrayBuffer.isView(content)) {
    hash.update(content);
    return;
  }
  for (const chunk of content.chunks()) hash.update(chunk);
}

export function createMaterializationRevision(
  entries: readonly {
    content: ArtifactRevisionContent;
    path: string;
  }[],
): MaterializationRevision {
  const hash = createHash('sha256');
  const orderedEntries = [...entries].sort((left, right) =>
    compareCodeUnits(left.path, right.path),
  );
  for (const entry of orderedEntries) {
    hash.update(entry.path);
    hash.update('\0');
    updateHashContent(hash, entry.content);
    hash.update('\0');
  }
  return identifier<'MaterializationRevision'>(hash.digest('hex'));
}

function createDesiredRevision(
  namespace: LiminaArtifactNamespace,
  changes: readonly ArtifactChange[],
  ownedPaths: readonly string[],
): MaterializationRevision {
  const contentByPath = new Map(
    changes.flatMap((change) =>
      change.status === 'delete'
        ? []
        : [
            [
              toArtifactNamespaceRelativePath(namespace, change.artifact.path),
              change.artifact.byteSource ?? change.artifact.content,
            ] as const,
          ],
    ),
  );
  return createMaterializationRevision(
    ownedPaths.map((ownedPath) => ({
      content: contentByPath.get(ownedPath) ?? null,
      path: ownedPath,
    })),
  );
}

function getChangePath(change: ArtifactChange): string {
  return change.status === 'delete' ? change.path : change.artifact.path;
}

function validateChanges(
  namespace: LiminaArtifactNamespace,
  changes: readonly ArtifactChange[],
  scope?: BuildArtifactScope,
): Set<string> {
  const deleted = new Set<string>();
  for (const change of changes) {
    const relative = toOwnedArtifactRelativePath(
      namespace,
      getChangePath(change),
      scope,
    );
    // Keep the validated path fixed without eagerly reading staged content.
    if (change.status === 'delete') deleted.add(relative);
    else Object.freeze(change.artifact);
    Object.freeze(change);
  }
  return deleted;
}

function normalizeOwnedPaths(
  namespace: LiminaArtifactNamespace,
  ownedPaths: readonly string[],
  scope?: BuildArtifactScope,
): string[] {
  return ownedPaths
    .map((ownedPath) =>
      toOwnedArtifactRelativePath(namespace, ownedPath, scope),
    )
    .sort(compareCodeUnits);
}

function sortChanges(changes: readonly ArtifactChange[]): ArtifactChange[] {
  return [...changes].sort((left, right) =>
    compareCodeUnits(getChangePath(left), getChangePath(right)),
  );
}

export function createRevisionedArtifactPlan(
  namespace: LiminaArtifactNamespace,
  changes: readonly ArtifactChange[],
  options: {
    readonly baseOwnedPaths: readonly string[];
    readonly baseRevision: MaterializationRevision;
    readonly ownedPaths: readonly string[];
    readonly scope?: BuildArtifactScope;
  },
): ArtifactPlan {
  assertLiminaArtifactNamespace(namespace);
  const { scope } = options;
  assertArtifactScope(scope, namespace);
  const deletedPaths = validateChanges(namespace, changes, scope);
  const relativeOwnedPaths = normalizeOwnedPaths(
    namespace,
    options.ownedPaths,
    scope,
  ).filter((ownedPath) => !deletedPaths.has(ownedPath));
  const plan = Object.freeze({
    [artifactPlanBrand]: true as const,
    baseOwnedPaths: Object.freeze(
      normalizeOwnedPaths(namespace, options.baseOwnedPaths, scope),
    ),
    baseRevision: options.baseRevision,
    changes: Object.freeze(sortChanges(changes)),
    generationToken: namespace.generationToken,
    ownedPaths: Object.freeze(relativeOwnedPaths),
    scope,
    desiredRevision: createDesiredRevision(
      namespace,
      changes,
      relativeOwnedPaths,
    ),
  });
  authenticatedArtifactPlans.add(plan);
  return plan;
}

export function createRemoteArtifactPlan(
  namespace: LiminaArtifactNamespace,
  options: {
    readonly baseOwnedPaths: readonly string[];
    readonly baseRevision: MaterializationRevision;
    readonly desiredRevision: MaterializationRevision;
    readonly ownedPaths: readonly string[];
    readonly scope?: BuildArtifactScope;
  },
): ArtifactPlan {
  assertLiminaArtifactNamespace(namespace);
  const { scope } = options;
  assertArtifactScope(scope, namespace);
  const relativeOwnedPaths = normalizeOwnedPaths(
    namespace,
    options.ownedPaths,
    scope,
  );
  const plan = Object.freeze({
    [artifactPlanBrand]: true as const,
    baseOwnedPaths: Object.freeze(
      normalizeOwnedPaths(namespace, options.baseOwnedPaths, scope),
    ),
    baseRevision: options.baseRevision,
    changes: Object.freeze([]),
    generationToken: namespace.generationToken,
    ownedPaths: Object.freeze(relativeOwnedPaths),
    desiredRevision: options.desiredRevision,
    scope,
  });
  authenticatedArtifactPlans.add(plan);
  remoteArtifactPlans.add(plan);
  return plan;
}

export function isRemoteArtifactPlan(plan: ArtifactPlan): boolean {
  return remoteArtifactPlans.has(plan);
}

export function assertArtifactPlan(plan: ArtifactPlan): void {
  if (!authenticatedArtifactPlans.has(plan)) {
    throw new Error('Unauthenticated generated artifact plan.');
  }
}
