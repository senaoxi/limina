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

const event: z.ZodType<IncrementalEvent> = z.union([
  lifecycleTraceEvent,
  coreTraceEvent,
  compilerTraceEvent,
  factsTraceEvent,
  memoTraceEvent,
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
  events: z.array(row),
});
export const incrementalReport: z.ZodType<IncrementalReport> = z.object({
  version: z.literal(1),
  local: stream,
  daemonStatus: z.enum(['not-requested', 'missing', 'received']),
  daemon: stream.optional(),
});
