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
  isSourceConfigHistory,
  isSourceQueryHistory,
} from '../core/analysis-cache/snapshot-schema';
import {
  type LiminaArtifactNamespace,
  resolveArtifactNamespacePath,
} from '../domain/artifacts/namespace';
import type { GraphFinding } from '../graph-check/findings';
import type { SourceFinding } from '../source-check/findings';
import type { ProofMembership } from './proof-membership';
import {
  observeVerdict,
  publishVerdict,
  type VerdictPublication,
} from './verdict-store';

const VERDICT_CACHE_SCHEMA = 5;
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
  readonly domain: VerdictFile;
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

export interface SourceKnipPlanEntry {
  readonly target: string;
  readonly digest: string;
  readonly closure: readonly string[];
  readonly projectFiles: readonly string[];
  readonly entryFiles: readonly string[];
}

export type KnipPlans = Record<string, SourceKnipPlanEntry>;

export interface SourceKnipVerdictEntry {
  readonly checks: number;
  readonly digest: string;
  readonly plan: string;
  readonly target: string;
  readonly groups: 1;
}

interface SourceImportRules {
  readonly files: Record<
    string,
    {
      checks: number;
      records: Record<string, Record<string, string>>;
    }
  >;
}

// An individual rule can succeed beside a failed one. Only a complete
// project has the digests and check count needed to skip the entire read.
export type SourceImportVerdictEntry = SourceImportRules &
  (
    | { readonly partial: true }
    | (ProjectVerdictEntry<SourceFinding> & {
        readonly partial?: false;
        readonly factsDigest: string;
        readonly selection?: string;
        readonly observed?: {
          readonly workspace: string;
          readonly imports: string;
        };
      })
  );

export interface SourceVerdictCacheData {
  readonly importAuthority: Record<string, SourceImportVerdictEntry>;
  readonly knip?: Record<string, SourceKnipVerdictEntry>;
  readonly knipPlans?: KnipPlans;
  readonly ownership: Record<string, ProjectVerdictEntry<SourceFinding>>;
  readonly tsconfigGovernance?: Record<
    string,
    ProjectVerdictEntry<SourceFinding>
  >;
}

export interface ProofVerdictCacheData {
  readonly membership?: ProofMembership;
  readonly coverage?: {
    readonly policy: string;
    // Only a fully covered inventory has a reusable success digest.
    readonly digest?: string;
    readonly allowed: readonly string[];
  };
  readonly ancestors: Readonly<Record<string, string>>;
}

export type VerdictDomain = 'graph' | 'proof' | 'source';
type VerdictFile = VerdictDomain | 'source-queries';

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
  domain: VerdictFile,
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

function isPathList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((file) => typeof file === 'string' && file.length > 0)
  );
}

function isMembershipRow(input: unknown): boolean {
  if (
    !isRecord(input) ||
    !isPathList(input.files) ||
    !isPathList(input.entries) ||
    typeof input.checker !== 'string'
  )
    return false;
  const item = input.ancestor;
  return (
    item === undefined ||
    (isRecord(item) &&
      typeof item.commonDirectory === 'string' &&
      typeof item.configPath === 'string' &&
      isPathList(item.entries) &&
      isPathList(item.witnesses))
  );
}

function isMembershipIndex(input: unknown): boolean {
  return (
    isRecord(input) &&
    (input.history === undefined || isSourceConfigHistory(input.history)) &&
    isPathList(input.required) &&
    isPathList(input.gaps) &&
    isRecord(input.counts) &&
    Object.values(input.counts).every(
      (count) => isCount(count) && count !== 0,
    ) &&
    isRecord(input.projects) &&
    Object.values(input.projects).every(isMembershipRow)
  );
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

function isImportSummary(value: Record<string, unknown>): boolean {
  if (value.partial === true) return Object.keys(value).length === 2;
  const { observed, partial, selection } = value;
  return (
    (partial === undefined || partial === false) &&
    isFactEntry(value) &&
    (observed === undefined ||
      (isRecord(observed) &&
        typeof observed.workspace === 'string' &&
        observed.workspace.length > 0 &&
        typeof observed.imports === 'string' &&
        observed.imports.length > 0)) &&
    (selection === undefined || typeof selection === 'string')
  );
}

function isSourceImportEntry(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.files) || !isImportSummary(value))
    return false;
  let count = 0;
  for (const file of Object.values(value.files)) {
    if (
      !isRecord(file) ||
      !isCount(file.checks) ||
      !isRecord(file.records) ||
      Object.values(file.records).some(
        (record) =>
          !isRecord(record) ||
          Object.values(record).some(
            (value) => typeof value !== 'string' || !value,
          ),
      )
    )
      return false;
    count += Number(file.checks);
  }
  return value.partial === true || count === value.checks;
}

function isReusableVerdict(domain: VerdictFile, data: unknown): boolean {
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
    case 'source-queries': {
      return isSourceQueryHistory(data);
    }
    case 'source': {
      return (
        isRecord(data.importAuthority) &&
        Object.values(data.importAuthority).every(isSourceImportEntry) &&
        isProjectTable(data.ownership) &&
        (data.tsconfigGovernance === undefined ||
          isProjectTable(data.tsconfigGovernance)) &&
        (data.knipPlans === undefined ||
          (isRecord(data.knipPlans) &&
            Object.entries(data.knipPlans).every(
              ([target, plan]) =>
                isRecord(plan) &&
                plan.target === target &&
                typeof plan.digest === 'string' &&
                Boolean(plan.digest) &&
                isPathList(plan.closure) &&
                isPathList(plan.projectFiles) &&
                isPathList(plan.entryFiles),
            ))) &&
        (data.knip === undefined ||
          (isRecord(data.knip) &&
            Object.entries(data.knip).every(
              ([target, row]) =>
                Boolean(target) &&
                isRecord(row) &&
                row.target === target &&
                isCount(row.checks) &&
                row.groups === 1 &&
                typeof row.digest === 'string' &&
                Boolean(row.digest) &&
                typeof row.plan === 'string' &&
                Boolean(row.plan),
            )))
      );
    }
    case 'proof': {
      const coverage = data.coverage;
      return (
        (data.membership === undefined || isMembershipIndex(data.membership)) &&
        isRecord(data.ancestors) &&
        Object.values(data.ancestors).every(
          (digest) => typeof digest === 'string' && digest.length > 0,
        ) &&
        (coverage === undefined ||
          (isRecord(coverage) &&
            typeof coverage.policy === 'string' &&
            (coverage.digest === undefined ||
              typeof coverage.digest === 'string') &&
            Array.isArray(coverage.allowed) &&
            coverage.allowed.every((file) => typeof file === 'string')))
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
  Partial<Record<VerdictFile, VerdictObservation>>
>();

export function verdictCacheRevision(
  scope: VerdictCacheScope,
  domain: VerdictFile,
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
  domain: VerdictFile,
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

// Proof and Source qualify their rows against current facts and applicable
// rules. The full config version still gates whether serialization is safe.
function verdictConfigVersion(
  config: ResolvedLiminaConfig,
  domain: VerdictFile,
) {
  const version = effectiveConfigVersion(config);
  return version === undefined || domain === 'graph'
    ? version
    : analysisHash(JSON.stringify([domain, config.rootDir, config.configPath]));
}

export function readVerdictCache<TData>(
  scope: VerdictCacheScope,
  domain: VerdictFile,
): TData | undefined {
  if (!scope.enabled) return undefined;
  const configVersion = verdictConfigVersion(scope.config, domain);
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

function isShallowIdenticalRecord(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!isRecord(left) || !isRecord(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key) || !Object.is(left[key], right[key])) {
      return false;
    }
  }
  return true;
}

export async function writeVerdictCache<TData>(
  scope: VerdictCacheScope,
  domain: VerdictFile,
  data: TData,
): Promise<string | undefined> {
  if (!scope.enabled) return undefined;
  const observed = observations.get(scope)?.[domain];
  const baseline = observed ? observed.revision : 'missing';
  if (baseline === undefined) return undefined;
  if (
    observed?.data !== undefined &&
    isShallowIdenticalRecord(observed.data, data)
  ) {
    return undefined;
  }
  if (
    !isReusableVerdict(domain, data) ||
    isDeepStrictEqual(observed?.data, data)
  )
    return undefined;
  const configVersion = verdictConfigVersion(scope.config, domain);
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
