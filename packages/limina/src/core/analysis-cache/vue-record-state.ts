import type { VueProjectSemanticIdentity } from '#checkers';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import {
  hasActivePathBindingReplay,
  PathBindingReplay,
} from '#utils/path-binding';
import { vueCompilerPathPolicy } from '../../checker/vue-semantic-identity';
import { isPublishedNativeData } from '../../domain/analysis/native-evidence-freeze';
import { evaluateDeclarationLoading } from '../declaration-governance/loading';
import { isDeclarationFile } from '../import-graph/declaration-classifier';
import { deriveCompilerCoverage } from '../typescript-semantic/compiler-coverage';
import type { TypeScriptSemanticProject } from '../typescript-semantic/contracts';
import { observeNativeFileIdentity } from '../typescript-semantic/native-file-identity';
import type { DiscoveryRecord } from './contracts';
import { encodeData } from './data-codec';
import { analysisHash } from './identity';
import type { NativeAnalysisCache } from './native-cache';
import { hasSameOwnerList } from './native-context-rebind';
import { createQueryDataPool } from './record-table';
import { retainData } from './snapshot-records';
import { observeTypeEnvironment } from './type-environment';
import type {
  VueContextRecord,
  VueDeclarationCoverageReceipt,
  VueQueryRecord,
} from './vue-contracts';
import { bindVueExecutionInputs } from './vue-execution-inputs';
import {
  VUE_ANALYSIS_ADAPTER,
  vueDataIdentity,
  vueModuleContextId,
} from './vue-identity';
import { VueInputTrace } from './vue-inputs';
import { VueModuleReplay } from './vue-module-replay';
import { vueModuleTarget } from './vue-module-result';
import { observeVueTools } from './vue-toolchain-inputs';

function vueEnvironmentProject(
  identity: VueProjectSemanticIdentity,
): TypeScriptSemanticProject {
  return {
    configPath: identity.configPath,
    fileNames: identity.fileNames,
    options: identity.options,
    projectReferences: identity.projectReferences,
    workspaceSourceBoundary: { identity: '', has: () => true },
  };
}
export class VueRecordState {
  #queryData?: ReturnType<typeof createQueryDataPool>;
  readonly trace: VueInputTrace;
  readonly queries: Record<string, VueQueryRecord>;
  readonly identity: VueProjectSemanticIdentity;
  readonly cache: NativeAnalysisCache;
  constructor(
    identity: VueProjectSemanticIdentity,
    cache: NativeAnalysisCache,
    previous?: VueContextRecord,
    reusableModules?: VueContextRecord,
  ) {
    this.identity = identity;
    this.cache = cache;
    this.trace = new VueInputTrace(cache.inputs, identity);
    this.trace.moduleReplay = new VueModuleReplay({
      cache,
      identity,
      trace: this.trace,
      previous: previous ?? reusableModules,
      restored: previous !== undefined,
    });
    this.queries = { ...previous?.queries };
    if (previous !== undefined) this.#inherit(previous);
    bindVueExecutionInputs(
      identity,
      cache.inputs,
      this.trace.dependencies.values(),
      cache.configReads.replay(),
    );
  }

  #inherit(previous: VueContextRecord): void {
    for (const dependency of previous.dependencies)
      this.trace.dependencies.set(dependency.inputId, dependency);
    for (const member of previous.members) this.trace.members.add(member);
    Object.assign(this.trace.generated, previous.generated);
    Object.assign(this.trace.declarationCoverage, previous.declarationCoverage);
  }

  captureQuery(
    key: string,
    kind: VueQueryRecord['kind'],
    result: unknown,
  ): void {
    this.#queryData ??= createQueryDataPool();
    this.queries[key] = { kind, data: this.#queryData(encodeData(result)) };
  }

  capture(previous: VueContextRecord | undefined): VueContextRecord {
    this.#queryData = undefined;
    observeVueTools(this.identity, this.trace);
    const members = [...this.trace.members].sort(compareCodeUnits);
    const environment = observeTypeEnvironment(
      vueEnvironmentProject(this.identity),
      this.cache.inputs,
      { tsModule: this.identity.toolchain.tsModule },
    );
    const dependencies = new Map(this.trace.dependencies);
    for (const dependency of environment.dependencies)
      dependencies.set(dependency.inputId, dependency);
    return retainData(previous, {
      adapter: VUE_ANALYSIS_ADAPTER,
      project: {
        configPath: this.identity.configPath,
        sourceConfigPath: this.identity.outputProjection?.sourceConfigPath,
      },
      identity: vueDataIdentity(this.identity),
      dependencies: dependencies.values().toArray(),
      environment,
      members,
      generated: { ...this.trace.generated },
      declarationCoverage: { ...this.trace.declarationCoverage },
      queries: { ...this.queries },
      queryIds: Object.keys(this.queries).sort(compareCodeUnits),
      moduleResolutions: this.trace.moduleReplay?.records ?? {},
      moduleContextId: vueModuleContextId(this.identity),
      complete: this.trace.complete && environment.evidence !== 'unknown',
    });
  }
}

export function vueRecordRejection(
  cache: NativeAnalysisCache,
  identity: VueProjectSemanticIdentity,
  record: VueContextRecord,
  moduleOwners?: string,
): string | undefined {
  const checks = [
    ['vue-context-incomplete', record.complete],
    ['toolchain-input-changed', !cache.inputs.toolchainChanged],
    [
      'vue-config-closure-changed',
      cache.inputs.configCurrent(
        identity.configClosure.map(({ filePath }) => filePath),
      ),
    ],
    [
      'vue-context-identity-changed',
      analysisHash(record.identity) === analysisHash(vueDataIdentity(identity)),
    ],
    [
      'vue-context-input-stale',
      record.dependencies.every((input) => cache.inputs.valid(input)),
    ],
  ] as const;
  const rejection = checks.find(([, valid]) => !valid)?.[0];
  if (rejection !== undefined) return rejection;
  if (!hasCurrentVueCoverage(identity, record, moduleOwners))
    return 'vue-coverage-changed';
  return isCurrentVueEnvironment(cache, identity, record)
    ? undefined
    : 'vue-environment-unqualified';
}
function isCurrentVueEnvironment(
  cache: NativeAnalysisCache,
  identity: VueProjectSemanticIdentity,
  record: VueContextRecord,
): boolean {
  const environment = observeTypeEnvironment(
    vueEnvironmentProject(identity),
    cache.inputs,
    { tsModule: identity.toolchain.tsModule },
  );
  // Environment dependencies invalidate this Vue context and its owned queries.
  // Another independently qualified installation keeps its own authority.
  return (
    environment.evidence !== 'unknown' &&
    analysisHash(environment) === analysisHash(record.environment)
  );
}

function hasSameDeclarationDecision(
  previous: VueDeclarationCoverageReceipt,
  current: VueDeclarationCoverageReceipt,
): boolean {
  return (
    previous.allowed === current.allowed &&
    previous.state === current.state &&
    previous.completeness === current.completeness &&
    previous.members.length === current.members.length &&
    previous.members.every((member, index) => member === current.members[index])
  );
}

// The compiler observed each target's physical binding while deciding its
// owners. Only a complete transcript can replace repeating those decisions.
// Root declaration loading and live region policy are checked independently.
export function vueModuleOwnerVersion(
  identity: VueProjectSemanticIdentity,
  record: VueContextRecord,
  reads?: readonly DiscoveryRecord[],
): string | undefined {
  const plan = identity.declarationLoading;
  const index = plan?.coverage;
  if (
    !index ||
    plan?.purpose !== 'graph' ||
    index.universe.discovery !== 'closed' ||
    index.universe.inputVersion !== index.inputVersion ||
    !isPublishedNativeData(index)
  )
    return undefined;
  const owners = new Map<string, readonly string[]>();
  for (const resolution of Object.values(record.moduleResolutions)) {
    const target = vueModuleTarget(resolution.result);
    if (target === undefined) return undefined;
    if (target === null) continue;
    if (resolution.targetOwners === null) {
      if (
        !Object.hasOwn(
          record.declarationCoverage,
          normalizeAbsolutePath(target),
        )
      )
        return undefined;
      continue;
    }
    if (!hasSameOwnerList(owners.get(target), resolution.targetOwners))
      return undefined;
    owners.set(target, resolution.targetOwners);
  }
  if (reads) {
    const bindings = new Set<string>();
    for (const { descriptor, path, key } of reads)
      if (
        descriptor.kind === 'file-binding' &&
        descriptor.path === path &&
        key === JSON.stringify(['file-binding', path])
      )
        bindings.add(path);
    for (const target of owners.keys())
      if (!bindings.has(normalizeAbsolutePath(target))) return undefined;
  }
  return analysisHash([
    index.universe,
    vueCompilerPathPolicy(identity).identity,
    [...owners].sort(([a], [b]) => compareCodeUnits(a, b)),
  ]);
}

function hasCurrentVueCoverage(
  identity: VueProjectSemanticIdentity,
  record: VueContextRecord,
  moduleOwners?: string,
): boolean {
  const plan = identity.declarationLoading;
  if (plan === undefined) return true;
  const fileKey = vueCompilerPathPolicy(identity).key;
  const rootNames = new Set(identity.fileNames.map(fileKey));
  for (const [file, previous] of Object.entries(record.declarationCoverage)) {
    const current = evaluateDeclarationLoading(plan, rootNames, fileKey, file);
    if (!hasSameDeclarationDecision(previous, current)) return false;
  }
  if (plan.purpose !== 'type-provider') {
    for (const file of identity.fileNames) {
      if (
        isDeclarationFile(file) &&
        !evaluateDeclarationLoading(plan, rootNames, fileKey, file).allowed
      )
        return false;
    }
  }
  if (moduleOwners && moduleOwners === vueModuleOwnerVersion(identity, record))
    return true;
  const index = plan.coverage;
  const checkResolutions = () => {
    const ownersByTarget = new Map<string, readonly string[] | null>();
    for (const resolution of Object.values(record.moduleResolutions)) {
      const target = vueModuleTarget(resolution.result);
      if (target === undefined) return false;
      if (target === null) continue;
      if (resolution.targetOwners === null) {
        if (
          !Object.hasOwn(
            record.declarationCoverage,
            normalizeAbsolutePath(target),
          )
        )
          return false;
        continue;
      }
      let owners = ownersByTarget.get(target);
      if (owners === undefined) {
        const coverage = deriveCompilerCoverage(
          index,
          observeNativeFileIdentity(target, index.inputVersion),
          fileKey,
        );
        owners =
          coverage.completeness === 'complete' &&
          (coverage.state === 'unique' || coverage.state === 'uncovered')
            ? coverage.members.map((member) => member.configId)
            : null;
        ownersByTarget.set(target, owners);
      }
      if (owners === null || !hasSameOwnerList(resolution.targetOwners, owners))
        return false;
    }
    return true;
  };
  return hasActivePathBindingReplay(true)
    ? checkResolutions()
    : new PathBindingReplay({ reuseLeafBindings: true }).run(checkResolutions);
}
