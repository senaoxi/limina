import type { SourceProjectEntry } from '../core/facts/source-entries';
import type { ProofPlan } from '../proof/plan';
import type { SourcePlanEvidence } from '../source-check/plan';
import type { VerdictDomain } from './verdict-cache';

export interface PlanRequest {
  readonly domain: VerdictDomain;
  readonly snapshotId: string;
  readonly generation: number;
  readonly configVersion: string | undefined;
  readonly revision?: string;
}

export interface PlanBinding {
  readonly domain: VerdictDomain;
  readonly planId: string;
  readonly snapshotId: string;
  readonly generation: number;
}

export interface PlanMetrics {
  readonly visited: number;
  readonly collected: number;
  readonly reused: number;
  readonly adopted: number;
  readonly validationUs: number;
  readonly planningUs: number;
}

export interface ProjectWork {
  readonly projectPath: string;
  readonly reason: 'unproven' | 'changed';
}

interface ProjectPlan {
  readonly mode: 'reuse' | 'incremental' | 'full';
  readonly work: readonly ProjectWork[];
  readonly matches: readonly { projectPath: string; matchedDigest: string }[];
}

export type GovernanceExecutionPlan = PlanBinding & {
  readonly configVersion: string | undefined;
  readonly changeVersion: number;
  readonly revision: string | undefined;
  readonly metrics: PlanMetrics;
} & (
    | (ProjectPlan & {
        readonly domain: 'graph';
        readonly graphCycleDigest?: string;
      })
    | (ProjectPlan & {
        readonly domain: 'source';
        readonly sourceEntries?: readonly SourceProjectEntry[];
        readonly sourceEvidence: SourcePlanEvidence;
      })
    | { readonly domain: 'proof'; readonly proof: ProofPlan }
  );
