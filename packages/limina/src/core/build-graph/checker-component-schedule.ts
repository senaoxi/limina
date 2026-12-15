import { analysisHash } from '#utils/analysis-hash';
import { compareCodeUnits } from '#utils/collections';
import { currentProfile } from '../../application/analysis/observability';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import {
  canProject,
  residentProjection,
} from '../analysis-cache/resident-projection';
import type { CheckerOwnershipDiscovery } from './checker-ownership-discovery';
import { declarationDependencyTarget } from './checker-ownership-fact-qualification';
import type { ColoringInputs } from './checker-ownership-pages';
import type {
  CheckerDependencyFact,
  TypeConfigOwnershipState,
} from './checker-ownership-types';
import type { FileOwnerLookup } from './file-owner-lookup';

interface Relations {
  key: string;
  version: string;
  targets: string[];
}

interface DependencyTargets {
  active?: Relations;
  configs: Set<string>;
  ownership: Map<string, string | undefined>;
}

const targetsByFacts = new WeakMap<
  readonly CheckerDependencyFact[],
  DependencyTargets
>();

function unique(owners?: string[]): string | undefined {
  return owners?.length === 1 ? owners[0] : undefined;
}

// A qualified native target is already present in the fact. Other adapters
// still require this generation's exact compiler membership.
export function projectCheckerTargets(
  facts: readonly CheckerDependencyFact[],
  membership: FileOwnerLookup,
): DependencyTargets {
  const prior = targetsByFacts.get(facts);
  if (
    prior &&
    prior.ownership
      .entries()
      .every(([file, owner]) => unique(membership.get(file)) === owner)
  )
    return prior;

  const configs = new Set<string>();
  const ownership = new Map<string, string | undefined>();
  const lookup = {
    get(file: string) {
      const owners = membership.get(file);
      ownership.set(file, unique(owners));
      return owners;
    },
  };
  let isImmutable = Object.isFrozen(facts);
  for (const fact of facts) {
    if (fact.supplementalAssessment) isImmutable = false;
    const target = declarationDependencyTarget(fact, lookup);
    if (target !== null) configs.add(target);
  }
  const result: DependencyTargets = { configs, ownership };
  if (isImmutable) targetsByFacts.set(facts, result);
  return result;
}

function activeTargets(
  inputs: DependencyTargets,
  eligible: ReadonlySet<string>,
  key: string,
  additional: readonly string[],
): Relations {
  if (inputs.active?.key === key) return inputs.active;
  const configs =
    additional.length > 0
      ? inputs.configs.union(new Set(additional))
      : inputs.configs;
  const targets = [...configs.intersection(eligible)].sort(compareCodeUnits);
  inputs.active = { key, version: analysisHash(targets), targets };
  return inputs.active;
}

interface Member
  extends Pick<
    TypeConfigOwnershipState,
    'configPath' | 'localOwner' | 'evidence'
  > {
  component: string;
  version: string;
}

interface ComponentSchedule {
  pending: Set<string>;
  record(component: readonly string[]): void;
  commit(): void;
}

function metric(project: string, kind: 'rebuilt' | 'reused'): void {
  const observer = currentProfile();
  observer?.metric(
    `daemon.checker-component.${kind}`,
    ['project', observer.project(project)],
    'calls',
    1,
  );
}

export function scheduleComponents(options: {
  analysis?: NativeAnalysisCache;
  candidates: readonly TypeConfigOwnershipState[];
  discovery: CheckerOwnershipDiscovery;
  implicit: ReadonlyMap<string, readonly { targetConfigPath: string }[]>;
  inputs: ColoringInputs;
  root: string;
}): ComponentSchedule | undefined {
  const { analysis, discovery, candidates } = options;
  if (!canProject(analysis)) return undefined;
  const { inputs } = options;
  const rows = residentProjection<Member[]>(
    analysis,
    'checker-component',
    options.root,
  );
  const prior = rows.borrow(discovery.autoChecker) ?? [];
  const previous = new Map(prior.map((row) => [row.configPath, row]));
  const eligible = new Set(candidates.map((state) => state.configPath));
  const eligibleVersion = analysisHash([...eligible]);
  const selected = new Map<string, string[]>();
  const contexts = discovery.plan.declarationContexts ?? [];
  for (const decision of contexts) {
    if (decision.selection.state !== 'selected') continue;
    const delegated = selected.get(decision.consumerConfig) ?? [];
    delegated.push(decision.selection.config);
    selected.set(decision.consumerConfig, delegated);
  }

  const versions = new Map<string, string>();
  const invalid = new Set<string>();
  const invalidate = (path: string) => {
    const record = previous.get(path);
    if (record) invalid.add(record.component);
  };
  // Removing an edge can split its previous component. An inserted edge can
  // join a previously clean target component. Invalidate both before adopting.
  for (const row of prior)
    if (!eligible.has(row.configPath)) invalid.add(row.component);
  for (const state of candidates) {
    const path = state.configPath;
    const facts = inputs.projects.get(path);
    if (!facts) return undefined;
    const additional = (options.implicit.get(path) ?? [])
      .map((reference) => reference.targetConfigPath)
      .concat(selected.get(path) ?? []);
    const key =
      additional.length > 0
        ? analysisHash([eligibleVersion, additional])
        : eligibleVersion;
    const relations = activeTargets(
      projectCheckerTargets(facts, inputs.membership),
      eligible,
      key,
      additional,
    );
    const version = analysisHash([state, relations.version]);
    versions.set(path, version);
    if (previous.get(path)?.version === version) continue;
    invalidate(path);
    for (const target of relations.targets) invalidate(target);
  }

  const pending = new Set<string>();
  const members: Member[] = [];
  for (const state of candidates) {
    const row = previous.get(state.configPath);
    if (!row || invalid.has(row.component)) {
      pending.add(state.configPath);
      continue;
    }
    state.localOwner = { ...row.localOwner };
    state.evidence = row.evidence.map((entry) => ({ ...entry }));
    if (row.component === state.configPath) metric(state.configPath, 'reused');
    members.push(row);
  }
  return {
    pending,
    record(component) {
      metric(component[0]!, 'rebuilt');
      for (const configPath of component) {
        const { localOwner, evidence } =
          discovery.plan.typeConfigs.get(configPath)!;
        members.push({
          configPath,
          version: versions.get(configPath)!,
          component: component[0]!,
          localOwner,
          evidence,
        });
      }
    },
    commit() {
      if (pending.size > 0 || members.length !== prior.length)
        rows.retain(discovery.autoChecker, members, 'immutable');
    },
  };
}
