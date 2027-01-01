import { z } from 'zod';
import type { LiminaCheckRunDaemonSummary } from '../check-reporting/snapshot/types';
import type { EndpointFailure } from '../daemon/endpoint';
import type { GovernanceSubtaskId } from '../governance/subscriptions';
import { traceCount, tracePath, traceRequest } from './incremental-fields';
import { traceRule } from './incremental-memo';

const outcomes = ['evaluated', 'local-reuse'] as const;
const work = z.enum(outcomes);
const deliveryFailure = [
  'disconnected',
  'versions',
  'summary',
  'client-data',
] as const;
const fallback = [
  'unavailable',
  'project-check',
  'inconsistent',
  'access-denied',
] as const;

export type ClientTraceEvent =
  | {
      kind: 'daemon-fallback';
      stage: EndpointFailure['stage'];
      code: EndpointFailure['code'];
    }
  | {
      kind: 'client-summary';
      mode: LiminaCheckRunDaemonSummary['analysisMode'];
      ipcCalls: number;
      ipcBytes: number;
      ipcUs: number;
      codecUs: number;
      workUs: number;
      analysisUs: number;
      queueUs: number;
      connectUs: number;
      bindUs: number;
    }
  | {
      kind: 'client-request';
      request: string;
      rule: GovernanceSubtaskId;
      target?: string;
    }
  | {
      kind: 'client-delivery';
      request: string;
      rpcUs: number;
      delivery: 'execute' | 'skip' | 'fallback' | 'failed';
      reason?: (typeof deliveryFailure)[number];
      payload?: 'received' | 'reused' | 'none';
    }
  | {
      kind: 'client-callback';
      request: string;
      outcome:
        | (typeof outcomes)[number]
        | 'import-files'
        | 'skip'
        | 'omitted'
        | 'failed';
      durationUs?: number;
      hitFiles?: number;
      dirtyFiles?: number;
    }
  | {
      kind: 'client-fallback';
      domain: 'graph' | 'source' | 'proof';
      reason: (typeof fallback)[number];
    }
  | {
      kind: 'client-graph-pass';
      projects: number;
      reused: number;
      durationUs: number;
    }
  | {
      kind: 'client-graph-project';
      config: string;
      rule: 'graph:project-references' | 'graph:reference-completeness';
      outcome: (typeof outcomes)[number];
      durationUs?: number;
    }
  | {
      kind: 'client-source-file';
      config: string;
      file: string;
      request?: string;
      outcome: 'dirty' | 'hit';
    }
  | {
      kind: 'client-source-project';
      config: string;
      rule:
        | 'source:tsconfig-scope'
        | 'source:project-ownership'
        | 'source:import-authority';
      outcome: (typeof outcomes)[number];
    }
  | {
      kind: 'client-proof-coverage';
      request?: string;
      files: number;
      gaps: number;
      checked: number;
    }
  | {
      kind: 'client-proof-ancestor';
      request?: string;
      config: string;
      outcome: (typeof outcomes)[number];
    }
  | {
      kind: 'client-knip-package';
      directory: string;
      outcome: 'executed' | 'failed' | 'local-reuse';
      cache?: 'reuse' | 'refresh' | 'clear' | 'none';
      durationUs?: number;
    };

export const clientTraceEvent: z.ZodType<ClientTraceEvent> =
  z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('daemon-fallback'),
      stage: z.enum([
        'read-owner',
        'parse-owner',
        'probe-owner',
        'startup',
        'connect',
        'handshake',
        'queue',
        'prepare',
      ]),
      code: z.enum([
        'private-directory',
        'corrupt-record',
        'permission-denied',
        'process-exited',
        'address-missing',
        'connection-refused',
        'timeout',
        'incompatible',
        'caller-environment',
        'busy',
        'reload-required',
        'disconnected',
        'unavailable',
      ]),
    }),
    z.object({
      kind: z.literal('client-summary'),
      mode: z.enum(['cold', 'incremental', 'prewarm', 'warm']),
      ipcCalls: traceCount,
      ipcBytes: traceCount,
      ipcUs: traceCount,
      codecUs: traceCount,
      workUs: traceCount,
      analysisUs: traceCount,
      queueUs: traceCount,
      connectUs: traceCount,
      bindUs: traceCount,
    }),
    z.object({
      kind: z.literal('client-request'),
      request: traceRequest,
      rule: traceRule,
      target: tracePath.optional(),
    }),
    z.object({
      kind: z.literal('client-delivery'),
      request: traceRequest,
      rpcUs: traceCount,
      delivery: z.enum(['execute', 'skip', 'fallback', 'failed']),
      reason: z.enum(deliveryFailure).optional(),
      payload: z.enum(['received', 'reused', 'none']).optional(),
    }),
    z.object({
      kind: z.literal('client-callback'),
      request: traceRequest,
      outcome: z.enum([
        ...work.options,
        'import-files',
        'skip',
        'omitted',
        'failed',
      ]),
      durationUs: traceCount.optional(),
      hitFiles: traceCount.optional(),
      dirtyFiles: traceCount.optional(),
    }),
    z.object({
      kind: z.literal('client-fallback'),
      domain: z.enum(['graph', 'source', 'proof']),
      reason: z.enum(fallback),
    }),
    z.object({
      kind: z.literal('client-graph-pass'),
      projects: traceCount,
      reused: traceCount,
      durationUs: traceCount,
    }),
    z.object({
      kind: z.literal('client-graph-project'),
      config: tracePath,
      rule: z.enum([
        'graph:project-references',
        'graph:reference-completeness',
      ]),
      outcome: work,
      durationUs: traceCount.optional(),
    }),
    z.object({
      kind: z.literal('client-source-file'),
      config: tracePath,
      file: tracePath,
      request: traceRequest.optional(),
      outcome: z.enum(['dirty', 'hit']),
    }),
    z.object({
      kind: z.literal('client-source-project'),
      config: tracePath,
      rule: z.enum([
        'source:tsconfig-scope',
        'source:project-ownership',
        'source:import-authority',
      ]),
      outcome: work,
    }),
    z.object({
      kind: z.literal('client-proof-coverage'),
      request: traceRequest.optional(),
      files: traceCount,
      gaps: traceCount,
      checked: traceCount,
    }),
    z.object({
      kind: z.literal('client-proof-ancestor'),
      request: traceRequest.optional(),
      config: tracePath,
      outcome: work,
    }),
    z.object({
      kind: z.literal('client-knip-package'),
      directory: tracePath,
      outcome: z.enum(['executed', 'failed', 'local-reuse']),
      cache: z.enum(['reuse', 'refresh', 'clear', 'none']).optional(),
      durationUs: traceCount.optional(),
    }),
  ]);
