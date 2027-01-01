import { z } from 'zod';
import type { CacheFact } from '../application/analysis/observability-types';
import type { ProjectBatchSummary } from '../core/analysis-cache/project-batch';
import type { WorkspaceChangeKind } from '../daemon/change-journal';
import type { DaemonBindAnalysisSummary } from '../daemon/protocol';
import {
  traceCount,
  traceLabel,
  tracePath,
  traceRequest,
} from './incremental-fields';

export interface WorkspaceState {
  version: number;
  generation: number;
}
export type LifecycleTraceEvent =
  | {
      kind: 'limina-config';
      outcome: 'loaded' | 'failed';
      config?: string;
      inputs?: string[];
      durationUs: number;
    }
  | {
      kind: 'workspace-inputs';
      config: string;
      files: string[];
      cache: boolean;
    }
  | {
      kind: 'workspace-members';
      selection: 'discovered' | 'bound';
      selected: string[];
      present: string[];
      active: string[];
      configs: string[];
    }
  | { kind: 'command-aborted'; files: string[]; version: number }
  | { kind: 'command-finish'; approved: boolean; version: number }
  | { kind: 'knip-report'; accepted: boolean }
  | { kind: 'knip-publication'; completed: string[]; cacheRefreshed: string[] }
  | ({
      kind: 'command-admitted';
      invocation: string;
      history: 'start' | 'continuation';
      queueUs: number;
    } & WorkspaceState)
  | ({
      kind: 'workspace-bound';
      mode?: DaemonBindAnalysisSummary['mode'];
      reset: boolean;
      force: boolean;
      capabilities: readonly string[];
    } & WorkspaceState)
  | ({
      kind: 'command-ended';
      invocation: string;
      publishRequested: boolean;
    } & WorkspaceState)
  | {
      kind: 'journal';
      version: number;
      file?: string;
      event: WorkspaceChangeKind;
      effective: WorkspaceChangeKind;
      observed: boolean;
      viaExtends?: string;
    }
  | ({
      kind: 'batch-start';
      from: number;
      files: string[];
      directories: string[];
      overflow: boolean;
      contentOnly: boolean;
      capabilities: readonly string[];
      baseline: boolean;
      trigger: 'foreground' | 'background';
    } & WorkspaceState)
  | ({
      kind: 'batch-end';
      status: 'committed' | 'preempted' | 'failed';
      consumedThrough: number;
      preemptions: number;
      summary?: ProjectBatchSummary;
      durationUs: number;
    } & WorkspaceState)
  | ({
      kind: 'batch-consumed';
      producer?: number;
      consumedThrough: number;
      baseline: boolean;
      batchesRun: number;
      capabilities: readonly string[];
      durationUs: number;
    } & WorkspaceState)
  | {
      kind: 'source-expansion';
      outcome: 'declined' | 'drift' | 'cancelled' | 'failed';
      programs: number;
      fallbacks: number;
      durationUs: number;
    }
  | {
      kind: 'source-checkpoint';
      version: number;
      affected: string[];
      moved: string[];
      durationUs: number;
    }
  | {
      kind: 'config-dependencies';
      config: string;
      role: 'solution' | 'source';
      extended: string[];
      missing: string[];
      references: string[];
      durationUs: number;
    }
  | {
      kind: 'config-parse';
      config: string;
      role: 'project' | 'probe';
      outcome: 'parsed' | 'failed';
      roots?: string[];
      closure?: string[];
      durationUs: number;
    }
  | { kind: 'source-rows'; requested: string[]; missing: string[] }
  | { kind: 'analysis-phase'; phase: string; durationUs: number }
  | {
      kind: 'cache-decision';
      layer: string;
      subject?: string;
      stage: CacheFact['stage'];
      outcome: CacheFact['outcome'];
      origin?: CacheFact['origin'];
      causes?: string[];
    };

const state = { version: traceCount, generation: traceCount };
const capabilities = z.array(traceLabel);
const files = z.array(tracePath).max(256);
const change = z.enum([
  'created',
  'updated',
  'deleted',
  'directory',
  'unknown',
]);
export const lifecycleTraceEvent: z.ZodType<LifecycleTraceEvent> =
  z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('limina-config'),
      outcome: z.enum(['loaded', 'failed']),
      config: tracePath.optional(),
      inputs: files.optional(),
      durationUs: traceCount,
    }),
    z.object({
      kind: z.literal('workspace-inputs'),
      config: tracePath,
      files,
      cache: z.boolean(),
    }),
    z.object({
      kind: z.literal('workspace-members'),
      selection: z.enum(['discovered', 'bound']),
      selected: files,
      present: files,
      active: files,
      configs: files,
    }),
    z.object({
      kind: z.literal('command-aborted'),
      version: traceCount,
      files,
    }),
    z.object({
      kind: z.literal('command-finish'),
      version: traceCount,
      approved: z.boolean(),
    }),
    z.object({ kind: z.literal('knip-report'), accepted: z.boolean() }),
    z.object({
      kind: z.literal('knip-publication'),
      completed: files,
      cacheRefreshed: files,
    }),
    z.object({
      kind: z.literal('command-admitted'),
      ...state,
      invocation: traceRequest,
      history: z.enum(['start', 'continuation']),
      queueUs: traceCount,
    }),
    z.object({
      kind: z.literal('workspace-bound'),
      ...state,
      mode: z.enum(['cold', 'warm', 'incremental', 'prewarm']).optional(),
      reset: z.boolean(),
      force: z.boolean(),
      capabilities,
    }),
    z.object({
      kind: z.literal('command-ended'),
      ...state,
      invocation: traceRequest,
      publishRequested: z.boolean(),
    }),
    z.object({
      kind: z.literal('journal'),
      version: traceCount,
      file: tracePath.optional(),
      event: change,
      effective: change,
      observed: z.boolean(),
      viaExtends: tracePath.optional(),
    }),
    z.object({
      kind: z.literal('batch-start'),
      ...state,
      from: traceCount,
      files,
      directories: files,
      overflow: z.boolean(),
      contentOnly: z.boolean(),
      capabilities,
      baseline: z.boolean(),
      trigger: z.enum(['foreground', 'background']),
    }),
    z.object({
      kind: z.literal('batch-end'),
      ...state,
      status: z.enum(['committed', 'preempted', 'failed']),
      consumedThrough: traceCount,
      preemptions: traceCount,
      summary: z
        .object({
          discoveries: traceCount,
          lookups: traceCount,
          programs: traceCount,
          fallbacks: traceCount,
          full: traceCount,
          incremental: traceCount,
          reused: traceCount,
          removed: traceCount,
        })
        .optional(),
      durationUs: traceCount,
    }),
    z.object({
      kind: z.literal('batch-consumed'),
      ...state,
      producer: traceCount.optional(),
      consumedThrough: traceCount,
      baseline: z.boolean(),
      batchesRun: traceCount,
      capabilities,
      durationUs: traceCount,
    }),
    z.object({
      kind: z.literal('source-expansion'),
      outcome: z.enum(['declined', 'drift', 'cancelled', 'failed']),
      programs: traceCount,
      fallbacks: traceCount,
      durationUs: traceCount,
    }),
    z.object({
      kind: z.literal('source-checkpoint'),
      version: traceCount,
      affected: files,
      moved: files,
      durationUs: traceCount,
    }),
    z.object({
      kind: z.literal('config-dependencies'),
      config: tracePath,
      role: z.enum(['solution', 'source']),
      extended: files,
      missing: files,
      references: files,
      durationUs: traceCount,
    }),
    z.object({
      kind: z.literal('config-parse'),
      config: tracePath,
      role: z.enum(['project', 'probe']),
      outcome: z.enum(['parsed', 'failed']),
      roots: z.array(tracePath).max(4096).optional(),
      closure: files.optional(),
      durationUs: traceCount,
    }),
    z.object({
      kind: z.literal('source-rows'),
      requested: files,
      missing: files,
    }),
    z.object({
      kind: z.literal('analysis-phase'),
      phase: traceLabel,
      durationUs: traceCount,
    }),
    z.object({
      kind: z.literal('cache-decision'),
      layer: traceLabel,
      subject: tracePath.optional(),
      stage: z.enum(['lookup', 'admission', 'adoption', 'publication']),
      outcome: z.enum([
        'found',
        'absent',
        'corrupt',
        'unavailable',
        'admitted',
        'rejected',
        'bypassed',
        'adopted',
        'not-adopted',
        'published',
        'not-published',
        'failed',
      ]),
      origin: z
        .enum(['prior-disk', 'invocation-memory', 'mixed', 'unknown'])
        .optional(),
      causes: z.array(traceLabel).optional(),
    }),
  ]);
