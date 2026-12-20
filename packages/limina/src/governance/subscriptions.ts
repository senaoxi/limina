import {
  BUILTIN_RULE_SUBSCRIPTIONS,
  type GovernanceRuleId,
} from '../core/facts/subscription';
import type {
  GovernanceTaskSummary,
  GovernanceVersion,
  RequestGovernanceTask,
} from '../daemon/protocol';

export const sourcePageSize = 8;

// A producer can serve several subscriptions. A rule still has exactly one
// verdict, over the complete set of inputs declared for that request.
export const ruleDependencies = {
  'graph:routes': ['derived-reference-graph'],
  'graph:project-references': ['derived-reference-graph'],
  'graph:reference-completeness': ['derived-reference-graph'],
  'source:routes': ['source-routes'],
  'source:tsconfig-scope': ['source-tsconfig-scope'],
  'source:tsconfig-overlap': ['source-tsconfig-overlap'],
  'source:project-ownership': ['source-project-ownership'],
  'source:import-policy': ['source-import-policy'],
  'source:import-authority': [
    'source-import-policy',
    'source-project-context',
    'source-project-facts',
  ],
  'source:knip': ['source-knip-plan'],
  'proof:project-routes': ['proof-project-routes'],
  'proof:checker-targets': ['proof-checker-targets'],
  'proof:allowlist': ['proof-allowlist'],
  'proof:source-coverage': [
    'proof-coverage',
    'proof-allowlist',
    'proof-allowlist-paths',
  ],
} as const;

export type GovernanceSubtaskId = Extract<
  keyof typeof ruleDependencies,
  GovernanceRuleId
>;
export type GovernanceDataKind =
  (typeof ruleDependencies)[GovernanceSubtaskId][number];

export function isProjectDependency(kind: GovernanceDataKind): boolean {
  return [
    'source-project-context',
    'source-project-facts',
    'source-project-ownership',
    'source-tsconfig-scope',
  ].includes(kind);
}

export function validateSubscription(request: RequestGovernanceTask): void {
  const { taskId, subtaskId, dependencies, target, checkId, requestId } =
    request;
  const required: readonly GovernanceDataKind[] | undefined = Object.hasOwn(
    ruleDependencies,
    subtaskId,
  )
    ? ruleDependencies[subtaskId]
    : undefined;
  if (
    !required ||
    !checkId ||
    !requestId ||
    typeof request.cache !== 'boolean' ||
    BUILTIN_RULE_SUBSCRIPTIONS[subtaskId].capability !== taskId ||
    !Array.isArray(dependencies) ||
    new Set(dependencies).size !== dependencies.length ||
    required.some((kind) => !dependencies.includes(kind)) ||
    dependencies.some(
      (kind) =>
        !required.includes(kind) &&
        // A project import check can additionally subscribe to ownership of
        // its companion. Adding or dropping it changes the exact cache key.
        !(
          subtaskId === 'source:import-authority' &&
          kind === 'source-project-ownership'
        ),
    ) ||
    (required.some(isProjectDependency) ? !target : target !== undefined)
  ) {
    throw new Error(`Invalid ${taskId.split(':', 1)[0]} rule subscription.`);
  }
}

export interface GovernanceInput {
  readonly kind: GovernanceDataKind;
  readonly dataVersion?: string;
  readonly target?: string;
  readonly payload?: unknown;
}

export interface PublishedInput extends GovernanceInput {
  readonly dataVersion: string;
  readonly commitId: number;
}

export function governanceKey(
  rule: GovernanceSubtaskId | GovernanceDataKind,
  target?: string,
): string {
  return target === undefined ? rule : `${rule}\0${target}`;
}

export function haveSameVersions(
  left: readonly GovernanceVersion[],
  right: readonly GovernanceVersion[],
): boolean {
  // Both vectors use the canonical dependency order, regardless of wire order.
  return (
    Array.isArray(right) &&
    left.length === right.length &&
    left.every(
      ({ kind, target, commitId }, index) =>
        kind === right[index]?.kind &&
        target === right[index].target &&
        commitId === right[index].commitId,
    )
  );
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function hasRuleSummary(
  rule: GovernanceSubtaskId,
  summary: GovernanceTaskSummary | undefined,
): summary is GovernanceTaskSummary {
  if (!summary || !isCount(summary.checks)) return false;
  const counts = summary.counts;
  switch (rule) {
    case 'source:import-policy': {
      return (
        summary.warnings === undefined ||
        (Array.isArray(summary.warnings) &&
          summary.warnings.every((message) => typeof message === 'string'))
      );
    }
    case 'source:import-authority': {
      return isCount(counts?.importFiles);
    }
    case 'proof:project-routes': {
      return (
        isCount(counts?.entryProjectCount) && isCount(counts?.dtsConfigCount)
      );
    }
    case 'proof:source-coverage': {
      return (
        isCount(counts?.graphCoverageCount) &&
        isCount(counts?.checkerCoverageCount)
      );
    }
    default: {
      return !rule.startsWith('graph:') || isCount(summary.projects);
    }
  }
}
