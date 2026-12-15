import {
  readAnalysisFileDigest,
  readAnalysisInput,
} from '#utils/analysis-input';
import { compareCodeUnits } from '#utils/collections';
import { existsSync } from 'node:fs';
import path from 'pathe';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import { peekGovernedSourceConfig } from '../core/build-graph/governed-sources';
import {
  computeGraphTopologyDigest,
  hashGovernanceInput,
} from '../governance/digests';
import {
  canUseVerdictCache,
  type ProofVerdictCacheData,
  readVerdictCache,
  verdictCacheRevision,
  type VerdictCacheScope,
} from '../governance/verdict-cache';
import type { LiminaPreflightManager } from '../preflight';
import { collectConfiguredAllowlistEntries } from './allowlist';
import { createProofRunState, type ProofRunState } from './run-state';

export type ProofPlan =
  | {
      readonly mode: 'reuse';
      readonly revision: string;
      readonly verdict: ProofVerdictCacheData;
    }
  | {
      readonly mode: 'full';
      readonly revision: string | undefined;
      readonly digest?: string;
    };

export function proofCacheScope(
  preflight: LiminaPreflightManager,
): VerdictCacheScope {
  return {
    config: preflight.config,
    enabled: canUseVerdictCache({
      config: preflight.config,
      force: preflight.isForcedAnalysis,
      hasCustomMocks: preflight.isUsingCustomProviders,
    }),
    namespace: preflight.artifactNamespace,
  };
}

function isObservedFilePresent(file: string): boolean {
  return readAnalysisInput(file, () => existsSync(file), 'file');
}

// Generated configs are authoritative in the current overlay, including before
// materialization. A physical copy from a previous build is not an input.
function configEvidence(state: ProofRunState) {
  const graph = state.generatedGraph;
  const paths = new Set([
    ...state.entryProjectPaths,
    ...state.graphRoutes.flatMap((route) => route.projectPaths),
    ...state.ordinaryConfigPaths,
    ...graph.checkerEntries.values(),
  ]);
  for (const configPath of state.ordinaryConfigPaths) {
    paths.add(path.join(path.dirname(configPath), 'tsconfig.json'));
  }
  for (const units of graph.governedSources.values()) {
    for (const unit of units.values()) {
      const source = peekGovernedSourceConfig(unit);
      if (source === undefined) return null;
      for (const input of source.configClosure) paths.add(input.filePath);
    }
  }
  return [...paths]
    .filter((file) => !graph.generatedFiles.has(file))
    .sort(compareCodeUnits)
    .map((file) => [
      file,
      isObservedFilePresent(file) ? readAnalysisFileDigest(file) : null,
    ]);
}

export async function qualifyProof(
  state: ProofRunState,
  scope: VerdictCacheScope,
  cached: ProofVerdictCacheData | undefined,
): Promise<ProofPlan> {
  const revision = verdictCacheRevision(scope, 'proof');
  if (!scope.enabled || state.findings.length > 0)
    return { mode: 'full', revision };

  const sourceFiles = await state.ensureExpectedSourceFiles();
  state.readView?.observe('expectedSourceFiles', sourceFiles);
  const workspace = await (
    state.readView?.queries ?? state.preflight
  ).ensureWorkspaceValidated();
  state.readView?.observe('validatedWorkspaceContext', workspace);
  const configs = configEvidence(state);
  if (configs === null) return { mode: 'full', revision };
  const digest = hashGovernanceInput({
    checkers: state.config.scope?.checkers,
    configs,
    entryRoutes: state.entryRoutes,
    expected: [...sourceFiles].sort(compareCodeUnits),
    graphRoutes: state.graphRoutes,
    graphTopologyDigest: computeGraphTopologyDigest(state.generatedGraph),
    packageIdentities: workspace.packageIdentities,
    proofConfig: state.config.proof,
    allowlistFiles: collectConfiguredAllowlistEntries(state.config).entries.map(
      ({ filePath }) => [filePath, isObservedFilePresent(filePath)],
    ),
    rootDir: state.config.rootDir,
  });
  return cached !== undefined &&
    revision !== undefined &&
    cached.digest === digest &&
    cached.entryProjectCount === state.entryProjectPaths.length &&
    cached.dtsConfigCount === state.dtsConfigPaths.length &&
    cached.expectedSourceFileCount === sourceFiles.size
    ? { mode: 'reuse', revision, verdict: cached }
    : { mode: 'full', revision, digest };
}

export async function prepareProofPlan(
  preflight: LiminaPreflightManager,
  inputs: EpochInputs = new EpochInputs(
    preflight.getAnalysisCache()?.cache.inputs,
  ),
): Promise<ProofPlan> {
  const scope = proofCacheScope(preflight);
  if (!scope.enabled) return { mode: 'full', revision: undefined };
  const cached = readVerdictCache<ProofVerdictCacheData>(scope, 'proof');
  const state = await createProofRunState(preflight.config, { preflight });
  const plan = await inputs.collect(() => qualifyProof(state, scope, cached));
  await inputs.assertStable();
  return plan;
}
