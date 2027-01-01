import type { ResolvedLiminaInputs } from '#config/runner';
import { analysisHash } from '#utils/analysis-hash';
import { toRelativePath } from '#utils/path';
import { summarizeCompilationObligation } from '../../domain/analysis/native-obligation';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import {
  canProject,
  residentProjection,
} from '../analysis-cache/resident-projection';
import { qualifiedNativeEvidenceTarget } from '../typescript-semantic/native-fact-qualification';
import type { CheckerOwnershipDiscovery } from './checker-ownership-discovery';
import {
  addLocalCheckerRequirement,
  assertOwnershipPhase,
} from './checker-ownership-evidence';
import {
  assertLockedDependencyFacts,
  nativeDependencyTarget,
} from './checker-ownership-fact-qualification';
import type { PromotionInput } from './checker-ownership-types';
import {
  computeFrameworkPromotion,
  type PromotionRequest,
} from './framework-promotion';
import { isCurrentLockedSupplement } from './pending-supplemental-assessment';

type PromotionDecision = ReturnType<
  typeof computeFrameworkPromotion
>['decisions'][number];

interface PromotionOptions {
  analysis?: NativeAnalysisCache;
  config: ResolvedLiminaInputs;
  discovery: CheckerOwnershipDiscovery;
}

function unavailableProposal(
  input: PromotionInput,
): PromotionRequest | undefined {
  const { fact, key } = input;
  const supplement = fact.supplementalAssessment;
  if (
    supplement === undefined ||
    !isCurrentLockedSupplement(supplement) ||
    supplement.requestId !== key.requestId ||
    supplement.baselineContextId !== key.contextId ||
    summarizeCompilationObligation(supplement.obligation) !== 'unknown'
  )
    return undefined;
  const target = supplement.obligation.targetConfigId;
  return target === null
    ? undefined
    : {
        from: fact.consumerConfigPath,
        to: target,
        key,
        occurrence: fact.importRecord,
        eligibility: 'unavailable',
      };
}

function promotionRequest(input: PromotionInput): PromotionRequest | undefined {
  const { fact, key } = input;
  if (fact.supplementalAssessment !== undefined)
    return unavailableProposal(input);
  const evidence = fact.nativeEvidence;
  if (
    evidence === undefined ||
    evidence.requestId !== key.requestId ||
    evidence.origin.context.id !== key.contextId ||
    evidence.origin.context.inputs.config !== fact.consumerConfigPath ||
    evidence.obligation?.consumerConfigId !== fact.consumerConfigPath
  )
    return undefined;
  const target = nativeDependencyTarget(fact);
  if (
    target == null ||
    qualifiedNativeEvidenceTarget(evidence, evidence.origin.context) !== target
  )
    return undefined;
  return {
    from: fact.consumerConfigPath,
    to: target,
    key,
    occurrence: fact.importRecord,
    eligibility: 'qualified',
  };
}

function formatConflict(
  config: ResolvedLiminaInputs,
  decision: Extract<PromotionDecision, { state: 'conflict' }>,
): string {
  const relative = (path: string) => toRelativePath(config.rootDir, path);
  return [
    'Framework checker promotion conflict:',
    `  config: ${relative(decision.configPath)}`,
    ...decision.witnesses.flatMap(({ checker, path }) => [
      `  checker: ${checker}`,
      ...path.map(({ from, to, occurrence }) => {
        const location =
          occurrence === undefined
            ? ''
            : ` (${relative(occurrence.filePath)}:${occurrence.line} imports ${occurrence.specifier})`;
        return `    ${relative(from)} -> ${relative(to)}${location}`;
      }),
    ]),
    '  reason: qualified compiler requests reach multiple framework checkers.',
  ].join('\n');
}

// Successful promotion depends only on qualified reachability. Conflict
// witnesses contain occurrence keys and must be constructed in this run.
function promotionDecisions(
  options: PromotionOptions,
  owners: Parameters<typeof computeFrameworkPromotion>[0],
  requests: PromotionRequest[],
): readonly PromotionDecision[] {
  const { analysis } = options;
  if (!canProject(analysis) || requests.length === 0)
    return computeFrameworkPromotion(owners, requests).decisions;
  const version = analysisHash([
    [...owners],
    requests.map(({ from, to, eligibility }) => [from, to, eligibility]),
  ]);
  const candidate = residentProjection<
    readonly Exclude<PromotionDecision, { state: 'conflict' }>[]
  >(
    analysis,
    'checker-promotion',
    options.config.configPath ?? options.config.rootDir,
  );
  const previous = candidate.read(version);
  if (previous) {
    candidate.hit();
    return previous;
  }
  const { decisions } = computeFrameworkPromotion(owners, requests);
  if (decisions.every((decision) => decision.state !== 'conflict'))
    candidate.retain(version, decisions);
  return decisions;
}

export function promoteFrameworkOwners(options: PromotionOptions): void {
  const { plan } = options.discovery;
  assertLockedDependencyFacts(plan);
  const inputs = plan.promotionInputs;
  if (inputs === undefined)
    throw new Error('Locked source promotion inputs are unavailable.');
  const requests = inputs.flatMap((input) => {
    if (
      plan.typeConfigs.get(input.fact.consumerConfigPath)?.localOwner.kind !==
      'pending'
    )
      return [];
    const request = promotionRequest(input);
    return request === undefined ? [] : [request];
  });
  const owners = new Map(
    plan.typeConfigs.entries().map(([path, state]) => [path, state.localOwner]),
  );
  const decisions = promotionDecisions(options, owners, requests);
  const conflicts = decisions
    .filter((decision) => decision.state === 'conflict')
    .map((conflict) => formatConflict(options.config, conflict));
  assertOwnershipPhase({
    config: options.config,
    fallback: 'Failed to promote framework checker ownership.',
    problems: conflicts,
  });
  const problems: string[] = [];
  for (const decision of decisions) {
    if (decision.state !== 'promoted') continue;
    const state = plan.typeConfigs.get(decision.configPath)!;
    const problem = addLocalCheckerRequirement({
      config: options.config,
      state,
      evidence: {
        checker: decision.checker,
        configPath: decision.configPath,
        source: 'framework-promotion',
        detail: `qualified compiler dependency reaches ${decision.checker}`,
      },
    });
    if (problem === null)
      state.frameworkPromotion = { checker: decision.checker };
    else problems.push(problem);
  }
  assertOwnershipPhase({
    config: options.config,
    fallback: 'Failed to promote framework checker ownership.',
    problems,
  });
}
