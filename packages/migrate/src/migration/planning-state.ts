import type { ResolvedLiminaInputs } from 'limina/internal/config/runner';
import type { JsonObject } from 'limina/internal/core/tsconfig/actions';
import type { MigrationRecord } from './declarations';
import type { MigrationTarget } from './types';

export interface MigrationPlanningState {
  config: ResolvedLiminaInputs;
  candidateConfig: ResolvedLiminaInputs;
  paths: string[];
  snapshot: Map<string, string>;
  discoveryInputs: Map<string, string>;
  targets: Map<string, MigrationTarget>;
  objects: Map<string, JsonObject>;
  isolated: Map<string, string>;
  blockedTargets: Set<string>;
  createdConfigs: Map<string, { fromConfigPath: string }>;
  records: MigrationRecord[];
  incomplete: boolean;
}

export function createPlanningState(
  config: ResolvedLiminaInputs,
  paths: string[],
): MigrationPlanningState {
  return {
    config,
    candidateConfig: config,
    paths,
    snapshot: new Map(),
    discoveryInputs: new Map(),
    targets: new Map(),
    objects: new Map(),
    isolated: new Map(),
    blockedTargets: new Set(),
    createdConfigs: new Map(),
    records: [],
    incomplete: false,
  };
}

export function planningView(
  state: MigrationPlanningState,
): ResolvedLiminaInputs {
  const virtualFiles = new Map(state.snapshot);
  for (const [file, object] of state.objects)
    virtualFiles.set(file, JSON.stringify(object));
  return { ...state.candidateConfig, virtualFiles };
}
