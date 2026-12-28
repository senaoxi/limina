import { z } from 'zod';
import {
  traceCount,
  traceKey,
  traceOrdinal,
  tracePath,
} from './incremental-fields';

const categories = [
  'native',
  'library',
  'vue',
  'framework',
  'implementation-reference',
  'producer-mapping',
  'derived-graph',
] as const;
const roles = [
  'pending',
  'locked',
  'dependency',
  'declaration-candidate',
  'type-evidence',
  'output-projection',
  'source',
  'projection',
  'graph',
  'candidate-validation',
  'type-provider',
  'execution-inputs',
  'implementation-reference',
  'producer-output-mapping',
  'baseline',
  'incremental',
] as const;

interface ResolutionTrace {
  config: string;
  importer: string;
  query: string;
  mode: 'import' | 'require' | 'default';
  result:
    | { status: 'resolved'; path: string }
    | { status: 'unresolved' }
    | { status: 'failed' };
  durationUs: number;
}

export type CompilerTraceEvent =
  | {
      kind: 'program-create';
      category: (typeof categories)[number];
      role: (typeof roles)[number];
      config: string;
      sourceConfigs?: readonly string[];
      pass: number;
      countedInBatch: boolean;
      rootCount: number;
      roots: readonly string[];
      outcome: 'created' | 'failed';
      durationUs: number;
    }
  | (ResolutionTrace & {
      kind: 'resolution-callback';
      channel: 'module' | 'type' | 'library';
      answer: 'direct' | 'computed' | 'receipt' | 'failed';
      calls: number;
    })
  | (ResolutionTrace & {
      kind: 'native-module-resolution';
      origin: 'compiler' | 'runtime';
      typescriptCalls: number;
    });

const resolution = {
  config: tracePath,
  importer: tracePath,
  query: traceKey,
  mode: z.enum(['import', 'require', 'default']),
  result: z.discriminatedUnion('status', [
    z.object({ status: z.literal('resolved'), path: tracePath }),
    z.object({ status: z.literal('unresolved') }),
    z.object({ status: z.literal('failed') }),
  ]),
  durationUs: traceCount,
};

export const compilerTraceEvent: z.ZodType<CompilerTraceEvent> =
  z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('program-create'),
      category: z.enum(categories),
      role: z.enum(roles),
      config: tracePath,
      sourceConfigs: z.array(tracePath).max(256).optional(),
      pass: traceOrdinal,
      countedInBatch: z.boolean(),
      rootCount: traceCount,
      roots: z.array(tracePath).max(4096),
      outcome: z.enum(['created', 'failed']),
      durationUs: traceCount,
    }),
    z.object({
      kind: z.literal('resolution-callback'),
      ...resolution,
      channel: z.enum(['module', 'type', 'library']),
      answer: z.enum(['direct', 'computed', 'receipt', 'failed']),
      calls: traceCount,
    }),
    z.object({
      kind: z.literal('native-module-resolution'),
      ...resolution,
      origin: z.enum(['compiler', 'runtime']),
      typescriptCalls: traceCount,
    }),
  ]);
