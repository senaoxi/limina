import type { ResolvedLiminaConfig } from '#config/runner';
import { loadCliModule } from './load-actions';
import type {
  BuildFlags,
  CheckerFlags,
  CheckFlags,
  GraphFlags,
  ProofFlags,
  SourceFlags,
} from './types';

type ConfiguredCheckRunner = (options: {
  config?: ResolvedLiminaConfig;
  flags: CheckFlags;
  pipeline: string | undefined;
}) => Promise<void>;

export async function runBuildAction(
  configPath: string,
  flags: BuildFlags,
): Promise<void> {
  const { runBuildAction: runBuild } = await loadCliModule(
    () => import('./register/build'),
  );
  return runBuild(configPath, flags);
}

export async function loadConfiguredCheck(): Promise<ConfiguredCheckRunner> {
  const { runCliConfiguredCheck } = await loadCliModule(
    () => import('./check-run'),
  );
  return runCliConfiguredCheck;
}

export async function runCheckerAction(
  action: string,
  configPath: string | undefined,
  flags: CheckerFlags,
): Promise<void> {
  const { runCliCheckerAction } = await loadCliModule(
    () => import('./register/checker'),
  );
  return runCliCheckerAction(action, configPath, flags);
}

export async function runGraphAction(
  action: string,
  flags: GraphFlags,
): Promise<void> {
  const { runGraphAction: runGraph } = await loadCliModule(
    () => import('./register/graph'),
  );
  return runGraph(action, flags);
}

export async function runProofAction(
  action: string,
  flags: ProofFlags,
): Promise<void> {
  const { runProofAction: runProof } = await loadCliModule(
    () => import('./register/proof'),
  );
  return runProof(action, flags);
}

export async function runSourceAction(
  action: string,
  flags: SourceFlags,
): Promise<void> {
  const { runSourceAction: runSource } = await loadCliModule(
    () => import('./register/source'),
  );
  return runSource(action, flags);
}
