import { isSourceKnipEnabled, type ResolvedLiminaConfig } from '#config/runner';
import type { WorkspacePackage } from '#core/workspace/actions';
import { currentProfile } from '../../application/analysis/observability';
import { AnalysisInputDriftError } from '../../core/analysis-cache/contracts';
import type { WorkspaceDependencyDeclaration } from '../../core/packages/authority';
import type { WorkspaceLookupIndex } from '../../core/workspace/lookup';
import type { PackageOwnerIdentity } from '../../core/workspace/owner-identity';
import type {
  ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../../core/workspace/validated-context';
import type { LiminaArtifactNamespace } from '../../domain/artifacts/namespace';
import { resolvePackageEntryConcurrency } from '../../execution/config';
import { runPool } from '../../execution/pool';
import { type CheckCounter, createCheckCounter } from '../../execution/stats';
import type {
  KnipPlans,
  SourceKnipVerdictEntry,
} from '../../governance/verdict-cache';
import type { SourceFinding } from '../findings';
import { collectKnipSourceIssues, type KnipCliRunner } from '../knip';
import type { SourceCheckIssue } from '../report';
import {
  createKnipAnalysisPlan,
  knipExecutionConfig,
  type KnipPackagePlan,
} from './analysis-plan';
import {
  clearKnipPackageCacheDirectory,
  resolveKnipPackageCacheDirectory,
} from './cache-location';
import { addGeneratedKnipDiagnostics } from './diagnostics';
import { captureKnipEvidence, type KnipPackageEvidence } from './evidence';
import type { KnipMemberEvidence } from './member-evidence';
import { loadRootKnipConfig } from './root-config';
import type { KnipGeneratedGraphSlice } from './routing';
import type { OwnerSourceModuleSet } from './unused';
import {
  addUnusedDependencyProblems,
  addUnusedModuleProblems,
} from './unused/findings';
import { collectSourceKnipWorkspaceConfigs } from './workspace-config';

type SuccessTable = Record<string, SourceKnipVerdictEntry>;

export interface PrepareKnipPlansOptions {
  readonly checks: CheckCounter;
  readonly config: ResolvedLiminaConfig;
  readonly enabled?: boolean;
  readonly findings: SourceFinding[];
  readonly generatedGraph: KnipGeneratedGraphSlice;
  readonly ownerModuleSets: OwnerSourceModuleSet[];
  readonly previousPlans?: KnipPlans;
  readonly selectedPackageDirectories?: ReadonlySet<string>;
  readonly workspaceContext: ValidatedWorkspaceContext;
  readonly workspaceDependencyDeclarations: WorkspaceDependencyDeclaration[];
  readonly workspacePackages: WorkspacePackage[];
}

export interface ExecutedKnipPackageOutcome {
  readonly cacheEnabled: boolean;
  readonly cacheRefreshed: boolean;
  readonly checks: number;
  readonly directory: string;
  readonly issues: SourceCheckIssue[];
  readonly target: PackageOwnerIdentity;
}

interface KnipValidationOptions extends PrepareKnipPlansOptions {
  enabled: boolean;
  namespace?: LiminaArtifactNamespace;
  previous?: SuccessTable;
  evidence: KnipMemberEvidence;
  beforeAnalysis?: () => Promise<void>;
  afterAnalysis?: (cacheDependencies: ReadonlySet<string>) => Promise<void>;
  knipRunner?: KnipCliRunner;
  sourceIssues: SourceCheckIssue[];
  workspaceLookup?: WorkspaceLookupIndex;
  pathIndex: WorkspaceRegionPathIndex;
}

export function prepareKnipPackagePlans(
  options: PrepareKnipPlansOptions,
  plans: KnipPlans = {},
): KnipPackagePlan[] {
  const before = options.findings.length;
  const knipWorkspaceConfigs = collectSourceKnipWorkspaceConfigs({
    config: options.config,
    findings: options.findings,
    workspaceContext: options.workspaceContext,
  });
  const rootKnipConfig = loadRootKnipConfig({
    config: options.config,
    findings: options.findings,
  });
  addGeneratedKnipDiagnostics({
    checks: options.checks,
    config: options.config,
    diagnostics: options.generatedGraph.generatedKnipDiagnostics,
    findings: options.findings,
  });
  if (options.findings.length > before) return [];
  const plan = createKnipAnalysisPlan({
    plans,
    previousPlans: options.enabled ? options.previousPlans : undefined,
    selectedPackageDirectories: options.selectedPackageDirectories,
    config: options.config,
    declarations: options.workspaceDependencyDeclarations,
    findings: options.findings,
    generatedGraph: options.generatedGraph,
    knipWorkspaceConfigs,
    ownerModuleSets: options.ownerModuleSets,
    rootKnipConfig,
    workspaceContext: options.workspaceContext,
    workspacePackages: options.workspacePackages,
  });

  return options.findings.length > before ? [] : plan;
}

async function runPackage(options: {
  readonly cacheLocation?: string;
  readonly config: ResolvedLiminaConfig;
  readonly knipRunner?: KnipCliRunner;
  readonly pathIndex: WorkspaceRegionPathIndex;
  readonly plan: KnipPackagePlan;
  readonly workspaceContext: ValidatedWorkspaceContext;
  readonly workspacePackages: WorkspacePackage[];
}): Promise<ExecutedKnipPackageOutcome> {
  const { plan } = options;
  const knipIssues = await collectKnipSourceIssues({
    ...(options.cacheLocation !== undefined && {
      cacheLocation: options.cacheLocation,
    }),
    analysisGroups: [plan.group],
    config: options.config,
    ignoredKeys: plan.ignoredDependencies,
    includeFiles: plan.includeFiles,
    knipRunner: options.knipRunner,
    ownerProjects: [],
    packageConfig: knipExecutionConfig(plan),
    modules: plan.modules,
    workspacePackages: options.workspacePackages,
    workspaceContext: options.workspaceContext,
  });
  const issues: SourceCheckIssue[] = [];
  const checks = createCheckCounter();
  const common = {
    config: options.config,
    checks,
    issues,
    knipIssues,
  };
  addUnusedDependencyProblems({
    ...common,
    declarations: plan.declarations,
    ignoredDependencies: plan.ignoredDependencies,
  });
  if (plan.includeFiles) {
    addUnusedModuleProblems({
      ...common,
      ignoredModuleKeys: plan.ignoredModuleKeys,
      ownerModuleSets: plan.modules,
      pathIndex: options.pathIndex,
    });
  }
  return {
    cacheEnabled: plan.cacheEnabled,
    cacheRefreshed: options.cacheLocation !== undefined,
    checks: checks.value,
    directory: plan.directory,
    issues,
    target: plan.target,
  };
}

export async function executeKnipPackagePlans(options: {
  readonly cacheLocationForPlan?: (
    plan: KnipPackagePlan,
  ) => Promise<string | null>;
  readonly config: ResolvedLiminaConfig;
  readonly knipRunner?: KnipCliRunner;
  readonly pathIndex: WorkspaceRegionPathIndex;
  readonly plans: readonly KnipPackagePlan[];
  readonly workspaceContext: ValidatedWorkspaceContext;
  readonly workspacePackages: WorkspacePackage[];
}): Promise<ExecutedKnipPackageOutcome[]> {
  if (options.plans.length === 0) return [];
  // A package launches a separate Knip process. Keep a bounded number alive
  // and merge their diagnostics in plan order, independent of completion order.
  return runPool({
    items: options.plans,
    concurrency: Math.min(
      4,
      resolvePackageEntryConcurrency({
        config: options.config,
        itemCount: options.plans.length,
      }),
    ),
    run: async (plan) => {
      const cacheLocation =
        (await options.cacheLocationForPlan?.(plan)) ?? undefined;
      return runPackage({
        cacheLocation,
        config: options.config,
        knipRunner: options.knipRunner,
        pathIndex: options.pathIndex,
        plan,
        workspaceContext: options.workspaceContext,
        workspacePackages: options.workspacePackages,
      });
    },
  });
}

export function recordKnipWorkMetrics(options: {
  readonly executed: number;
  readonly matchedPlans?: number;
  readonly reused: number;
  readonly reusedPlans?: number;
  readonly total: number;
}): void {
  const profile = currentProfile();
  if (!profile) return;
  profile.metric(
    'governance.source.knip.targets',
    ['invocation'],
    'items',
    options.total,
  );
  if (options.matchedPlans !== undefined) {
    profile.metric(
      'governance.source.knip.plans-matched',
      ['invocation'],
      'items',
      options.matchedPlans,
    );
  }
  if (options.reusedPlans !== undefined) {
    profile.metric(
      'governance.source.knip.plans-reused',
      ['invocation'],
      'items',
      options.reusedPlans,
    );
  }
  profile.metric(
    'governance.source.knip.reused',
    ['invocation'],
    'items',
    options.reused,
  );
  profile.metric(
    'governance.source.knip.executed',
    ['invocation'],
    'items',
    options.executed,
  );
  profile.metric(
    'governance.source.knip-hit',
    ['invocation'],
    'calls',
    Number(options.total > 0 && options.executed === 0),
  );
}

interface KnipOutcome {
  accepted: boolean;
  cache: SuccessTable;
  plans: KnipPlans;
  executed: number;
}

function checkCount(
  options: KnipValidationOptions,
  plan: KnipPackagePlan,
  inputs: KnipPackageEvidence,
) {
  const canReuse = options.enabled && plan.cacheEnabled && inputs.reusable;
  const cached = canReuse && options.previous?.[plan.target];
  return cached &&
    cached.target === plan.target &&
    cached.digest === inputs.digest
    ? cached.checks
    : undefined;
}

export async function addKnipBackedSourceProblems(
  options: KnipValidationOptions,
): Promise<KnipOutcome> {
  const result: KnipOutcome = {
    accepted: true,
    cache: {},
    executed: 0,
    plans: {},
  };
  if (!isSourceKnipEnabled(options.config)) return result;
  const prepared: KnipPlans = {};
  const plans = prepareKnipPackagePlans(options, prepared);
  if (plans.length === 0) return result;
  const cacheDependencies = new Set(
    plans.flatMap((plan) => plan.cacheDependencies ?? []),
  );
  const context = { ...options, cacheDependencies };
  await options.beforeAnalysis?.();
  const { targets: input, stamps } = captureKnipEvidence(context, plans);
  // A package launches a separate Knip process. Keep a bounded number alive
  // and merge their diagnostics in plan order, independent of completion order.
  const rows = await runPool({
    items: plans,
    concurrency: Math.min(
      4,
      resolvePackageEntryConcurrency({
        config: options.config,
        itemCount: plans.length,
      }),
    ),
    run: async (plan) => {
      const { target } = plan;
      const inputs = input.get(target)!;
      const cached = checkCount(options, plan, inputs);
      if (!plan.cacheEnabled && options.namespace !== undefined) {
        const cacheDirectory = resolveKnipPackageCacheDirectory({
          configPath: options.config.configPath,
          namespace: options.namespace,
          packageDirectory: plan.directory,
        });
        await clearKnipPackageCacheDirectory({
          cacheDirectory,
          namespace: options.namespace,
        });
      }
      const outcome =
        cached === undefined
          ? await runPackage({
              config: options.config,
              knipRunner: options.knipRunner,
              pathIndex: options.pathIndex,
              plan,
              workspaceContext: options.workspaceContext,
              workspacePackages: options.workspacePackages,
            })
          : undefined;
      return { plan, target, inputs, cached, outcome };
    },
  });
  let matched = 0;
  let reusedPlans = 0;
  for (const { plan, target, inputs, cached, outcome } of rows) {
    const project = prepared[target];
    if (project) {
      result.plans[target] = project;
      if (project === options.previousPlans?.[target]) reusedPlans++;
    }
    if (options.previous?.[target]?.plan === inputs.plan) matched++;
    const checks = outcome?.checks ?? cached!;
    const isCacheable =
      options.enabled &&
      plan.cacheEnabled &&
      inputs.reusable &&
      (!outcome || outcome.issues.length === 0);
    if (outcome) {
      result.executed++;
      options.sourceIssues.push(...outcome.issues);
    }
    options.checks.add(checks);
    if (isCacheable)
      result.cache[target] = {
        target,
        checks,
        groups: 1,
        plan: inputs.plan,
        digest: inputs.digest,
      };
  }
  await options.afterAnalysis?.(cacheDependencies);
  const final = captureKnipEvidence(context, plans);
  for (const [file, stamp] of stamps) {
    if (final.stamps.get(file) !== stamp)
      throw new AnalysisInputDriftError(file);
  }
  for (const [target, inputs] of input) {
    if (
      final.targets.get(target)?.digest !== inputs.digest ||
      final.targets.get(target)?.reusable !== inputs.reusable
    )
      throw new AnalysisInputDriftError(target);
  }
  recordKnipWorkMetrics({
    executed: result.executed,
    matchedPlans: matched,
    reused: plans.length - result.executed,
    reusedPlans,
    total: plans.length,
  });
  return result;
}
