import { z } from 'zod';
import { traceCount } from './incremental-fields';

interface ProcessWindow {
  wallUs: number;
  userUs: number;
  systemUs: number;
}

export interface IncrementalResourceUsage {
  command: ProcessWindow;
  background?: ProcessWindow;
  ambient?: ProcessWindow;
  end: { rssBytes: number; heapUsedBytes: number; externalBytes: number };
  residentCacheBytes?: number;
}

const processWindow = z.object({
  wallUs: traceCount,
  userUs: traceCount,
  systemUs: traceCount,
});

export const incrementalResourceUsage: z.ZodType<IncrementalResourceUsage> =
  z.object({
    command: processWindow,
    background: processWindow.optional(),
    ambient: processWindow.optional(),
    end: z.object({
      rssBytes: traceCount,
      heapUsedBytes: traceCount,
      externalBytes: traceCount,
    }),
    residentCacheBytes: traceCount.optional(),
  });
