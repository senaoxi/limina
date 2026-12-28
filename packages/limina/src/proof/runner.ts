import type { ResolvedLiminaConfig } from '#config/runner';
import { randomUUID } from 'node:crypto';
import { currentClientGovernanceCollector } from '../application/analysis/daemon-governance-profile';
import { currentIncrementalTrace } from '../application/analysis/incremental-trace';
import { currentProfile } from '../application/analysis/observability';
import type { GovernanceTaskSummary } from '../daemon/protocol';
import { reportGovernanceWork } from '../execution/progress';
import { recordGovernanceDurations } from '../execution/stats';
import {
  type AncestorInput,
  collectProofInputs,
  type ProofCoverage,
  type ProofInputs,
} from '../governance/proof-inputs';
import {
  canUseVerdictCache,
  type ProofVerdictCacheData,
  readVerdictCache,
  type VerdictCacheScope,
  writeVerdictCache,
} from '../governance/verdict-cache';
import { ProofLogger } from '../logger';
import {
  currentDaemonSession,
  evaluateGovernanceRule,
  getHydratedGraphBinding,
  type GovernanceDelivery,
  type RequestGovernanceRule,
  withGovernanceRequests,
} from '../preflight/daemon-bridge';
import { withPreflight } from '../preflight/resolve';
import {
  type CaptureTaskReadView,
  withTaskReadView,
} from '../preflight/task-read-view';
import { evaluateAncestors, evaluateCoverage, proofPolicy } from './plan';
import {
  createProofRunState,
  isProofSuccessful,
  type ProofRunState,
} from './run-state';
import type { RunProofCheckImplOptions } from './runner-types';

export type { RunProofCheckOptions } from './runner-types';

type Delivery<T> = GovernanceDelivery<T> | { kind: 'local'; payload: T };
interface ProofReads {
  membership?: ProofInputs['membership'];
  coverage: Delivery<ProofCoverage>;
  ancestors?: Delivery<readonly AncestorInput[]>;
}

async function prepareProof(
  state: ProofRunState,
  requestGovernanceRule: RequestGovernanceRule,
  policyDigest: string,
  scope: VerdictCacheScope,
  canUseDaemon: boolean,
  previous: ProofVerdictCacheData | undefined,
): Promise<ProofReads> {
  const { config, options, preflight, readView } = state;
  const graph = preflight.getMaterializedGraph();
  const isEnabled = config.proof?.requireAncestorEntry === true;
  if (canUseDaemon) {
    const common = {
      cache: scope.enabled,
      checkId: randomUUID(),
      taskId: 'proof:check' as const,
      snapshotId: graph && getHydratedGraphBinding(graph)?.snapshotId,
    };
    const coverage = await requestGovernanceRule<ProofCoverage>({
      ...common,
      subtaskId: 'proof:source-coverage',
      policyDigest,
    });
    if (coverage) {
      if (!isEnabled) {
        currentClientGovernanceCollector()?.recordRuleDisabled(
          'proof',
          'proof:ancestor-entry',
        );
        return { coverage };
      }
      const ancestors = await requestGovernanceRule<readonly AncestorInput[]>({
        ...common,
        subtaskId: 'proof:ancestor-entry',
      });
      if (ancestors) return { coverage, ancestors };
    }
    currentClientGovernanceCollector()?.recordDomainFallback(
      'proof',
      'unavailable',
    );
    currentIncrementalTrace()?.emit({
      kind: 'client-fallback',
      domain: 'proof',
      reason: 'unavailable',
    });
  }
  const reads = readView?.queries ?? preflight;
  const load = async (): Promise<ProofInputs> =>
    collectProofInputs(
      config,
      reads,
      graph ??
        (preflight.isUsingCustomProviders && options.generatedGraphProvider
          ? await reads.ensureGeneratedGraph()
          : undefined),
      readView,
      previous?.membership,
      scope.enabled ? 'prior-disk' : undefined,
    );
  const inputs = await (readView ? readView.runWithInputs(load) : load());
  for (const [key, value] of Object.entries(inputs.changes))
    currentProfile()?.metric(
      `governance.proof.membership.${key}`,
      ['invocation'],
      'items',
      value,
    );
  return {
    membership: inputs.membership,
    coverage: { kind: 'local', payload: inputs.coverage },
    ancestors: isEnabled
      ? { kind: 'local', payload: inputs.ancestors }
      : undefined,
  };
}

async function isReportAccepted(
  delivery: Delivery<unknown>,
  summary: GovernanceTaskSummary,
  isPassed: boolean,
) {
  if (delivery.kind !== 'execute') return true;
  return delivery.report(
    isPassed ? { status: 'ok', summary } : { status: 'error' },
  );
}

async function isProofValid(
  state: ProofRunState,
  request: RequestGovernanceRule,
): Promise<boolean> {
  const { config, options, preflight, checks, checkItems, readView } = state;
  const session = currentDaemonSession();
  const isCustom =
    preflight.isUsingCustomProviders ||
    (options.providers !== undefined &&
      options.providers !== preflight.providers);
  const canUseDaemon =
    !isCustom &&
    session !== undefined &&
    !session.client.isClosed &&
    session.config.configPath === config.configPath;
  const scope: VerdictCacheScope = {
    config,
    enabled: canUseVerdictCache({
      config,
      force: preflight.isForcedAnalysis || session?.force,
      hasCustomMocks: isCustom,
    }),
    namespace: preflight.artifactNamespace,
    pending: canUseDaemon ? session.completion?.verdicts : undefined,
    assertCurrent: () => readView?.assertCurrent(),
    beforePublish: canUseDaemon
      ? undefined
      : () => readView?.assertInputsStable() ?? Promise.resolve(),
  };
  const policy = proofPolicy(config);
  const previous = canUseDaemon
    ? undefined
    : readVerdictCache<ProofVerdictCacheData>(scope, 'proof');
  const reads = await checkItems.observe('prepare proof inputs', () =>
    prepareProof(state, request, policy, scope, canUseDaemon, previous),
  );
  const { coverage, ancestors } = reads;
  const cached = canUseDaemon
    ? coverage.kind === 'skip' && (!ancestors || ancestors.kind === 'skip')
      ? undefined
      : readVerdictCache<ProofVerdictCacheData>(scope, 'proof')
    : previous;
  checkItems.start('source coverage');
  let covered = cached?.coverage;
  let count: number;
  let checkerCount: number;
  let isReused = true;
  if (coverage.kind === 'skip') {
    count = coverage.summary.checks;
    checkerCount = coverage.summary.counts!.checkerCoverageCount!;
  } else {
    const input = coverage.payload;
    count = input.files;
    checkerCount = count - input.gaps.length;
    covered = evaluateGovernanceRule(coverage, (data, work) => {
      const result = evaluateCoverage(
        state,
        data,
        policy,
        cached?.coverage,
        coverage.kind === 'execute' ? coverage.requestId : undefined,
      );
      isReused =
        result.digest !== undefined &&
        result.digest === cached?.coverage?.digest &&
        policy === cached.coverage.policy;
      if (work && isReused) work.outcome = 'local-reuse';
      return result;
    });
  }
  checks.add(count);
  checkItems.record('source coverage', { isCacheHit: isReused, unit: 'files' });
  reportGovernanceWork(options, { unit: 'coverage', reused: isReused });
  currentProfile()?.metric(
    'governance.proof.coverage.reused',
    ['invocation'],
    'calls',
    Number(isReused),
  );
  const isCoveragePassed = state.findings.length === 0;
  let entries = cached?.ancestors ?? {};
  let entryChecks = 0;
  if (ancestors) {
    checkItems.start('entry ancestry');
    let isCacheHit = true;
    if (ancestors.kind === 'skip') entryChecks = ancestors.summary.checks;
    else {
      ({ entries, isCacheHit } = evaluateGovernanceRule(
        ancestors,
        (data, work) => {
          const result = evaluateAncestors(
            state,
            data,
            cached?.ancestors,
            ancestors.kind === 'execute' ? ancestors.requestId : undefined,
          );
          if (work && result.isCacheHit) work.outcome = 'local-reuse';
          return result;
        },
      ));
      entryChecks = ancestors.payload.length;
    }
    checks.add(entryChecks);
    checkItems.record('entry ancestry', { isCacheHit, unit: 'configs' });
  } else checkItems.skip('entry ancestry', 'Disabled', { unit: 'configs' });
  await readView?.commitInputs();
  readView?.assertCurrent();
  let isAccepted = await isReportAccepted(
    coverage,
    { checks: count, counts: { checkerCoverageCount: checkerCount } },
    isCoveragePassed,
  );
  if (ancestors)
    isAccepted =
      (await isReportAccepted(
        ancestors,
        { checks: entryChecks },
        Object.keys(entries).length === entryChecks,
      )) && isAccepted;
  // Membership is factual even when policy fails. Keep only allowed paths
  // and passing ancestors. Recreate every outstanding finding on the next run.
  if (
    isAccepted &&
    (coverage.kind !== 'skip' || ancestors?.kind === 'execute')
  ) {
    await writeVerdictCache<ProofVerdictCacheData>(scope, 'proof', {
      membership: reads.membership ?? cached?.membership,
      coverage: covered,
      ancestors: entries,
    });
  }
  recordGovernanceDurations('proof', checkItems);
  currentProfile()?.metric(
    'governance.proof.checks',
    ['invocation'],
    'items',
    checks.value,
  );
  currentProfile()?.metric(
    'governance.proof.required',
    ['invocation'],
    'items',
    count,
  );
  currentProfile()?.metric(
    'governance.proof.covered',
    ['invocation'],
    'items',
    checkerCount,
  );
  const isPassed = await isProofSuccessful(state);
  if (isPassed && options.logSuccess !== false)
    ProofLogger.success(
      `Checker inputs cover ${checkerCount} of ${count} required files. Allowed ${count - checkerCount} uncovered files.`,
    );
  return isPassed;
}

export async function isRunProofCheckImpl(
  config: ResolvedLiminaConfig,
  options: RunProofCheckImplOptions = {},
  capture?: CaptureTaskReadView,
): Promise<boolean> {
  return withPreflight(config, options, 'proof:check', (preflight) => {
    const run = (borrow?: CaptureTaskReadView) =>
      withGovernanceRequests((request) =>
        isProofValid(
          createProofRunState(config, options, preflight, borrow?.(preflight)),
          request,
        ),
      );
    return capture === undefined
      ? withTaskReadView('proof', run)
      : run(capture);
  });
}
