// The boundary is always complete. The work set may be sparse.
export interface ProjectBoundary {
  readonly path: string;
  readonly files: readonly string[];
}

export interface FactSignature {
  readonly digest: string;
  readonly targets: readonly string[];
  readonly outgoing?: string;
  readonly resources?: readonly string[];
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
  implementations: ReadonlySet<string>,
): ImpactIndex {
  const consumers = new Map<string, Set<string>>();
  const dependents = new Map<string, Set<string>>();
  for (const project of projects) {
    for (const file of project.files) add(consumers, file, project.path);
  }
  for (const [project, row] of signatures) {
    for (const file of row.targets) {
      const providers = consumers.get(file);
      if (!providers) continue;
      for (const provider of providers) {
        if (provider !== project) add(dependents, provider, project);
      }
    }
  }
  for (const [project, row] of signatures) {
    for (const file of row.targets)
      if (!implementations.has(file)) add(consumers, file, project);
    if (row.resources)
      for (const file of row.resources) add(consumers, file, project);
  }
  return { consumers, dependents };
}

export function affectedProjects(
  index: ImpactIndex,
  changes: Iterable<string>,
): Set<string> | undefined {
  const affected = new Set<string>();
  for (const file of changes) {
    const consumers = index.consumers.get(file);
    if (!consumers) return undefined;
    for (const project of consumers) affected.add(project);
  }
  return affected;
}

export function hasSameTargets(
  prior: FactSignature | undefined,
  current: FactSignature,
): boolean {
  return (
    prior?.resources?.length === current.resources?.length &&
    (prior?.resources?.every(
      (file, index) => file === current.resources?.[index],
    ) ??
      true) &&
    prior?.targets.length === current.targets.length &&
    prior.targets.every((target, index) => target === current.targets[index])
  );
}

// All rows in a batch come from the same qualified snapshot. A cycle or a
// second incoming edge cannot make a row already collected here more current.
export function affectedConsumers(
  index: ImpactIndex,
  batch: ReadonlySet<string>,
  previous: ReadonlyMap<string, FactSignature>,
  collected: ReadonlyMap<string, FactSignature>,
  impact?: { changed: number; consumers: number },
): Set<string> {
  const next = new Set<string>();
  for (const project of batch) {
    const prior = previous.get(project);
    const current = collected.get(project);
    if (!current) throw new Error('Incomplete governance fact collection.');
    if (
      current.outgoing === undefined
        ? prior?.digest === current.digest && hasSameTargets(prior, current)
        : current.outgoing === prior?.outgoing
    )
      continue;
    const consumers = index.dependents.get(project);
    if (impact) {
      impact.changed++;
      impact.consumers += consumers?.size ?? 0;
    }
    if (!consumers) continue;
    for (const consumer of consumers)
      if (!collected.has(consumer)) next.add(consumer);
  }
  return next;
}
