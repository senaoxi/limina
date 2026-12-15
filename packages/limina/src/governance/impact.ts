// The boundary is always complete. The work set may be sparse.
export interface ProjectBoundary {
  readonly path: string;
  readonly files: readonly string[];
}

export interface FactSignature {
  readonly digest: string;
  readonly targets: readonly string[];
}

export interface ImpactIndex {
  readonly consumers: ReadonlyMap<string, ReadonlySet<string>>;
  readonly dependents: ReadonlyMap<string, ReadonlySet<string>>;
}

function add(
  index: Map<string, Set<string>>,
  key: string,
  project: string,
): void {
  const group = index.get(key);
  if (group) group.add(project);
  else index.set(key, new Set([project]));
}

export function indexConsumers(
  projects: readonly ProjectBoundary[],
  signatures: ReadonlyMap<string, FactSignature>,
): ImpactIndex {
  const consumers = new Map<string, Set<string>>();
  const dependents = new Map<string, Set<string>>();
  for (const project of projects) {
    for (const file of project.files) add(consumers, file, project.path);
  }
  // Only follow edges that were actually consumed. An external declaration
  // can invalidate its importer, but never becomes a governed project.
  for (const [project, row] of signatures) {
    for (const file of row.targets) {
      const providers = consumers.get(file);
      if (!providers) continue;
      for (const provider of providers) {
        if (provider !== project) add(dependents, provider, project);
      }
    }
  }
  for (const [project, row] of signatures)
    for (const file of row.targets) add(consumers, file, project);
  return { consumers, dependents };
}

export function affectedProjects(
  index: ImpactIndex,
  changes: Iterable<string>,
): Set<string> | undefined {
  const affected = new Set<string>();
  for (const file of changes) {
    const consumers = index.consumers.get(file);
    // Configuration, lookup misses or unknown ambient inputs can affect
    // consumers outside the known positive resolution edges.
    if (!consumers) return undefined;
    for (const project of consumers) affected.add(project);
  }
  const pending = [...affected];
  while (pending.length > 0) {
    const dependents = index.dependents.get(pending.pop()!);
    if (!dependents) continue;
    for (const consumer of dependents) {
      if (affected.has(consumer)) continue;
      affected.add(consumer);
      pending.push(consumer);
    }
  }
  return affected;
}
