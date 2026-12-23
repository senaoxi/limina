import { isSourceKnipEnabled, type ResolvedLiminaConfig } from '#config/runner';
import type { WorkspacePackage } from '#core/workspace/actions';
import { currentProfile } from '../../application/analysis/observability';
import { AnalysisInputDriftError } from '../../core/analysis-cache/contracts';
import type { WorkspaceDependencyDeclaration } from '../../core/packages/authority';
import type { WorkspaceLookupIndex } from '../../core/workspace/lookup';
import type {
  ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../../core/workspace/validated-context';
import { resolvePackageEntryConcurrency } from '../../execution/config';
import { runPool } from '../../execution/pool';
import { type CheckCounter, createCheckCounter } from '../../execution/stats';
import type {
  KnipPlans,
  SourceKnipVerdictEntry,
} from '../../governance/verdict-cache';
import type { GovernanceDelivery } from '../../preflight/daemon-bridge';
import type { SourceFinding } from '../findings';
import { collectKnipSourceIssues, type KnipCliRunner } from '../knip';
import type { SourceCheckIssue } from '../report';
import {
  createKnipAnalysisPlan,
  knipExecutionConfig,
  type KnipPackagePlan,
} from './analysis-plan';
import { addGeneratedKnipDiagnostics } from './diagnostics';
import {
  canTrackKnipPlugins,
  captureKnipEvidence,
  type KnipPackageEvidence,
} from './evidence';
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
interface KnipValidationOptions {
  enabled: boolean;
  previous?: SuccessTable;
  previousPlans?: KnipPlans;
  evidence: KnipMemberEvidence;
  request?: (
    target: string,
    evidence: KnipPackageEvidence,
  ) => Promise<GovernanceDelivery<unknown> | undefined>;
  beforeAnalysis?: () => Promise<void>;
  afterAnalysis?: () => Promise<void>;
  checks: CheckCounter;
  config: ResolvedLiminaConfig;
  generatedGraph: KnipGeneratedGraphSlice;
  findings: SourceFinding[];
  knipRunner?: KnipCliRunner;
  ownerModuleSets: OwnerSourceModuleSet[];
  sourceIssues: SourceCheckIssue[];
  workspaceDependencyDeclarations: WorkspaceDependencyDeclaration[];
  workspaceLookup?: WorkspaceLookupIndex;
  workspacePackages: WorkspacePackage[];
  workspaceContext: ValidatedWorkspaceContext;
  pathIndex: WorkspaceRegionPathIndex;
}

function prepareKnipAnalysis(
  options: KnipValidationOptions,
  plans: KnipPlans,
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

async function runPackage(
  options: KnipValidationOptions,
  plan: KnipPackagePlan,
) {
  let enabledPlugins: readonly string[] | undefined;
  const knipIssues = await collectKnipSourceIssues({
    analysisGroups: [plan.group],
    config: options.config,
    ignoredKeys: plan.ignoredDependencies,
    includeFiles: plan.includeFiles,
    knipRunner: options.knipRunner,
    ownerProjects: [],
    packageConfig: knipExecutionConfig(plan),
    modules: plan.modules,
    onCoverage: (plugins) => {
      enabledPlugins = plugins;
    },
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
    checks: checks.value,
    issues,
    canTrack: canTrackKnipPlugins(enabledPlugins),
  };
}

interface KnipOutcome {
  accepted: boolean;
  cache: SuccessTable;
  plans: KnipPlans;
  executed: number;
}

function recordWork(total: number, planned: number, executed: number) {
  const profile = currentProfile();
  profile?.metric(
    'governance.source.knip.targets',
    ['invocation'],
    'items',
    total,
  );
  profile?.metric(
    'governance.source.knip.plans-matched',
    ['invocation'],
    'items',
    planned,
  );
  profile?.metric(
    'governance.source.knip.reused',
    ['invocation'],
    'items',
    total - executed,
  );
  profile?.metric(
    'governance.source.knip.executed',
    ['invocation'],
    'items',
    executed,
  );
  profile?.metric(
    'governance.source.knip-hit',
    ['invocation'],
    'calls',
    Number(total > 0 && !executed),
  );
}

type Delivery = GovernanceDelivery<unknown>;
type Receipt = Extract<Delivery, { kind: 'execute' }>;

async function readDecisions(
  options: KnipValidationOptions,
  targets: Map<string, KnipPackageEvidence>,
) {
  const decisions = new Map<string, Delivery>();
  const request = options.request;
  if (!request) return decisions;
  const keys = [...targets];
  for (let index = 0; index < keys.length; index += 8) {
    await Promise.all(
      keys.slice(index, index + 8).map(async ([target, inputs]) => {
        const delivery = await request(target, inputs);
        if (!delivery || delivery.dataVersion !== inputs.version)
          throw new AnalysisInputDriftError(target);
        decisions.set(target, delivery);
      }),
    );
  }
  return decisions;
}

function checkCount(
  options: KnipValidationOptions,
  target: string,
  inputs: KnipPackageEvidence,
  delivery?: Delivery,
) {
  const canReuse = options.enabled && inputs.reusable;
  if (canReuse && delivery?.kind === 'skip') return delivery.summary.checks;
  const cached = canReuse && options.previous?.[target];
  return cached && cached.target === target && cached.digest === inputs.digest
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
  const plans = prepareKnipAnalysis(options, prepared);
  if (plans.length === 0) return result;
  await options.beforeAnalysis?.();
  const { targets: input, stamps } = captureKnipEvidence(options, plans);
  const decisions = await readDecisions(options, input);
  const receipts: [Receipt, number | undefined][] = [];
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
      const delivery = decisions.get(target);
      const cached = checkCount(options, target, inputs, delivery);
      const outcome =
        cached === undefined ? await runPackage(options, plan) : undefined;
      return { target, inputs, delivery, cached, outcome };
    },
  });
  let matched = 0;
  let reusedPlans = 0;
  for (const { target, inputs, delivery, cached, outcome } of rows) {
    const project = prepared[target];
    if (project) {
      result.plans[target] = project;
      if (project === options.previousPlans?.[target]) reusedPlans++;
    }
    if (options.previous?.[target]?.plan === inputs.plan) matched++;
    const checks = outcome?.checks ?? cached!;
    const isCacheable =
      options.enabled &&
      inputs.reusable &&
      (!outcome || (outcome.issues.length === 0 && outcome.canTrack));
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
    if (delivery?.kind === 'execute')
      receipts.push([delivery, isCacheable ? checks : undefined]);
  }
  await options.afterAnalysis?.();
  const final = captureKnipEvidence(options, plans);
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
  const published = await runPool({
    items: receipts,
    concurrency: 8,
    run: async ([delivery, checks]) => {
      const isAccepted = await delivery.report(
        checks === undefined
          ? { status: 'error' }
          : { status: 'ok', summary: { checks, counts: { groups: 1 } } },
      );
      return isAccepted || checks === undefined;
    },
  });
  result.accepted = !published.includes(false);
  currentProfile()?.metric(
    'governance.source.knip.plans-reused',
    ['invocation'],
    'items',
    reusedPlans,
  );
  recordWork(plans.length, matched, result.executed);
  return result;
}
