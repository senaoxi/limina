import { z } from 'zod';
import type {
  IncrementalEvent,
  IncrementalReport,
  IncrementalStream,
} from '../application/analysis/incremental-trace';
import { clientTraceEvent } from './incremental-client';
import { compilerTraceEvent } from './incremental-compiler';
import { coreTraceEvent } from './incremental-core';
import { factsTraceEvent } from './incremental-facts';
import { traceCount, traceOrdinal, traceRequest } from './incremental-fields';
import { lifecycleTraceEvent } from './incremental-lifecycle';
import { memoTraceEvent } from './incremental-memo';
import { incrementalResourceUsage } from './incremental-resources';
import { workTraceCounts, workTraceEvent } from './incremental-work';

const event: z.ZodType<IncrementalEvent> = z.union([
  lifecycleTraceEvent,
  coreTraceEvent,
  compilerTraceEvent,
  factsTraceEvent,
  memoTraceEvent,
  workTraceEvent,
  clientTraceEvent,
]);
const row = z.object({
  seq: traceOrdinal,
  atUs: traceCount,
  batch: traceOrdinal.optional(),
  event,
});
const stream: z.ZodType<IncrementalStream> = z.object({
  id: traceRequest,
  omitted: traceCount,
  workCounts: workTraceCounts.optional(),
  events: z.array(row),
  usage: incrementalResourceUsage.optional(),
});
export const incrementalReport: z.ZodType<IncrementalReport> = z.object({
  version: z.literal(1),
  local: stream,
  daemonStatus: z.enum(['not-requested', 'missing', 'received']),
  daemon: stream.optional(),
});
