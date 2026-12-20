import type { ResolvedLiminaConfig } from '#config/runner';
import { analysisHash } from '#utils/analysis-hash';
import { compareCodeUnits } from '#utils/collections';
import { digestFile } from '#utils/file-digest';
import { residentAnalysis } from '#utils/resident-analysis';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { deserialize, serialize } from 'node:v8';
import { effectiveConfigVersion } from '../config/analysis-version';
import {
  type LiminaArtifactNamespace,
  resolveArtifactNamespacePath,
} from '../domain/artifacts/namespace';
import type { GraphFinding } from '../graph-check/findings';
import type { ProofFinding } from '../proof/findings';
import type { SourceFinding } from '../source-check/findings';
import type { SourceCheckIssue } from '../source-check/report';
import {
  observeVerdict,
  publishVerdict,
  type VerdictPublication,
} from './verdict-store';

const VERDICT_CACHE_SCHEMA = 4;
const CHECKSUM_BYTES = 32;
const liminaVersion: string = (() => {
  try {
    return (
      createRequire(import.meta.url)('limina/package.json') as {
        version: string;
      }
    ).version;
  } catch {
    return '0.0.0-dev';
  }
})();

interface VerdictCacheEnvelope<TData> {
  readonly configPath: string;
  readonly configVersion: string;
  readonly data: TData;
  readonly domain: VerdictDomain;
  readonly liminaVersion: string;
  readonly schema: typeof VERDICT_CACHE_SCHEMA;
  readonly publication: string;
}

export interface ProjectVerdictEntry<TFinding> {
  readonly checks: number;
  readonly digest: string;
  readonly findings: readonly TFinding[];
}

export interface GraphVerdictEntry extends ProjectVerdictEntry<GraphFinding> {
  readonly completenessChecks: number;
  readonly factsDigest: string;
}
export interface GraphVerdictCacheData {
  readonly cycles?: ProjectVerdictEntry<GraphFinding>;
  readonly projects: Record<string, GraphVerdictEntry>;
}

export interface SourceKnipVerdictEntry {
  readonly checks: number;
  readonly digest: string;
  readonly findings: readonly SourceFinding[];
  readonly sourceIssues: readonly SourceCheckIssue[];
}

export interface SourceImportVerdictEntry
  extends ProjectVerdictEntry<SourceFinding> {
  readonly factsDigest: string;
  readonly files: Record<string, { checks: number; digest: string }>;
}
export interface SourceVerdictCacheData {
  readonly importAuthority: Record<string, SourceImportVerdictEntry>;
  readonly knip?: SourceKnipVerdictEntry;
  readonly ownership: Record<string, ProjectVerdictEntry<SourceFinding>>;
  readonly tsconfigGovernance?: ProjectVerdictEntry<SourceFinding>;
}

const proofPhases = [
  'project routes and configs',
  'checker coverage targets',
  'proof allowlist',
  'source coverage',
] as const;

export interface ProofVerdictCacheData {
  readonly phaseChecks: Readonly<Record<(typeof proofPhases)[number], number>>;
  readonly checks: number;
  readonly checkerCoverageCount: number;
  readonly digest: string;
  readonly dtsConfigCount: number;
  readonly entryProjectCount: number;
  readonly expectedSourceFileCount: number;
  readonly findings: readonly ProofFinding[];
  readonly graphCoverageCount: number;
}

export type VerdictDomain = 'graph' | 'proof' | 'source';

export interface PendingVerdict {
  readonly namespace: LiminaArtifactNamespace;
  readonly file: string;
  readonly baseline: string;
  readonly bytes: Buffer;
}

export interface VerdictCacheScope extends VerdictPublication {
  readonly pending?: PendingVerdict[];
  readonly config: ResolvedLiminaConfig;
  readonly enabled: boolean;
}

function verdictFilePath(
  namespace: LiminaArtifactNamespace,
  configPath: string,
  domain: VerdictDomain,
): string {
  return resolveArtifactNamespacePath(
    namespace,
    'cache',
    'governance-v1',
    analysisHash(configPath),
    `${domain}.v8`,
  );
}

export function canUseVerdictCache(options: {
  config: ResolvedLiminaConfig;
  force?: boolean;
  hasCustomMocks?: boolean;
}): boolean {
  return (
    options.config.cache !== false &&
    options.force !== true &&
    options.hasCustomMocks !== true &&
    effectiveConfigVersion(options.config) !== undefined
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function isCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Only reuse clean checks. Diagnostics belong to the current execution and
// may carry domain-specific data that cannot be validated as a generic row.
function isCleanEntry(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.digest === 'string' &&
    value.digest.length > 0 &&
    isCount(value.checks) &&
    Array.isArray(value.findings) &&
    value.findings.length === 0
  );
}

function isProjectTable(value: unknown): boolean {
  return isRecord(value) && Object.values(value).every(isCleanEntry);
}

function isFactEntry(value: unknown): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    isCleanEntry(value) &&
    typeof value.factsDigest === 'string' &&
    value.factsDigest.length > 0
  );
}

function isSourceImportEntry(value: unknown): boolean {
  if (!isFactEntry(value) || !isRecord(value.files)) return false;
  let count = 0;
  for (const file of Object.values(value.files)) {
    if (
      !isRecord(file) ||
      !isCount(file.checks) ||
      typeof file.digest !== 'string' ||
      !file.digest
    )
      return false;
    count += Number(file.checks);
  }
  return count === value.checks;
}

function isReusableVerdict(domain: VerdictDomain, data: unknown): boolean {
  if (!isRecord(data)) return false;
  switch (domain) {
    case 'graph': {
      return (
        isRecord(data.projects) &&
        Object.values(data.projects).every(
          (entry) => isFactEntry(entry) && isCount(entry.completenessChecks),
        ) &&
        (data.cycles === undefined || isCleanEntry(data.cycles))
      );
    }
    case 'source': {
      return (
        isRecord(data.importAuthority) &&
        Object.values(data.importAuthority).every(isSourceImportEntry) &&
        isProjectTable(data.ownership) &&
        (data.tsconfigGovernance === undefined ||
          isCleanEntry(data.tsconfigGovernance)) &&
        (data.knip === undefined ||
          (isRecord(data.knip) &&
            isCleanEntry(data.knip) &&
            Array.isArray(data.knip.sourceIssues) &&
            data.knip.sourceIssues.length === 0))
      );
    }
    case 'proof': {
      const phases = data.phaseChecks;
      if (!isRecord(phases) || proofPhases.some((key) => !isCount(phases[key])))
        return false;
      return (
        proofPhases.reduce((sum, key) => sum + Number(phases[key]), 0) ===
          data.checks &&
        phases['source coverage'] === data.expectedSourceFileCount &&
        isCleanEntry(data) &&
        [
          data.checkerCoverageCount,
          data.dtsConfigCount,
          data.entryProjectCount,
          data.expectedSourceFileCount,
          data.graphCoverageCount,
        ].every(isCount)
      );
    }
    default: {
      return false;
    }
  }
}

interface VerdictObservation {
  readonly revision: string | undefined;
  readonly data: unknown;
}

const observations = new WeakMap<
  VerdictCacheScope,
  Partial<Record<VerdictDomain, VerdictObservation>>
>();

export function verdictCacheRevision(
  scope: VerdictCacheScope,
  domain: VerdictDomain,
): string | undefined {
  return observations.get(scope)?.[domain]?.revision;
}

function freezeVerdict(value: unknown): void {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value))
    return;
  if (!Array.isArray(value) && !isRecord(value))
    throw new Error('Invalid verdict data.');
  Object.freeze(value);
  for (const child of Object.values(value)) freezeVerdict(child);
}

function decodeVerdict<TData>(
  bytes: Buffer,
  revision: string,
  domain: VerdictDomain,
  configPath: string,
  configVersion: string,
): TData | undefined {
  const resident = residentAnalysis();
  const key = `verdict:${revision}`;
  let envelope = resident?.borrow<VerdictCacheEnvelope<TData>>(key);
  if (envelope === undefined) {
    if (bytes.length <= CHECKSUM_BYTES) return undefined;
    const payload = bytes.subarray(CHECKSUM_BYTES);
    const checksum = createHash('sha256').update(payload).digest();
    if (!checksum.equals(bytes.subarray(0, CHECKSUM_BYTES))) return undefined;
    envelope = deserialize(payload) as VerdictCacheEnvelope<TData>;
    if (
      !isRecord(envelope) ||
      envelope.schema !== VERDICT_CACHE_SCHEMA ||
      typeof envelope.publication !== 'string' ||
      envelope.publication.length === 0 ||
      envelope.domain !== domain ||
      !isReusableVerdict(domain, envelope.data)
    )
      return undefined;
    if (resident) {
      freezeVerdict(envelope);
      resident.retain(key, envelope, bytes.length * 8, [], 'history');
    }
  }
  return envelope.domain === domain &&
    envelope.liminaVersion === liminaVersion &&
    envelope.configPath === configPath &&
    envelope.configVersion === configVersion
    ? envelope.data
    : undefined;
}

export function readVerdictCache<TData>(
  scope: VerdictCacheScope,
  domain: VerdictDomain,
): TData | undefined {
  if (!scope.enabled) return undefined;
  const configVersion = effectiveConfigVersion(scope.config);
  if (configVersion === undefined) return undefined;
  const { configPath } = scope.config;
  const { bytes, revision } = observeVerdict(
    verdictFilePath(scope.namespace, configPath, domain),
  );
  let data: TData | undefined;
  if (bytes !== undefined && revision !== undefined) {
    try {
      data = decodeVerdict<TData>(
        bytes,
        revision,
        domain,
        configPath,
        configVersion,
      );
    } catch {
      // Corrupt payloads remain replaceable against their actual physical revision.
    }
  }
  const saved = observations.get(scope) ?? {};
  const first = saved[domain];
  // A second read during one invocation may disqualify its plan, never rebase it.
  if (!first) saved[domain] = { revision, data };
  else if (first.revision !== revision)
    saved[domain] = { revision: undefined, data: undefined };
  observations.set(scope, saved);
  return data;
}

export async function writeVerdictCache<TData>(
  scope: VerdictCacheScope,
  domain: VerdictDomain,
  data: TData,
): Promise<string | undefined> {
  if (!scope.enabled || !isReusableVerdict(domain, data)) return undefined;
  const observed = observations.get(scope)?.[domain];
  const baseline = observed ? observed.revision : 'missing';
  if (baseline === undefined || isDeepStrictEqual(observed?.data, data))
    return undefined;
  const configVersion = effectiveConfigVersion(scope.config);
  if (configVersion === undefined) return undefined;
  const { configPath } = scope.config;
  let payload: Buffer;
  try {
    payload = serialize({
      configPath,
      configVersion,
      data,
      domain,
      liminaVersion,
      // Keep A -> B -> A distinct from the original physical A.
      publication: randomUUID(),
      schema: VERDICT_CACHE_SCHEMA,
    } satisfies VerdictCacheEnvelope<TData>);
  } catch {
    return undefined;
  }
  const checksum = createHash('sha256').update(payload).digest();
  const file = verdictFilePath(scope.namespace, configPath, domain);
  const bytes = Buffer.concat([checksum, payload]);
  if (scope.pending) {
    // A TaskReadView is released before command publication. Only retain the
    // serialized candidate and its physical parent, never callbacks into it.
    if (scope.beforePublish || scope.canPublish) return undefined;
    scope.assertCurrent?.();
    scope.pending.push({ namespace: scope.namespace, file, baseline, bytes });
    return undefined;
  }
  return publishVerdict(scope, file, baseline, bytes);
}

export function hashFileContentList(
  files: Iterable<string>,
  knownDigests?: ReadonlyMap<string, string>,
): readonly [string, string | null][] {
  const unique = [...new Set(files)].sort(compareCodeUnits);
  return unique.map((file) => {
    const known = knownDigests?.get(file);
    if (known !== undefined) return [file, known] as const;
    try {
      return [file, digestFile(file).hash] as const;
    } catch {
      return [file, null] as const;
    }
  });
}
