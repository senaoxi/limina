import { createHash } from 'node:crypto';
import path from 'pathe';
import {
  ArtifactNamespaceContainmentError,
  type LiminaArtifactNamespace,
  normalizeArtifactAbsolutePath,
  toArtifactNamespaceRelativePath,
} from './namespace-core';

export interface BuildArtifactScope {
  readonly checkerName: string;
  readonly directory: string;
  readonly key: string;
  readonly sourceConfigPath: string;
}

const authenticatedRoots = new WeakMap<BuildArtifactScope, string>();
const targetSubtree = /^tsconfig\/checkers\/[^/]+\/outputs\/targets(?:\/|$)/iu;
export const materializationLedgerRelativePath =
  '.state/generated-artifacts/manifest.json';
export const materializationMarkerRelativePath =
  '.state/generated-artifacts/in-progress.json';

export function createBuildArtifactScope(options: {
  readonly checkerName: string;
  readonly rootDir: string;
  readonly sourceConfigPath: string;
}): BuildArtifactScope {
  const { checkerName } = options;
  if (
    typeof checkerName !== 'string' ||
    !/^[a-z][a-z0-9-]*$/u.test(checkerName)
  ) {
    throw new ArtifactNamespaceContainmentError('Invalid build checker name.');
  }
  const root = normalizeArtifactAbsolutePath(options.rootDir);
  const sourceConfigPath = path.resolve(root, options.sourceConfigPath);
  const key = createHash('sha256')
    .update(
      `build-v1\0${checkerName}\0${path.relative(root, sourceConfigPath)}`,
    )
    .digest('hex');
  const scope = Object.freeze({
    checkerName,
    directory: `tsconfig/checkers/${checkerName}/outputs/targets/${key}`,
    key,
    sourceConfigPath,
  });
  authenticatedRoots.set(scope, root);
  return scope;
}

export function assertArtifactScope(
  scope: BuildArtifactScope | undefined,
  namespace?: LiminaArtifactNamespace,
): void {
  if (scope === undefined) return;
  const root = authenticatedRoots.get(scope);
  if (root === undefined || (namespace && root !== namespace.configRootDir)) {
    throw new ArtifactNamespaceContainmentError(
      'Unauthenticated generated-artifact scope for this workspace.',
    );
  }
}

// A compiler surviving the CLI must keep its generated configs immutable.
// Output and build-info overlap is checked separately, across all scopes.
export function checkerConfigRoot(
  namespace: LiminaArtifactNamespace,
  scope?: BuildArtifactScope,
): string {
  assertArtifactScope(scope, namespace);
  return scope
    ? path.join(namespace.canonicalRootDir, scope.directory)
    : namespace.canonicalRootDir;
}

export function getMaterializationLedgerRelativePath(
  scope?: BuildArtifactScope,
): string {
  assertArtifactScope(scope);
  return scope === undefined
    ? materializationLedgerRelativePath
    : `${scope.directory}/${materializationLedgerRelativePath}`;
}

// Full-graph plans predate target builds. Neither owner may adopt the other's
// paths through a staged change, a stale ledger, or an interrupted write.
export function toOwnedArtifactRelativePath(
  namespace: LiminaArtifactNamespace,
  absolutePath: string,
  scope?: BuildArtifactScope,
): string {
  assertArtifactScope(scope, namespace);
  const relative = toArtifactNamespaceRelativePath(namespace, absolutePath);
  // Mutations use the original spelling. A parent step across a link may
  // reach a different owner than the lexically normalized destination.
  if (/(?:^|[/\\])\.\.(?:[/\\]|$)/u.test(absolutePath)) {
    throw new ArtifactNamespaceContainmentError(
      `Ambiguous generated-artifact ownership scope: ${absolutePath}.`,
    );
  }
  if (scope === undefined) {
    if (
      !targetSubtree.test(relative) &&
      relative.toLowerCase() !== materializationMarkerRelativePath
    )
      return relative;
  } else if (relative.startsWith(`${scope.directory}/`)) {
    const local = relative.slice(scope.directory.length + 1);
    if (
      local === materializationLedgerRelativePath ||
      !/^\.state(?:\/|$)/iu.test(local)
    )
      return relative;
  }
  throw new ArtifactNamespaceContainmentError(
    `Generated-artifact path escapes its ownership scope: ${relative}.`,
  );
}
