import { z } from 'zod';
import { traceCount, tracePath } from './incremental-fields';

const selectionReasons = [
  'partial',
  'cache-unavailable',
  'no-candidate',
  'context-changed',
  'journal-overflow',
  'unqualified-input',
  'unknown-consumer',
  'shared-reads',
  'qualified',
] as const;
const waveStops = [
  'propagate',
  'unchanged',
  'no-consumers',
  'already-collected',
  'no-baseline',
  'partial',
] as const;
const projectActions = ['collected', 'reused', 'adopted', 'retained'] as const;
const knipReasons = [
  'reset',
  'journal-overflow',
  'root-config',
  'watch-degraded',
  'removed-package',
  'new-package',
  'structure',
  'members',
  'manifest',
  'config',
  'file',
  'stamp-collision',
  'directory',
  'project-invalidated',
  'project-incremental',
  'cache-dependency',
  'target-disabled',
  'cache-unavailable',
  'incomplete',
  'completed',
] as const;

// Disappearing from the evidence map is different from a negative file probe.
const stampStates = ['untracked', 'missing', 'stamped'] as const;
const knipSources = [
  'project',
  'batch',
  'journal',
  'cache-dependency',
] as const;

export type KnipTraceInput =
  | { via: (typeof knipSources)[number]; path: string }
  | {
      via: 'stamp';
      path: string;
      before: (typeof stampStates)[number];
      after: (typeof stampStates)[number];
    };

const stampState = z.enum(stampStates);
const knipInput: z.ZodType<KnipTraceInput> = z.discriminatedUnion('via', [
  z.object({
    via: z.enum(knipSources),
    path: tracePath,
  }),
  z.object({
    via: z.literal('stamp'),
    path: tracePath,
    before: stampState,
    after: stampState,
  }),
]);

export type KnipTraceReason = (typeof knipReasons)[number];
export type FactProjectAction = (typeof projectActions)[number];
export type FactWaveStop = (typeof waveStops)[number];

export interface FactTraceScope {
  domain: 'graph' | 'source';
  background: boolean;
  partial: boolean;
}

export type FactsTraceEvent =
  | (FactTraceScope & {
      kind: 'facts-selection';
      reason: (typeof selectionReasons)[number];
      direct?: readonly string[];
      selected: readonly string[];
      durationUs: number;
    })
  | (FactTraceScope & {
      kind: 'facts-wave';
      wave: number;
      from: readonly string[];
      to: readonly string[];
      stop: FactWaveStop;
      durationUs: number;
    })
  | (FactTraceScope & {
      kind: 'facts-project';
      config: string;
      sourceConfig?: string;
      action: FactProjectAction;
      matched: boolean;
      digestChanged?: boolean;
      outgoingChanged?: boolean;
      targetsChanged?: boolean;
      addedTargets?: readonly string[];
      removedTargets?: readonly string[];
    })
  | (FactTraceScope & {
      kind: 'facts';
      visited: number;
      collected: number;
      matched: number;
      reused: number;
      adopted: number;
      retained: number;
      payloads: number;
      validationUs: number;
      collectionUs: number;
      durationUs: number;
    })
  | {
      kind: 'proof-membership';
      previous: boolean;
      updated: readonly string[];
      removed: readonly string[];
      reused: readonly string[];
      changed: readonly string[];
      compared: number;
      removedFiles: number;
      durationUs: number;
    }
  | {
      kind: 'knip-package';
      packageDirectory: string;
      action: 'invalidated' | 'pending' | 'reused' | 'dropped';
      reason: KnipTraceReason;
      input?: KnipTraceInput;
      clearKnipCache?: boolean;
      checks?: number;
    }
  | {
      kind: 'knip-select';
      pending: number;
      reused: number;
      total: number;
      durationUs: number;
    };

const scope = {
  domain: z.enum(['graph', 'source']),
  background: z.boolean(),
  partial: z.boolean(),
};
const paths = z.array(tracePath).max(256);
export const factsTraceEvent: z.ZodType<FactsTraceEvent> = z.discriminatedUnion(
  'kind',
  [
    z.object({
      kind: z.literal('facts-selection'),
      ...scope,
      reason: z.enum(selectionReasons),
      direct: paths.optional(),
      selected: paths,
      durationUs: traceCount,
    }),
    z.object({
      kind: z.literal('facts-wave'),
      ...scope,
      wave: traceCount,
      from: paths,
      to: paths,
      stop: z.enum(waveStops),
      durationUs: traceCount,
    }),
    z.object({
      kind: z.literal('facts-project'),
      ...scope,
      config: tracePath,
      sourceConfig: tracePath.optional(),
      action: z.enum(projectActions),
      matched: z.boolean(),
      digestChanged: z.boolean().optional(),
      outgoingChanged: z.boolean().optional(),
      targetsChanged: z.boolean().optional(),
      addedTargets: paths.optional(),
      removedTargets: paths.optional(),
    }),
    z.object({
      kind: z.literal('facts'),
      ...scope,
      visited: traceCount,
      collected: traceCount,
      matched: traceCount,
      reused: traceCount,
      adopted: traceCount,
      retained: traceCount,
      payloads: traceCount,
      validationUs: traceCount,
      collectionUs: traceCount,
      durationUs: traceCount,
    }),
    z.object({
      kind: z.literal('proof-membership'),
      previous: z.boolean(),
      updated: paths,
      removed: paths,
      reused: paths,
      changed: z.array(tracePath).max(4096),
      compared: traceCount,
      removedFiles: traceCount,
      durationUs: traceCount,
    }),
    z.object({
      kind: z.literal('knip-package'),
      packageDirectory: tracePath,
      action: z.enum(['invalidated', 'pending', 'reused', 'dropped']),
      reason: z.enum(knipReasons),
      input: knipInput.optional(),
      clearKnipCache: z.boolean().optional(),
      checks: traceCount.optional(),
    }),
    z.object({
      kind: z.literal('knip-select'),
      pending: traceCount,
      reused: traceCount,
      total: traceCount,
      durationUs: traceCount,
    }),
  ],
);
