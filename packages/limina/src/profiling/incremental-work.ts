import { z } from 'zod';
import type { IncrementalEvent } from '../application/analysis/incremental-trace';
import { traceCount, traceOrdinal, tracePath } from './incremental-fields';

type Completion = 'completed' | 'failed';
const validationOutcomes = ['reused', 'stable', 'managed', 'failed'] as const;

export type WorkTraceEvent = { durationUs: number } & (
  | {
      kind: 'runtime-collection';
      config: string;
      hit: boolean;
      fileSlots: number;
      preparationHits: number;
      preparationMisses: number;
      directEvidence: number;
      dependencies: number;
      outcome: Completion;
    }
  | {
      kind: 'epoch-validation';
      epoch: number;
      replay: number;
      revision: number;
      entries: number;
      visited: number;
      hits: number;
      outcome: (typeof validationOutcomes)[number];
    }
  | {
      kind: 'command-inputs';
      visited: number;
      listings: number;
      changes: number;
    }
  | {
      kind: 'checkpoint-validation';
      stamps: number;
      visited: number;
      hit: boolean;
    }
  | {
      kind: 'workspace-discovery';
      candidates: number;
      members: number;
      outcome: Completion;
    }
  | {
      kind: 'managed-writes';
      outputs: number;
      registered: number;
      outcome: Completion;
    }
);

export type WorkTraceCounts = Record<WorkTraceEvent['kind'], number>;
export const workTraceCounts: z.ZodType<WorkTraceCounts> = z.strictObject({
  'runtime-collection': traceCount,
  'epoch-validation': traceCount,
  'checkpoint-validation': traceCount,
  'command-inputs': traceCount.default(0),
  'workspace-discovery': traceCount,
  'managed-writes': traceCount,
});

const completion = z.enum(['completed', 'failed']);
const events = [
  z.strictObject({
    kind: z.literal('runtime-collection'),
    config: tracePath,
    hit: z.boolean(),
    fileSlots: traceCount,
    preparationHits: traceCount,
    preparationMisses: traceCount,
    directEvidence: traceCount,
    dependencies: traceCount,
    outcome: completion,
    durationUs: traceCount,
  }),
  z.strictObject({
    kind: z.literal('epoch-validation'),
    epoch: traceOrdinal,
    replay: traceOrdinal,
    revision: traceCount,
    entries: traceCount,
    visited: traceCount,
    hits: traceCount,
    outcome: z.enum(validationOutcomes),
    durationUs: traceCount,
  }),
  z.strictObject({
    kind: z.literal('command-inputs'),
    visited: traceCount,
    listings: traceCount,
    changes: traceCount,
    durationUs: traceCount,
  }),
  z.strictObject({
    kind: z.literal('checkpoint-validation'),
    stamps: traceCount,
    visited: traceCount,
    hit: z.boolean(),
    durationUs: traceCount,
  }),
  z.strictObject({
    kind: z.literal('workspace-discovery'),
    candidates: traceCount,
    members: traceCount,
    outcome: completion,
    durationUs: traceCount,
  }),
  z.strictObject({
    kind: z.literal('managed-writes'),
    outputs: traceCount,
    registered: traceCount,
    outcome: completion,
    durationUs: traceCount,
  }),
] as const;

export const workTraceEvent: z.ZodType<WorkTraceEvent> = z.discriminatedUnion(
  'kind',
  events,
);

export function isWorkTraceEvent(
  event: IncrementalEvent,
): event is WorkTraceEvent {
  return events.some((schema) => schema.shape.kind.value === event.kind);
}
