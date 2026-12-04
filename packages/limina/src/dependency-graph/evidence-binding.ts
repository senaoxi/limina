import { isNamedWorkspacePackage } from '#core/workspace/actions';
import { compareCodeUnits } from '#utils/collections';
import { isPathInsideDirectory, toRelativePath } from '#utils/path';
import type { ProjectDependencyCollection } from '../core/project-dependencies/contracts';
import { reserveEvidenceBytes } from '../utils/evidence-budget';
import type {
  DependencyGraphDocument,
  DependencyGraphEdge,
  DependencyGraphEvidence,
} from './model';
import type { DependencyGraphCollectionContext } from './runner';

function fail(): never {
  throw new Error(
    'Dependency graph v1 output differs from its source and artifact evidence.',
  );
}

function compareEvidence(
  left: DependencyGraphEvidence,
  right: DependencyGraphEvidence,
): number {
  return (
    compareCodeUnits(left.importer, right.importer) ||
    compareCodeUnits(left.specifier, right.specifier) ||
    compareCodeUnits(left.resolvedPath, right.resolvedPath)
  );
}

function bindNodes(
  context: DependencyGraphCollectionContext,
  graph: DependencyGraphDocument,
): Map<string, DependencyGraphDocument['nodes'][number]> {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  let count = 0;
  for (const entry of context.workspacePackages) {
    if (!isNamedWorkspacePackage(entry)) continue;
    const node = nodes.get(`pkg:${entry.name}`);
    if (
      node?.kind !== 'package' ||
      node.name !== entry.name ||
      node.path !== toRelativePath(context.config.rootDir, entry.directory)
    )
      fail();
    count++;
  }
  if (count !== nodes.size || count !== graph.nodes.length) fail();
  return nodes;
}

export class DependencyGraphEvidenceBinding {
  readonly #context: DependencyGraphCollectionContext;
  readonly #bound = new WeakMap<
    DependencyGraphEvidence,
    DependencyGraphEvidence & Pick<DependencyGraphEdge, 'from' | 'kind' | 'to'>
  >();
  readonly #reservation = reserveEvidenceBytes('merge', 0);
  #count = 0;

  constructor(context: DependencyGraphCollectionContext) {
    this.#context = context;
  }

  observe(collection: ProjectDependencyCollection): void {
    const context = this.#context;
    for (const dependency of collection.dependencies) {
      const { filePath, specifier } = dependency.importRecord;
      const targetPath = dependency.resolvedFilePath;
      const from = context.workspaceLookup.findPackageForFile(filePath);
      const to = context.workspaceLookup.findPackageForFile(targetPath);
      if (from === null || to === null || from.directory === to.directory)
        continue;
      const physical = context.pathIndex.classifyPath(targetPath).canonicalPath;
      const kind = context.fileOwnerLookup.has(targetPath)
        ? 'source'
        : context.outputRoots.some((root) =>
              isPathInsideDirectory(physical, root),
            )
          ? 'artifact'
          : undefined;
      if (
        kind === undefined ||
        (context.view !== 'all' && context.view !== kind)
      )
        continue;
      if (!isNamedWorkspacePackage(from) || !isNamedWorkspacePackage(to))
        continue;
      const fromId = `pkg:${from.name}`;
      const toId = `pkg:${to.name}`;
      const edge = context.edgesByKey.get(`${kind}\0${fromId}\0${toId}`);
      if (edge?.kind !== kind || edge.from !== fromId || edge.to !== toId)
        fail();
      const importer = toRelativePath(context.config.rootDir, filePath);
      const resolvedPath = toRelativePath(context.config.rootDir, targetPath);
      const evidence = edge.evidence.find(
        (entry) =>
          entry.importer === importer &&
          entry.resolvedPath === resolvedPath &&
          entry.specifier === specifier,
      );
      if (evidence === undefined) fail();
      if (this.#bound.has(evidence)) continue;
      this.#reservation.resize((this.#count + 1) * 160);
      this.#bound.set(evidence, {
        from: fromId,
        to: toId,
        kind,
        importer,
        resolvedPath,
        specifier,
      });
      this.#count++;
    }
  }

  assertBound(graph: DependencyGraphDocument): void {
    const context = this.#context;
    if (
      graph.schemaVersion !== 1 ||
      graph.rootDir !== '.' ||
      graph.view !== context.view
    )
      fail();
    const nodes = bindNodes(context, graph);
    let count = 0;
    let previous: DependencyGraphEdge | undefined;
    for (const edge of graph.edges) {
      if (
        (previous !== undefined &&
          (compareCodeUnits(previous.from, edge.from) ||
            compareCodeUnits(previous.to, edge.to) ||
            compareCodeUnits(previous.kind, edge.kind)) >= 0) ||
        edge.from === edge.to ||
        !nodes.has(edge.from) ||
        !nodes.has(edge.to) ||
        edge.evidence.length === 0
      )
        fail();
      for (const [index, evidence] of edge.evidence.entries()) {
        const owner = this.#bound.get(evidence);
        if (
          owner?.kind !== edge.kind ||
          owner.from !== edge.from ||
          owner.to !== edge.to ||
          compareEvidence(owner, evidence) !== 0 ||
          (index > 0 &&
            compareEvidence(edge.evidence[index - 1]!, evidence) >= 0)
        )
          fail();
        count++;
      }
      previous = edge;
    }
    if (count !== this.#count) fail();
  }

  dispose(): void {
    this.#reservation.release();
  }
}
