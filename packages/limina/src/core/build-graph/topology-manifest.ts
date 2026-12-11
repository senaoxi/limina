import type { CheckerName } from '#config/runner';
import { createHash } from 'node:crypto';
import type {
  CheckerOwnershipPlan,
  SemanticFamily,
} from './checker-ownership-types';
import type { GeneratedGraphPreparationState } from './prepare-state';

interface Entry {
  readonly configPath: string;
  readonly selected: boolean;
  readonly sourceConfigPaths: readonly string[];
}

interface Solution {
  readonly configPath: string;
  readonly declaredConstraint?: CheckerName;
  readonly sourceConfigPaths: readonly string[];
  readonly references: readonly string[];
}

interface Source {
  readonly configPath: string;
  readonly semanticFamily?: SemanticFamily;
  readonly finalOwner?: CheckerName;
  readonly unavailable?: string;
}

export interface EndpointIdentity {
  readonly kind: 'declaration' | 'solution' | 'output' | 'root' | 'check';
  readonly checkerName: string;
  readonly sourceConfig: string;
}

interface Endpoint extends EndpointIdentity {
  readonly path: string;
  readonly digest: string;
  readonly references: readonly string[];
}

export interface TopologyManifest {
  readonly entries: readonly Entry[];
  readonly solutions: readonly Solution[];
  readonly sources: readonly Source[];
  readonly endpoints: readonly Endpoint[];
}

type SourceTopology = Omit<TopologyManifest, 'endpoints'>;

const discovery = new WeakMap<CheckerOwnershipPlan, SourceTopology>();
const manifests = new WeakMap<object, TopologyManifest>();

function entry(plan: CheckerOwnershipPlan, configPath: string): Entry {
  const solution = plan.solutions.get(configPath);
  const isSelected = solution !== undefined || plan.typeConfigs.has(configPath);
  const sources =
    solution?.sourceConfigPaths ?? (isSelected ? [configPath] : []);
  return Object.freeze({
    configPath,
    selected: isSelected,
    sourceConfigPaths: Object.freeze([...sources]),
  });
}

export function retainSourceTopology(
  plan: CheckerOwnershipPlan,
  entries: readonly string[],
  references: ReadonlyMap<string, readonly string[]>,
): void {
  const entriesByPath = entries.map((path) => entry(plan, path));
  const solutions = Array.from(plan.solutions.values(), (state) =>
    Object.freeze({
      configPath: state.configPath,
      declaredConstraint: state.declaredConstraint,
      sourceConfigPaths: Object.freeze([...state.sourceConfigPaths]),
      references: Object.freeze([...references.get(state.configPath)!]),
    }),
  );
  const sources = Array.from(plan.typeConfigs.values(), (state) =>
    Object.freeze({
      configPath: state.configPath,
      semanticFamily: state.frozenSemanticAuthority?.family,
      unavailable: state.semanticAuthorityUnavailable,
    }),
  );
  discovery.set(
    plan,
    Object.freeze({
      entries: Object.freeze(entriesByPath),
      solutions: Object.freeze(solutions),
      sources: Object.freeze(sources),
    }),
  );
}

export function freezeSourceTopology(
  plan: CheckerOwnershipPlan,
): SourceTopology {
  const selected = discovery.get(plan);
  if (selected === undefined)
    throw new Error('Source topology is not bound to checker discovery.');
  return selected;
}

export function retainStagedTopology(
  state: Pick<
    GeneratedGraphPreparationState,
    'checkerOwnershipPlan' | 'configToOutputBuildByChecker'
  >,
  identities: ReadonlyMap<string, EndpointIdentity>,
  files: ReadonlyMap<string, string>,
  references: ReadonlyMap<string, ReadonlySet<string>>,
): void {
  const plan = state.checkerOwnershipPlan;
  const selected = discovery.get(plan);
  if (selected === undefined) return;
  const sources = selected.sources.map((source) =>
    Object.freeze({
      ...source,
      finalOwner: plan.typeConfigs.get(source.configPath)?.finalOwner,
    }),
  );
  const endpoints = Array.from(identities, ([path, identity]) =>
    Object.freeze({
      ...identity,
      kind:
        identity.kind === 'output' &&
        state.configToOutputBuildByChecker
          .get(identity.checkerName)
          ?.get(identity.sourceConfig)?.kind === 'solution'
          ? 'solution'
          : identity.kind,
      path,
      digest: createHash('sha256').update(files.get(path)!).digest('hex'),
      references: Object.freeze([...references.get(path)!]),
    }),
  );
  manifests.set(
    state,
    Object.freeze({
      ...selected,
      sources: Object.freeze(sources),
      endpoints: Object.freeze(endpoints),
    }),
  );
}

export function readTopologyManifest(
  state: GeneratedGraphPreparationState,
): TopologyManifest {
  const manifest = manifests.get(state);
  if (manifest === undefined)
    throw new Error(
      'The generated configuration topology has not been validated.',
    );
  return manifest;
}
