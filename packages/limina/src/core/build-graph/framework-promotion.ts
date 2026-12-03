import type { CheckerName } from '#config/runner';
import { compareCodeUnits } from '#utils/collections';
import type { ReferenceOccurrenceKey } from '../project-dependencies/reference-purpose-index';
import type {
  CheckerDependencyFact,
  CheckerOwner,
  FrameworkCheckerName,
} from './checker-ownership-types';

const frameworks = [
  'astro',
  'svelte-check',
  'vue-tsc',
] as const satisfies readonly FrameworkCheckerName[];

export interface PromotionRequest {
  readonly from: string;
  readonly to: string;
  readonly key: ReferenceOccurrenceKey;
  readonly eligibility: 'qualified' | 'not-required' | 'unavailable';
  readonly occurrence?: CheckerDependencyFact['importRecord'];
}

interface Witness {
  readonly checker: FrameworkCheckerName;
  readonly path: readonly PromotionRequest[];
}

type PromotionDecision = { readonly configPath: string } & (
  | { readonly state: 'pending' }
  | { readonly state: 'promoted'; readonly checker: FrameworkCheckerName }
  | { readonly state: 'conflict'; readonly witnesses: readonly Witness[] }
);

function compareRequests(
  left: PromotionRequest,
  right: PromotionRequest,
): number {
  return (
    compareCodeUnits(left.to, right.to) ||
    left.key.originalSeq - right.key.originalSeq ||
    compareCodeUnits(left.key.requestId, right.key.requestId) ||
    compareCodeUnits(left.key.contextId, right.key.contextId) ||
    compareCodeUnits(left.key.workId, right.key.workId) ||
    compareCodeUnits(left.key.provenance, right.key.provenance)
  );
}

function addEdge<T>(index: Map<string, T[]>, config: string, edge: T): void {
  const edges = index.get(config);
  if (edges === undefined) index.set(config, [edge]);
  else edges.push(edge);
}

function buildPromotionGraph(
  owners: ReadonlyMap<string, CheckerOwner>,
  requests: readonly PromotionRequest[],
) {
  const pending = owners
    .entries()
    .filter(([, owner]) => owner.kind === 'pending')
    .map(([configPath]) => configPath)
    .toArray()
    .sort(compareCodeUnits);
  const consumersByTarget = new Map<string, string[]>();
  const requestsByConsumer = new Map<string, PromotionRequest[]>();
  const unavailable: PromotionRequest[] = [];
  for (const request of requests) {
    if (owners.get(request.from)?.kind !== 'pending') continue;
    if (request.eligibility === 'unavailable') unavailable.push(request);
    if (
      request.eligibility !== 'qualified' ||
      request.from === request.to ||
      !owners.has(request.to)
    )
      continue;
    addEdge(consumersByTarget, request.to, request.from);
    addEdge(requestsByConsumer, request.from, request);
  }
  for (const outgoing of requestsByConsumer.values())
    outgoing.sort(compareRequests);
  unavailable.sort(
    (left, right) =>
      compareCodeUnits(left.from, right.from) || compareRequests(left, right),
  );
  return { consumersByTarget, requestsByConsumer, pending, unavailable };
}

function distancesToFramework(
  checker: CheckerName,
  owners: ReadonlyMap<string, CheckerOwner>,
  consumersByTarget: ReadonlyMap<string, readonly string[]>,
): ReadonlyMap<string, number> {
  const queue = owners
    .entries()
    .filter(
      ([, owner]) => owner.kind === 'resolved' && owner.checker === checker,
    )
    .map(([configPath]) => configPath)
    .toArray();
  const distances = new Map(queue.map((configPath) => [configPath, 0]));
  let cursor = 0;
  while (cursor < queue.length) {
    const provider = queue[cursor]!;
    cursor += 1;
    const nextDistance = distances.get(provider)! + 1;
    const consumers = consumersByTarget.get(provider) ?? [];
    for (const consumer of consumers) {
      if (distances.has(consumer)) continue;
      distances.set(consumer, nextDistance);
      queue.push(consumer);
    }
  }
  return distances;
}

function shortestWitness(
  consumer: string,
  checker: FrameworkCheckerName,
  distances: ReadonlyMap<string, number>,
  requestsByConsumer: ReadonlyMap<string, readonly PromotionRequest[]>,
): Witness {
  const path: PromotionRequest[] = [];
  let current = consumer;
  for (let distance = distances.get(consumer)!; distance > 0; distance -= 1) {
    const request = requestsByConsumer
      .get(current)!
      .find((candidate) => distances.get(candidate.to) === distance - 1)!;
    path.push(request);
    current = request.to;
  }
  return { checker, path };
}

export function computeFrameworkPromotion(
  owners: ReadonlyMap<string, CheckerOwner>,
  requests: readonly PromotionRequest[],
): {
  readonly decisions: readonly PromotionDecision[];
  readonly unavailable: readonly PromotionRequest[];
} {
  const graph = buildPromotionGraph(owners, requests);
  const reachability = frameworks.map((checker) => ({
    checker,
    distances: distancesToFramework(checker, owners, graph.consumersByTarget),
  }));
  const decisions = graph.pending.map((configPath): PromotionDecision => {
    const reachable = reachability.filter(({ distances }) =>
      distances.has(configPath),
    );
    if (reachable.length === 0) return { configPath, state: 'pending' };
    if (reachable.length === 1)
      return { configPath, state: 'promoted', checker: reachable[0]!.checker };
    return {
      configPath,
      state: 'conflict',
      witnesses: reachable.map(({ checker, distances }) =>
        shortestWitness(
          configPath,
          checker,
          distances,
          graph.requestsByConsumer,
        ),
      ),
    };
  });
  return { decisions, unavailable: graph.unavailable };
}
