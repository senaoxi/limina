import { z } from 'zod';
import { traceCount, traceOrdinal, tracePath } from './incremental-fields';

const actions = ['full', 'incremental', 'reused', 'removed'] as const;
const purposes = ['complete', 'source', 'producer-build'] as const;
const reasons = [
  'initial',
  'added',
  'removed',
  'overflow',
  'environment',
  'config',
  'extends',
  'root-added',
  'root-removed',
  'root-changed',
  'root-scope',
  'prior-read',
  'incomplete',
  'directory',
  'lookup',
] as const;
const origins = [
  'memo',
  'retained-context',
  'restored-context',
  'new-context',
  'adapter',
  'adapter-memo',
  'unavailable',
] as const;
const relations = [
  'declaration-provider',
  'framework-declaration',
  'framework-schedule',
] as const;

export type ProjectPlanReason = (typeof reasons)[number];
export type ReferenceFactOrigin = (typeof origins)[number];
type ProjectAction = (typeof actions)[number];
type GraphPurpose = (typeof purposes)[number];
export interface ProjectEdgeChange {
  action: 'added' | 'removed';
  relation: (typeof relations)[number];
  from: string;
  to: string;
}

export interface OwnershipChange {
  path: string;
  previous: string[];
  current: string[];
}

export type CoreTraceEvent =
  | {
      kind: 'project-probes';
      discovery: number;
      candidates: number;
      inputIndices?: number[];
      ownership: OwnershipChange[];
    }
  | {
      kind: 'project-plan';
      config: string;
      discovery: number;
      action: ProjectAction;
      priorComplete?: boolean;
      reasons: readonly ProjectPlanReason[];
      lookup?: { candidates: number; checked: number };
      evidence: readonly { reason: ProjectPlanReason; path: string }[];
    }
  | {
      kind: 'project-result';
      config: string;
      discovery: number;
      purpose: GraphPurpose;
      planned: ProjectAction;
      action: ProjectAction;
      sameSnapshot: boolean;
      producer?: number;
      complete?: boolean;
    }
  | {
      kind: 'core-select';
      config: string;
      decision: 'adopt' | 'handoff' | 'pending' | 'failed';
      scheduleDirty: boolean;
      durationUs: number;
    }
  | {
      kind: 'core-collect';
      config: string;
      outcome: 'completed' | 'unavailable' | 'failed' | 'drift';
      durationUs: number;
    }
  | {
      kind: 'reference-facts';
      config: string;
      origin: ReferenceFactOrigin;
      outcome: 'completed' | 'failed';
      durationUs: number;
    }
  | ({
      kind: 'project-edges';
      purpose: GraphPurpose;
      total: number;
    } & (
      | {
          baseline: 'unavailable';
          added?: never;
          removed?: never;
          changes?: never;
        }
      | {
          baseline: 'available';
          added: number;
          removed: number;
          changes: readonly ProjectEdgeChange[];
        }
    ));

const action = z.enum(actions);
const reason = z.enum(reasons);
const purpose = z.enum(purposes);
const planEvidence = z.object({ reason, path: tracePath });
const edgeChange = z.object({
  action: z.enum(['added', 'removed']),
  relation: z.enum(relations),
  from: tracePath,
  to: tracePath,
});

const edgeSummary = {
  kind: z.literal('project-edges'),
  purpose,
  total: traceCount,
};
const projectEdges = z.discriminatedUnion('baseline', [
  z.strictObject({ ...edgeSummary, baseline: z.literal('unavailable') }),
  z.strictObject({
    ...edgeSummary,
    baseline: z.literal('available'),
    added: traceCount,
    removed: traceCount,
    changes: z.array(edgeChange).max(256),
  }),
]);

const ownershipChange = z.object({
  path: tracePath,
  previous: z.array(tracePath).max(256),
  current: z.array(tracePath).max(256),
});
const projectProbes = z.object({
  kind: z.literal('project-probes'),
  discovery: traceOrdinal,
  candidates: traceCount,
  inputIndices: z.array(traceCount).min(1).max(256).optional(),
  ownership: z.array(ownershipChange).max(256),
});
const lookupEvidence = z.object({
  candidates: traceCount,
  checked: traceCount,
});

export const coreTraceEvent: z.ZodType<CoreTraceEvent> = z.discriminatedUnion(
  'kind',
  [
    projectProbes,
    z.object({
      kind: z.literal('project-plan'),
      config: tracePath,
      discovery: traceCount,
      action,
      priorComplete: z.boolean().optional(),
      reasons: z.array(reason).max(reasons.length),
      lookup: lookupEvidence.optional(),
      evidence: z.array(planEvidence).max(256),
    }),
    z.object({
      kind: z.literal('project-result'),
      config: tracePath,
      discovery: traceCount,
      purpose,
      planned: action,
      action,
      sameSnapshot: z.boolean(),
      producer: traceOrdinal.optional(),
      complete: z.boolean().optional(),
    }),
    z.object({
      kind: z.literal('core-select'),
      config: tracePath,
      decision: z.enum(['adopt', 'handoff', 'pending', 'failed']),
      scheduleDirty: z.boolean(),
      durationUs: traceCount,
    }),
    z.object({
      kind: z.literal('core-collect'),
      config: tracePath,
      outcome: z.enum(['completed', 'unavailable', 'failed', 'drift']),
      durationUs: traceCount,
    }),
    z.object({
      kind: z.literal('reference-facts'),
      config: tracePath,
      origin: z.enum(origins),
      outcome: z.enum(['completed', 'failed']),
      durationUs: traceCount,
    }),
    projectEdges,
  ],
);
