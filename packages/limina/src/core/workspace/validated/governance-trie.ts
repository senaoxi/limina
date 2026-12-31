import { normalizedBaseName, normalizedParentDirectory } from '#utils/path';
import {
  directorySegmentPattern,
  skippedDiscoveryDirectories,
} from '../../discovery-patterns';
import type { WorkspaceRegionBoundary } from '../regions';
import type {
  WorkspaceIndexMetricsRecorder,
  WorkspacePackageIdentity,
  WorkspacePathClassification,
} from './types';

export interface GovernanceTrieNode {
  readonly segment: string;
  children: GovernanceTrieNode | Map<string, GovernanceTrieNode> | undefined;
  owner: WorkspacePackageIdentity | null;
  boundary: WorkspaceRegionBoundary | null;
  output?: WorkspacePathClassification['output'];
}

export interface GovernanceTrieEvent {
  activation?: WorkspacePackageIdentity;
  cuts?: Map<string, WorkspaceRegionBoundary>;
}

export type GovernanceTrieEvents = Map<GovernanceTrieNode, GovernanceTrieEvent>;

export function createGovernanceTrieNode(segment: string): GovernanceTrieNode {
  // A unary edge still consumes exactly one segment. Only branching needs a
  // Map; source-directory depth must not allocate retained governance nodes.
  return { boundary: null, children: undefined, owner: null, segment };
}

function pathEndWithoutTrailingSlash(canonicalPath: string): number {
  const { length } = canonicalPath;
  return length > 0 && canonicalPath.codePointAt(length - 1) === 47
    ? length - 1
    : length;
}

function findSingleChildSlice(
  child: GovernanceTrieNode,
  canonicalPath: string,
  start: number,
  segmentLength: number,
): GovernanceTrieNode | undefined {
  return child.segment.length === segmentLength &&
    canonicalPath.startsWith(child.segment, start)
    ? child
    : undefined;
}

function findChildSlice(
  node: GovernanceTrieNode,
  canonicalPath: string,
  start: number,
  segmentEnd: number,
): GovernanceTrieNode | undefined {
  const { children } = node;
  if (children === undefined) return undefined;
  return children instanceof Map
    ? children.get(canonicalPath.slice(start, segmentEnd))
    : findSingleChildSlice(children, canonicalPath, start, segmentEnd - start);
}

function attachChild(
  node: GovernanceTrieNode,
  child: GovernanceTrieNode,
): void {
  const children = node.children;
  if (children === undefined) node.children = child;
  else if (children instanceof Map) children.set(child.segment, child);
  else {
    node.children = new Map([
      [children.segment, children],
      [child.segment, child],
    ]);
  }
}

function getOrCreateChildSlice(
  node: GovernanceTrieNode,
  canonicalPath: string,
  start: number,
  segmentEnd: number,
): GovernanceTrieNode {
  const existing = findChildSlice(node, canonicalPath, start, segmentEnd);
  if (existing !== undefined) return existing;
  const child = createGovernanceTrieNode(
    canonicalPath.slice(start, segmentEnd),
  );
  attachChild(node, child);
  return child;
}

export function insertGovernancePath(
  root: GovernanceTrieNode,
  canonicalPath: string,
): GovernanceTrieNode {
  // Keep '' for POSIX roots and the drive for Windows. The synthetic root is
  // independent of config.rootDir, including for external activated packages.
  const end = pathEndWithoutTrailingSlash(canonicalPath);
  let node = root;
  let start = 0;
  for (;;) {
    const slash = canonicalPath.indexOf('/', start);
    const isLast = slash === -1 || slash >= end;
    const segmentEnd = isLast ? end : slash;
    node = getOrCreateChildSlice(node, canonicalPath, start, segmentEnd);
    if (isLast) return node;
    start = slash + 1;
  }
}

export function getGovernanceEvent(
  events: GovernanceTrieEvents,
  node: GovernanceTrieNode,
): GovernanceTrieEvent {
  let event = events.get(node);
  if (event === undefined) {
    event = {};
    events.set(node, event);
  }
  return event;
}

function restoreCut(
  activeCuts: Map<string, WorkspaceRegionBoundary>,
  owner: string,
  previous: WorkspaceRegionBoundary | undefined,
): void {
  if (previous === undefined) activeCuts.delete(owner);
  else activeCuts.set(owner, previous);
}

function pushCuts(
  cuts: ReadonlyMap<string, WorkspaceRegionBoundary>,
  activeCuts: Map<string, WorkspaceRegionBoundary>,
): () => void {
  const previousCuts = new Map<string, WorkspaceRegionBoundary | undefined>();
  for (const [owner, boundary] of cuts) {
    previousCuts.set(owner, activeCuts.get(owner));
    activeCuts.set(owner, boundary);
  }
  return () => {
    for (const [owner, previous] of previousCuts)
      restoreCut(activeCuts, owner, previous);
  };
}

function applyCuts(
  event: GovernanceTrieEvent | undefined,
  activeCuts: Map<string, WorkspaceRegionBoundary>,
): (() => void) | undefined {
  const cuts = event?.cuts;
  return cuts === undefined ? undefined : pushCuts(cuts, activeCuts);
}

function findActiveBoundary(
  identity: WorkspacePackageIdentity | null,
  activeCuts: ReadonlyMap<string, WorkspaceRegionBoundary>,
): WorkspaceRegionBoundary | null {
  return identity === null
    ? null
    : (activeCuts.get(identity.canonicalDirectory) ?? null);
}

export function childNodes(
  node: GovernanceTrieNode,
): Iterable<GovernanceTrieNode> {
  if (node.children instanceof Map) return node.children.values();
  return node.children === undefined ? [] : [node.children];
}

function activatedIdentity(
  event: GovernanceTrieEvent | undefined,
  inherited: WorkspacePackageIdentity | null,
): WorkspacePackageIdentity | null {
  return event?.activation ?? inherited;
}

interface PrecomputeState {
  activeCuts: Map<string, WorkspaceRegionBoundary>;
  events: GovernanceTrieEvents;
  identity: WorkspacePackageIdentity | null;
}

function precomputeNode(
  node: GovernanceTrieNode,
  state: PrecomputeState,
): void {
  const event = state.events.get(node);
  const identity = activatedIdentity(event, state.identity);
  const restore = applyCuts(event, state.activeCuts);
  // Activation precedes same-root cuts. Keep attribution after a cut, so a
  // deeper cut of that owner still wins and another activation can re-enter.
  // Canonical relocation can also put an owner's cut above its activation.
  node.boundary = findActiveBoundary(identity, state.activeCuts);
  assignOwner(node, identity);
  for (const child of childNodes(node)) {
    // A package can re-enter after a scope cut, but never restore source
    // ownership inside an output. Retain the closest declaration for errors.
    if (node.output) child.output ??= node.output;
    precomputeNode(child, { ...state, identity });
  }
  restore?.();
}

function assignOwner(
  node: GovernanceTrieNode,
  identity: WorkspacePackageIdentity | null,
): void {
  node.owner = node.boundary === null ? identity : null;
}

export function precomputeGovernanceState(
  root: GovernanceTrieNode,
  events: GovernanceTrieEvents,
): void {
  precomputeNode(root, { activeCuts: new Map(), events, identity: null });
  // Neither construction events nor owner-attribution stacks escape into the
  // index. Effective owner/boundary live inline, without another object/node.
}

function recordSegmentVisit(
  metrics: WorkspaceIndexMetricsRecorder | undefined,
): void {
  metrics?.record({
    kind: 'package-boundary',
    name: 'workspace-path-trie-segment-visit',
    provider: 'workspace-path-index',
  });
}

function findDeepestNode(
  root: GovernanceTrieNode,
  canonicalPath: string,
  metrics?: WorkspaceIndexMetricsRecorder,
): GovernanceTrieNode {
  const end = pathEndWithoutTrailingSlash(canonicalPath);
  let node = root;
  let start = 0;
  for (;;) {
    if (metrics !== undefined) recordSegmentVisit(metrics);
    const { children } = node;
    if (children === undefined) break;
    const slash = canonicalPath.indexOf('/', start);
    const isLast = slash === -1 || slash >= end;
    const segmentEnd = isLast ? end : slash;
    const child =
      children instanceof Map
        ? children.get(canonicalPath.slice(start, segmentEnd))
        : findSingleChildSlice(
            children,
            canonicalPath,
            start,
            segmentEnd - start,
          );
    if (child === undefined) break;
    node = child;
    if (isLast) break;
    start = slash + 1;
  }
  return node;
}

const skippedDirectory = directorySegmentPattern(
  skippedDiscoveryDirectories,
  'u',
);

function hasActivatedPackageLink(
  root: GovernanceTrieNode,
  file: string,
  projections: ReadonlyMap<string, string>,
  metrics: WorkspaceIndexMetricsRecorder | undefined,
): boolean {
  for (let directory = file; ; ) {
    const physical = projections.get(directory);
    if (
      physical !== undefined &&
      physical !== directory &&
      findDeepestNode(root, physical, metrics).owner?.package.directory ===
        directory
    )
      return true;
    const parent = normalizedParentDirectory(directory);
    if (
      parent === directory ||
      skippedDiscoveryDirectories.has(normalizedBaseName(directory))
    )
      return false;
    directory = parent;
  }
}

export function isSkippedDiscoveryPath(
  root: GovernanceTrieNode,
  file: string,
  metrics: WorkspaceIndexMetricsRecorder | undefined,
  lexicalProjections?: ReadonlyMap<string, string>,
): boolean {
  if (!skippedDirectory.test(file)) return false;
  const { owner } = findDeepestNode(root, file, metrics);
  const isSkipped =
    owner === null ||
    skippedDirectory.test(file.slice(owner.canonicalDirectory.length));
  return (
    isSkipped &&
    (!lexicalProjections ||
      !hasActivatedPackageLink(root, file, lexicalProjections, metrics))
  );
}

export function classifyGovernancePath(options: {
  canonicalPath: string;
  compilerPath?: string;
  metrics?: WorkspaceIndexMetricsRecorder;
  root: GovernanceTrieNode;
}): WorkspacePathClassification {
  const node = findDeepestNode(
    options.root,
    options.canonicalPath,
    options.metrics,
  );
  // A symlink may enter an output or point back out of one. Neither
  // spelling is eligible as a direct input, even if both share a package.
  let output = node.output;
  if (
    !output &&
    options.compilerPath &&
    options.compilerPath !== options.canonicalPath
  )
    output = findDeepestNode(
      options.root,
      options.compilerPath,
      options.metrics,
    ).output;
  return {
    boundary: node.boundary,
    canonicalPath: options.canonicalPath,
    output,
    package: node.owner?.package ?? null,
  };
}
