import { z } from 'zod';
import type { GovernanceVersion } from '../daemon/protocol';
import {
  type GovernanceDataKind,
  type GovernanceSubtaskId,
  ruleDependencies,
} from '../governance/subscriptions';
import {
  traceCount,
  traceKey,
  tracePath,
  traceRequest,
} from './incremental-fields';

const projections = [
  'derived-reference-graph',
  'proof-coverage',
  'region-file-owners',
  'source-projects-manifest',
  'source-knip-plan',
] as const;
const validations = [
  'absent',
  'watch-generation',
  'stamp-unavailable',
  'uncovered-change',
  'caller-environment',
  'snapshot-mismatch',
  'covered',
  'membership-covered',
  'stamps-changed',
  'checkpoint-changed',
  'stamps-current',
] as const;

const memoReasons = [
  'request-disabled',
  'config-disabled',
  'degraded',
  'unqualified-config',
  'caller-environment',
  'absent',
  'policy',
  'inputs',
  'same',
] as const;
const requestStages = [
  'subscription',
  'duplicate',
  'source-read',
  'source-version',
  'open-read',
  'load-facts',
  'command',
  'inputs',
] as const;
const reportReasons = [
  'accepted',
  'not-running',
  'unknown-request',
  'closed-request',
  'aborted',
  'replaced-read',
  'task',
  'rule',
  'target',
  'versions',
  'snapshot',
  'status',
  'request-disabled',
  'config-disabled',
  'degraded',
  'summary',
  'project-count',
  'replaced-entry',
  'stale-inputs',
  'journal',
] as const;
const publicationReasons = [
  'published',
  'superseded',
  'error',
  'aborted',
  'unpublished',
  'unfinished',
  'degraded',
  'config-reset',
] as const;

interface MemoIdentity {
  readonly request: string;
  readonly rule: GovernanceSubtaskId;
  readonly target?: string;
}

export type MemoTraceEvent =
  | {
      readonly kind: 'governance-validation';
      readonly projection: (typeof projections)[number];
      readonly purpose: 'read' | 'receipt';
      readonly outcome: (typeof validations)[number];
      readonly request?: string;
      readonly file?: string;
    }
  | {
      readonly kind: 'governance-retirement';
      readonly rule: GovernanceSubtaskId;
      readonly target: string;
      readonly versions: readonly GovernanceVersion[];
    }
  | {
      readonly kind: 'governance-input';
      readonly input: GovernanceDataKind;
      readonly target?: string;
      readonly source: 'projection' | 'facts' | 'checkpoint';
      readonly commitId: number;
      readonly previousCommitId?: number;
      readonly retained: boolean;
      readonly changeVersion: number;
      readonly generation: number;
    }
  | (MemoIdentity & {
      readonly kind: 'memo';
      readonly decision: 'skip' | 'execute';
      readonly reason: (typeof memoReasons)[number];
      readonly versions: readonly GovernanceVersion[];
      readonly previous?: readonly GovernanceVersion[];
      readonly policy?: string;
      readonly previousPolicy?: string;
      readonly dataVersion: string;
      readonly clientHasPrimary: boolean;
      readonly payload: 'summary' | 'paged' | 'reuse' | 'send';
      readonly generation: number;
      readonly changeVersion: number;
      readonly journal: number;
      readonly producer?: string;
      readonly revision?: string;
      readonly lookupUs: number;
      readonly durationUs: number;
    })
  | (MemoIdentity & {
      readonly kind: 'memo-error';
      readonly stage: (typeof requestStages)[number];
      readonly durationUs: number;
    })
  | (MemoIdentity & {
      readonly kind: 'memo-report';
      readonly status: 'ok' | 'error' | 'invalid';
      readonly accepted: boolean;
      readonly reason: (typeof reportReasons)[number];
      readonly pending: 'write' | 'evict' | 'remove' | 'unchanged';
    })
  | (MemoIdentity & {
      readonly kind: 'memo-publication';
      readonly action: 'write' | 'evict' | 'discard';
      readonly reason: (typeof publicationReasons)[number];
      readonly versions: readonly GovernanceVersion[];
    });

export const traceRule: z.ZodType<GovernanceSubtaskId> = z.enum(
  Object.keys(ruleDependencies) as GovernanceSubtaskId[],
);
const input = z.enum(Object.values(ruleDependencies).flat());
const version = z.object({
  kind: input,
  target: tracePath.optional(),
  commitId: traceCount,
});
const identity = {
  request: traceRequest,
  rule: traceRule,
  target: tracePath.optional(),
};

export const memoTraceEvent: z.ZodType<MemoTraceEvent> = z.discriminatedUnion(
  'kind',
  [
    z.object({
      kind: z.literal('governance-validation'),
      projection: z.enum(projections),
      purpose: z.enum(['read', 'receipt']),
      outcome: z.enum(validations),
      request: traceRequest.optional(),
      file: tracePath.optional(),
    }),
    z.object({
      kind: z.literal('governance-retirement'),
      rule: traceRule,
      target: tracePath,
      versions: z.array(version),
    }),
    z.object({
      kind: z.literal('governance-input'),
      input,
      target: tracePath.optional(),
      source: z.enum(['projection', 'facts', 'checkpoint']),
      commitId: traceCount,
      previousCommitId: traceCount.optional(),
      retained: z.boolean(),
      changeVersion: traceCount,
      generation: traceCount,
    }),
    z.object({
      ...identity,
      kind: z.literal('memo'),
      decision: z.enum(['skip', 'execute']),
      reason: z.enum(memoReasons),
      versions: z.array(version),
      previous: z.array(version).optional(),
      policy: traceKey.optional(),
      previousPolicy: traceKey.optional(),
      dataVersion: traceKey,
      clientHasPrimary: z.boolean(),
      payload: z.enum(['summary', 'paged', 'reuse', 'send']),
      generation: traceCount,
      changeVersion: traceCount,
      journal: traceCount,
      producer: traceKey.optional(),
      revision: traceKey.optional(),
      lookupUs: traceCount,
      durationUs: traceCount,
    }),
    z.object({
      ...identity,
      kind: z.literal('memo-error'),
      stage: z.enum(requestStages),
      durationUs: traceCount,
    }),
    z.object({
      ...identity,
      kind: z.literal('memo-report'),
      status: z.enum(['ok', 'error', 'invalid']),
      accepted: z.boolean(),
      reason: z.enum(reportReasons),
      pending: z.enum(['write', 'evict', 'remove', 'unchanged']),
    }),
    z.object({
      ...identity,
      kind: z.literal('memo-publication'),
      action: z.enum(['write', 'evict', 'discard']),
      reason: z.enum(publicationReasons),
      versions: z.array(version),
    }),
  ],
);
