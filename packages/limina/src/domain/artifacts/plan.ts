import { compareCodeUnits } from '#utils/collections';
import { createHash } from 'node:crypto';
import {
  identifier,
  type MaterializationRevision,
} from '../shared/identifiers';
import type {
  ArtifactRevisionContent,
  BoundArtifactByteSource,
} from './content';
import type { ArtifactNamespaceGenerationToken } from './namespace-core';
import {
  assertArtifactPathLexicallyContained,
  assertLiminaArtifactNamespace,
  type LiminaArtifactNamespace,
  toArtifactNamespaceRelativePath,
} from './namespace-core';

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

function assertChangesContained(
  namespace: LiminaArtifactNamespace,
  changes: readonly ArtifactChange[],
): void {
  for (const change of changes) {
    assertArtifactPathLexicallyContained(namespace, getChangePath(change));
  }
}

function collectDeletedPaths(
  namespace: LiminaArtifactNamespace,
  changes: readonly ArtifactChange[],
): Set<string> {
  return new Set(
    changes.flatMap((change) =>
      change.status === 'delete'
        ? [toArtifactNamespaceRelativePath(namespace, change.path)]
        : [],
    ),
  );
}

function normalizeOwnedPaths(options: {
  deletedPaths: ReadonlySet<string>;
  namespace: LiminaArtifactNamespace;
  ownedPaths: readonly string[];
}): string[] {
  return options.ownedPaths
    .map((ownedPath) =>
      toArtifactNamespaceRelativePath(options.namespace, ownedPath),
    )
    .filter((ownedPath) => !options.deletedPaths.has(ownedPath))
    .sort(compareCodeUnits);
}

function normalizeBaseOwnedPaths(
  namespace: LiminaArtifactNamespace,
  ownedPaths: readonly string[],
): string[] {
  return ownedPaths
    .map((ownedPath) => toArtifactNamespaceRelativePath(namespace, ownedPath))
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
  },
): ArtifactPlan {
  assertLiminaArtifactNamespace(namespace);
  assertChangesContained(namespace, changes);
  const deletedPaths = collectDeletedPaths(namespace, changes);
  const relativeOwnedPaths = normalizeOwnedPaths({
    deletedPaths,
    namespace,
    ownedPaths: options.ownedPaths,
  });
  const plan = Object.freeze({
    [artifactPlanBrand]: true as const,
    baseOwnedPaths: Object.freeze(
      normalizeBaseOwnedPaths(namespace, options.baseOwnedPaths),
    ),
    baseRevision: options.baseRevision,
    changes: Object.freeze(sortChanges(changes)),
    generationToken: namespace.generationToken,
    ownedPaths: Object.freeze(relativeOwnedPaths),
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
  },
): ArtifactPlan {
  assertLiminaArtifactNamespace(namespace);
  const relativeOwnedPaths = normalizeOwnedPaths({
    deletedPaths: new Set(),
    namespace,
    ownedPaths: options.ownedPaths,
  });
  const plan = Object.freeze({
    [artifactPlanBrand]: true as const,
    baseOwnedPaths: Object.freeze(
      normalizeBaseOwnedPaths(namespace, options.baseOwnedPaths),
    ),
    baseRevision: options.baseRevision,
    changes: Object.freeze([]),
    generationToken: namespace.generationToken,
    ownedPaths: Object.freeze(relativeOwnedPaths),
    desiredRevision: options.desiredRevision,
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
