export type FactDomain = 'graph' | 'source' | 'proof';

export interface FactRequest {
  readonly domain: FactDomain;
  readonly snapshotId: string;
  readonly generation: number;
  readonly configVersion: string | undefined;
  // Client-held dependency signatures. A match suppresses only the matching
  // fact payload, never an invocation, rule, or publication.
  readonly known?: ReadonlyMap<string, string>;
}

export interface FactBinding {
  readonly domain: FactDomain;
  readonly factId: string;
  readonly snapshotId: string;
  readonly generation: number;
}

export type SourceFactDecisions = Map<string, 'collected' | 'adopted'>;

export interface FactMetrics {
  readonly visited: number;
  readonly collected: number;
  readonly reused: number;
  readonly adopted: number;
  readonly validationUs: number;
  readonly collectionUs: number;
}

export interface FactManifest extends FactBinding {
  readonly configVersion: string | undefined;
  readonly changeVersion: number;
  readonly metrics: FactMetrics;
  readonly projects: readonly string[];
  readonly matches: readonly { projectPath: string; matchedDigest: string }[];
}
