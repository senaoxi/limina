import { analysisHash } from '#utils/analysis-hash';
import { residentAnalysis } from '#utils/resident-analysis';
import { currentProfile } from '../../application/analysis/observability';
import { canProject } from '../analysis-cache/resident-projection';
import type { ProjectDependencyCaches } from '../project-dependencies/contracts';
import { getWorkspaceSourceBoundarySnapshotIdentity } from '../project-dependencies/identity';
import type { WorkspaceSourceBoundary } from '../typescript-semantic';
import type { CheckerOwnershipDiscovery } from './checker-ownership-discovery';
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
  commit: (
    results: ReadonlyMap<string, { facts: readonly CheckerDependencyFact[] }>,
    pending: ReadonlyMap<string, unknown>,
  ) => void;
}

function indexProjects(nodes: ReadonlyMap<string, ProjectNode>): Topology {
  const consumers = new Map<string, Set<string>>();
  const dependents = new Map<string, string[]>();
  const remaining = new Map<string, number>();
  const order: string[] = [];
  for (const [path, node] of nodes) {
    for (const file of node.inputs) {
      const set = consumers.get(file) ?? new Set<string>();
      set.add(path);
      consumers.set(file, set);
    }
    for (const provider of node.providers) {
      const users = dependents.get(provider) ?? [];
      users.push(path);
      dependents.set(provider, users);
    }
    if (node.providers.size) remaining.set(path, node.providers.size);
    else order.push(path);
  }
  for (let i = 0; i < order.length; i++) {
    for (const user of dependents.get(order[i]) ?? []) {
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
  return { nodes, order, consumers };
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
  consumer: boolean,
): Schedule {
  const { projectDependencyCaches: caches, discovery, membership } = workspace;
  const cache = caches.analysisCache;
  const dirty = new Set<string>();
  if (!canProject(cache))
    return { inspection: configs, order: configs, dirty, commit: () => {} };
  const resident = residentAnalysis()!;
  const key = analysisHash([
    'project-order',
    cache.identity,
    cache.configVersion,
    consumer,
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
      for (const path of prior.consumers.get(file) ?? []) {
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
    inspection: candidates.size ? new Set([...candidates, ...order]) : order,
    order,
    dirty,
    commit(results, pending) {
      if (!pending.size && prior && !notified.size) return;
      const nodes = new Map<string, ProjectNode>();
      for (const path of configs) {
        const previous = prior?.nodes.get(path);
        if (previous && !pending.has(path)) {
          nodes.set(path, previous);
          continue;
        }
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
          const target = fact.physicalTargetPath;
          if (!target) continue;
          inputs.add(target);
          for (const owner of membership.get(target) ?? [])
            if (owner !== path && results.has(owner)) providers.add(owner);
        }
        nodes.set(path, { sources, providers, inputs });
      }
      const topology = indexProjects(nodes);
      const bytes = nodes.size * 256 + topology.consumers.size * 96;
      resident.retainSchedule(key, topology, bytes, topology.consumers);
    },
  };
}
