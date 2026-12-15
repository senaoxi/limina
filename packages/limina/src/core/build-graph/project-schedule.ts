import { analysisHash } from '#utils/analysis-hash';
import { residentAnalysis } from '#utils/resident-analysis';
import { currentProfile } from '../../application/analysis/observability';
import { canProject } from '../analysis-cache/resident-projection';
import type { ProjectDependencyCaches } from '../project-dependencies/contracts';
import { getWorkspaceSourceBoundarySnapshotIdentity } from '../project-dependencies/identity';
import type { WorkspaceSourceBoundary } from '../typescript-semantic';
import type { CheckerOwnershipDiscovery } from './checker-ownership-discovery';
import { declarationDependencyTarget } from './checker-ownership-fact-qualification';
import type { CheckerDependencyFact } from './checker-ownership-types';
import type { FileOwnerLookup } from './file-owner-lookup';

interface ProjectNode {
  readonly providers: ReadonlySet<string>;
  readonly sources: ReadonlyMap<string, string | undefined>;
  readonly inputs: ReadonlySet<string>;
}
interface Topology {
  readonly order: readonly string[];
  readonly nodes: ReadonlyMap<string, ProjectNode>;
  readonly consumers: ReadonlyMap<string, ReadonlySet<string>>;
}
interface Schedule {
  readonly inspection: Iterable<string>;
  readonly order: readonly string[];
  readonly dirty: ReadonlySet<string>;
  commit?: (
    results: ReadonlyMap<string, { facts: readonly CheckerDependencyFact[] }>,
    pending: ReadonlyMap<string, unknown>,
  ) => void;
}

function providerOrder(nodes: ReadonlyMap<string, ProjectNode>): string[] {
  const dependents = new Map<string, string[]>();
  const remaining = new Map<string, number>();
  const order: string[] = [];
  for (const [path, node] of nodes) {
    for (const provider of node.providers) {
      const users = dependents.get(provider) ?? [];
      users.push(path);
      dependents.set(provider, users);
    }
    if (node.providers.size > 0) remaining.set(path, node.providers.size);
    else order.push(path);
  }
  let cursor = 0;
  while (cursor < order.length) {
    const users = dependents.get(order[cursor++]);
    if (!users) continue;
    for (const user of users) {
      const count = remaining.get(user)! - 1;
      if (count) remaining.set(user, count);
      else {
        remaining.delete(user);
        order.push(user);
      }
    }
  }
  // Cycles must still reach the normal graph diagnostics.
  for (const path of remaining.keys()) order.push(path);
  return order;
}

// A file edit can leave the dependency relation and the set of watched
// paths intact. Only replace the reverse buckets that actually changed.
function updateSubscribers(
  previous: Topology | undefined,
  path: string,
  next: ReadonlySet<string>,
  changed: Map<string, ReadonlySet<string>> | undefined,
) {
  const old = previous?.nodes.get(path)?.inputs;
  if (old && old.size === next.size && old.isSubsetOf(next)) return changed;
  const result = changed ?? new Map(previous?.consumers);
  const originals = old ?? [];
  for (const file of originals) {
    if (next.has(file)) continue;
    const users = new Set(result.get(file));
    users.delete(path);
    if (users.size > 0) result.set(file, users);
    else result.delete(file);
  }
  for (const file of next) {
    if (!old?.has(file)) result.set(file, new Set(result.get(file)).add(path));
  }
  return result;
}

interface Workspace {
  discovery: CheckerOwnershipDiscovery;
  membership: FileOwnerLookup;
  projectDependencyCaches: ProjectDependencyCaches;
  workspaceSourceBoundary: WorkspaceSourceBoundary;
}

// The previous topology determines evaluation order only. The current
// discovery and compiler proofs remain authoritative, even for quiet paths.
export function projectSchedule(
  workspace: Workspace,
  configs: readonly string[],
  isConsumer: boolean,
): Schedule {
  const { projectDependencyCaches: caches, discovery, membership } = workspace;
  const cache = caches.analysisCache;
  const dirty = new Set<string>();
  if (!canProject(cache))
    return {
      inspection: configs,
      order: configs,
      dirty,
    };
  const resident = residentAnalysis()!;
  const key = analysisHash([
    'project-order',
    cache.identity,
    cache.configVersion,
    isConsumer,
    configs,
    caches.subscriptionPlan?.capabilities,
    caches.subscriptionPlan?.products,
    getWorkspaceSourceBoundarySnapshotIdentity(
      workspace.workspaceSourceBoundary,
    ),
  ]);
  const prior = resident.borrow<Topology>(key);
  const notified = resident.pendingProjects(key);
  const candidates = new Set(notified);
  if (prior) {
    for (const file of cache.inputs.changedPaths) {
      const projects = prior.consumers.get(file);
      if (!projects) continue;
      for (const path of projects) {
        candidates.add(path);
        const before = prior.nodes.get(path)?.sources.get(file);
        const now = cache.inputs.observedContent(file);
        if (before !== undefined && now !== undefined && before !== now)
          dirty.add(path);
      }
    }
  }
  const profile = currentProfile();
  profile?.metric(
    'graph.locked-projects.notified',
    profile.currentScope,
    'calls',
    notified.size,
  );
  const order = prior?.order ?? configs;
  return {
    inspection:
      candidates.size > 0 ? new Set([...candidates, ...order]) : order,
    order,
    dirty,
    commit(results, pending) {
      if (prior && pending.size === 0 && notified.size === 0) return;
      const nodes = new Map(prior?.nodes);
      let changed: Map<string, ReadonlySet<string>> | undefined;
      let shouldReorder = !prior;
      const updated = prior ? pending.keys() : configs;
      for (const path of updated) {
        const previous = prior?.nodes.get(path);
        const project = discovery.frozenProjectsByConfigPath.get(path)?.project;
        if (!project) return;
        const sources = new Map<string, string | undefined>();
        const inputs = new Set([path]);
        const providers = new Set<string>();
        for (const file of project.fileNames) {
          inputs.add(file);
          sources.set(file, cache.inputs.observedContent(file));
        }
        for (const fact of results.get(path)!.facts) {
          if (fact.physicalTargetPath) inputs.add(fact.physicalTargetPath);
          const target = declarationDependencyTarget(fact, membership);
          if (target && target !== path && results.has(target))
            providers.add(target);
        }
        if (
          !previous ||
          providers.size !== previous.providers.size ||
          !providers.isSubsetOf(previous.providers)
        )
          shouldReorder = true;
        changed = updateSubscribers(prior, path, inputs, changed);
        nodes.set(path, { sources, providers, inputs });
      }
      const topology: Topology = {
        nodes,
        consumers: changed ?? prior?.consumers ?? new Map(),
        order: shouldReorder ? providerOrder(nodes) : order,
      };
      if (shouldReorder)
        profile?.metric(
          'graph.locked-projects.reordered',
          profile.currentScope,
          'calls',
          1,
        );
      if (changed)
        profile?.metric(
          'graph.locked-projects.reindexed',
          profile.currentScope,
          'calls',
          1,
        );
      const bytes = nodes.size * 256 + topology.consumers.size * 96;
      resident.retainSchedule(key, topology, bytes, topology.consumers);
    },
  };
}
