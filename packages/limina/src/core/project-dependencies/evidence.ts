import type { ResolvedCheckerModuleName } from '#checkers';
import { isPublishedNativeData } from '../../domain/analysis/native-evidence-freeze';
import {
  isDecodedRecord,
  isRecordTableData,
} from '../analysis-cache/record-table';
import type { SupplementalAssessment } from '../build-graph/pending-supplemental-assessment';
import type { PreparedDependencyFact } from '../framework-semantic/contracts';
import type { ImportRuntimeResolutionEvidence } from '../import-analysis/evidence';
import type { ImportRecord } from '../import-analysis/records';
import type { CanonicalImportResolutionEvidence } from '../import-analysis/runner';
import { classifyImportRuntimeEvidence } from '../import-analysis/runtime-evidence';
import type { NativeDependencyFact } from '../typescript-semantic/dependency-fact';
import type { ProjectDependencyRequest } from './contracts';
import {
  getProjectSemanticCacheIdentity,
  getWorkspaceSourceBoundarySnapshotIdentity,
} from './identity';

type CheckerEvidence =
  | { kind: 'native'; fact: NativeDependencyFact }
  | { kind: 'framework'; fact: PreparedDependencyFact }
  | {
      kind: 'direct';
      target: ResolvedCheckerModuleName | null;
      typeScriptResolution: ResolvedCheckerModuleName | null;
      semantic?: Omit<
        NonNullable<CanonicalImportResolutionEvidence['semanticEvidence']>,
        'profile'
      >;
      failure?: CanonicalImportResolutionEvidence['semanticFailure'];
    }
  | {
      kind: 'supplemental';
      assessment: SupplementalAssessment;
    }
  | { kind: 'unobserved' };

type Immutable<T> = { readonly [K in keyof T]: Immutable<T[K]> };

export interface ProjectDependencyEvidence {
  readonly context: {
    readonly identity: string;
    readonly configPath: string;
    readonly resolverConfigPath: string;
    readonly generation: number;
    readonly packageRootDir: string;
    readonly workspaceSourceBoundaryIdentity: string;
    readonly authority: Immutable<
      ProjectDependencyRequest['context']['semanticAuthority']
    >;
  };
  readonly occurrence?: Immutable<ImportRecord>;
  readonly resolutionMode?: string;
  readonly checker: Immutable<CheckerEvidence>;
  // Undefined means not observed, not a failed runtime resolution.
  readonly runtime?: Immutable<ImportRuntimeResolutionEvidence>;
  readonly oxcResolvedFilePath?: string | null;
  readonly eligibility?: Immutable<
    CanonicalImportResolutionEvidence['eligibility']
  >;
}

function isSnapshotObject(value: unknown): value is object {
  return value !== null && typeof value === 'object';
}

const frozenSnapshots = new WeakSet<object>();
const frozenRequestContexts = new WeakMap<
  ProjectDependencyRequest,
  ProjectDependencyEvidence['context']
>();

function isImmutableSharedData(value: object): boolean {
  if (
    frozenSnapshots.has(value) ||
    isPublishedNativeData(value) ||
    isRecordTableData(value)
  )
    return true;
  const candidate: object = value;
  return (
    isDecodedRecord(candidate) &&
    !(candidate instanceof Map) &&
    !(candidate instanceof Set)
  );
}

function freezeSnapshot<T>(value: T): T {
  if (!isSnapshotObject(value) || isImmutableSharedData(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) freezeSnapshot(item);
  } else {
    const record = value as Record<string, unknown>;
    for (const key in record) {
      if (Object.hasOwn(record, key)) freezeSnapshot(record[key]);
    }
  }
  Object.freeze(value);
  frozenSnapshots.add(value);
  return value;
}

const publishedEvidence = new WeakSet<ProjectDependencyEvidence>();

export function restoreDependencyEvidence(
  evidence: ProjectDependencyEvidence,
): void {
  freezeSnapshot(evidence);
  publishedEvidence.add(evidence);
}

function freezeOwnedSnapshot<T extends object>(value: T): T {
  Object.freeze(value);
  frozenSnapshots.add(value);
  return value;
}

function publishEvidence(
  evidence: ProjectDependencyEvidence,
): ProjectDependencyEvidence {
  Object.freeze(evidence);
  frozenSnapshots.add(evidence);
  publishedEvidence.add(evidence);
  return evidence;
}

function cloneAndFreeze<T>(value: T): T {
  if (!isSnapshotObject(value) || isImmutableSharedData(value)) return value;
  if (Array.isArray(value)) {
    const length = value.length;
    const copy = Array.from({ length });
    for (let index = 0; index < length; index += 1)
      copy[index] = cloneAndFreeze(value[index]);
    return freezeOwnedSnapshot(copy) as T;
  }
  if (Object.getPrototypeOf(value) === Object.prototype) {
    const copy: Record<string, unknown> = {};
    const record = value as Record<string, unknown>;
    for (const key in record) {
      if (Object.hasOwn(record, key)) copy[key] = cloneAndFreeze(record[key]);
    }
    return freezeOwnedSnapshot(copy) as T;
  }
  return freezeSnapshot(structuredClone(value));
}

export function cloneDependencyEvidence(
  evidence: ProjectDependencyEvidence,
): ProjectDependencyEvidence {
  const result = publishedEvidence.has(evidence)
    ? Object.freeze({ ...evidence })
    : cloneAndFreeze(evidence);
  publishedEvidence.add(result);
  return result;
}

function createContext(
  request: ProjectDependencyRequest,
): ProjectDependencyEvidence['context'] {
  const cached = frozenRequestContexts.get(request);
  if (cached !== undefined) return cached;
  const context = freezeOwnedSnapshot({
    identity: getProjectSemanticCacheIdentity(request),
    configPath: request.context.configPath,
    resolverConfigPath: request.context.resolverConfigPath,
    generation: request.context.generation,
    packageRootDir: request.context.packageRootDir,
    workspaceSourceBoundaryIdentity: getWorkspaceSourceBoundarySnapshotIdentity(
      request.context.workspaceSourceBoundary,
    ),
    authority: cloneAndFreeze(
      request.context.semanticAuthority,
    ) as ProjectDependencyEvidence['context']['authority'],
  });
  frozenRequestContexts.set(request, context);
  return context;
}

function createDirectCheckerEvidence(
  evidence: CanonicalImportResolutionEvidence,
): Immutable<CheckerEvidence> {
  const semantic = evidence.semanticEvidence;
  const typeScriptResolution = cloneAndFreeze(evidence.typeScriptResolution);
  const frozenSemantic =
    semantic === undefined
      ? undefined
      : freezeOwnedSnapshot({
          framework: semantic.framework,
          identityId: semantic.identityId,
          provenance: semantic.provenance,
          resolutionMode: semantic.resolutionMode,
          semanticSpecifier: semantic.semanticSpecifier,
          sourceRecord: cloneAndFreeze(semantic.sourceRecord),
          target: cloneAndFreeze(semantic.target),
        });
  return freezeOwnedSnapshot({
    kind: 'direct' as const,
    typeScriptResolution,
    target:
      frozenSemantic === undefined
        ? typeScriptResolution
        : frozenSemantic.target,
    failure: cloneAndFreeze(evidence.semanticFailure),
    semantic: frozenSemantic,
  }) as Immutable<CheckerEvidence>;
}

const UNOBSERVED_CHECKER: Immutable<CheckerEvidence> = freezeOwnedSnapshot({
  kind: 'unobserved' as const,
});

export function createDirectDependencyEvidence(options: {
  request: ProjectDependencyRequest;
  evidence: CanonicalImportResolutionEvidence;
  importRecord: ImportRecord;
  nativeFact?: NativeDependencyFact;
  resolutionMode: string;
}): ProjectDependencyEvidence {
  const work = options.request.runtimeWork;
  if (work) work.directEvidence++;
  return publishEvidence({
    context: createContext(options.request),
    occurrence: cloneAndFreeze(options.importRecord) as Immutable<ImportRecord>,
    resolutionMode: options.resolutionMode,
    checker:
      options.nativeFact === undefined
        ? createDirectCheckerEvidence(options.evidence)
        : (freezeOwnedSnapshot({
            kind: 'native' as const,
            fact: cloneAndFreeze(options.nativeFact),
          }) as Immutable<CheckerEvidence>),
    runtime: cloneAndFreeze(
      options.evidence.runtimeEvidence,
    ) as ProjectDependencyEvidence['runtime'],
    oxcResolvedFilePath: options.evidence.oxcResolvedFilePath,
    eligibility: cloneAndFreeze(
      options.evidence.eligibility,
    ) as ProjectDependencyEvidence['eligibility'],
  });
}

export function createPreparedDependencyEvidence(options: {
  request: ProjectDependencyRequest;
  fact: PreparedDependencyFact;
}): ProjectDependencyEvidence {
  const fact = cloneAndFreeze(options.fact);
  return publishEvidence({
    context: createContext(options.request),
    occurrence: fact.importRecord as Immutable<ImportRecord>,
    resolutionMode: options.fact.resolutionMode,
    checker: freezeOwnedSnapshot({
      kind: 'framework' as const,
      fact,
    }) as Immutable<CheckerEvidence>,
    runtime: options.fact.runtimeOnly
      ? (freezeSnapshot(
          classifyImportRuntimeEvidence({
            compilerOptions: options.request.context.compilerOptions,
            containingFile: options.fact.importRecord.filePath,
            extensions: options.request.context.extensions,
            oxcResolvedFilePath: null,
            specifier: options.fact.importRecord.specifier,
            typeScriptResolution: options.fact.target,
          }),
        ) as ProjectDependencyEvidence['runtime'])
      : undefined,
  });
}

export function createUnobservedDependencyEvidence(
  request: ProjectDependencyRequest,
): ProjectDependencyEvidence {
  return publishEvidence({
    context: createContext(request),
    checker: UNOBSERVED_CHECKER,
  });
}

export function getDependencyCheckerTarget(
  evidence: ProjectDependencyEvidence,
): ResolvedCheckerModuleName | null {
  const checker = evidence.checker;
  return checker.kind === 'unobserved'
    ? null
    : getObservedCheckerTarget(checker);
}

function getObservedCheckerTarget(
  checker: Exclude<
    ProjectDependencyEvidence['checker'],
    { kind: 'unobserved' }
  >,
): ResolvedCheckerModuleName | null {
  if (checker.kind === 'supplemental') return null;
  if (checker.kind === 'native') return checker.fact.resolution.target;
  return checker.kind === 'framework' ? checker.fact.target : checker.target;
}
