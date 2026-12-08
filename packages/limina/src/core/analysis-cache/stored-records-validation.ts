import { isPlainRecord } from '#utils/values';
import type { z } from 'zod';
import { hasDeclarationReceipt } from './declaration-schema';
import { isSharedValidatedDependency } from './dependency-schema';
import { parseImmutableFast } from './immutable-schema';
import { nativeFactEvidenceSchema } from './native-obligation-schema';
import { isRecordTableData } from './record-table';
import type { SnapshotRecordGroups } from './snapshot-shards';
import { VUE_ANALYSIS_ADAPTER } from './vue-identity';
import { isQualifiedVueModuleResult } from './vue-module-result';

export function countOwnKeys(record: Record<string, unknown>): number {
  let count = 0;
  for (const key in record) {
    if (Object.hasOwn(record, key)) count += 1;
  }
  return count;
}

const INPUT_KINDS = new Set([
  'config-mtime',
  'affecting-mtime',
  'content',
  'file',
  'directory',
  'directories',
  'entries',
  'realpath',
  'binding',
  'manifest',
  'type-packages',
  'directory-identity',
  'tree',
  'bytes',
  'missing-child',
]);
const RESOLUTION_CHANNELS = new Set([
  'module',
  'jsx-runtime',
  'environment-pragma',
  'lib-environment',
  'triple-slash-path',
  'triple-slash-types',
]);
const RESOLUTION_ORIGIN_ROUTES = new Set([
  'local',
  'package',
  'type-root',
  'incomplete',
]);
const ADMISSIONS = new Set(['admitted', 'excluded', 'unresolved']);
const VUE_QUERY_KINDS = new Set([
  'request-inventory',
  'compiler-source',
  'preparation',
  'runtime-preparation',
  'runtime-source-syntax',
  'runtime-resolution',
  'resolution',
  'evidence',
  'dependency-observation',
  'support-inputs',
  'type-environment-entries',
]);
const COVERAGE_STATES = new Set([
  'uncovered',
  'unavailable',
  'unique',
  'ambiguous',
]);
const RAW_TARGET_KNOWN_KEYS = new Set([
  'resolvedFileName',
  'extension',
  'isExternalLibraryImport',
  'originalPath',
  'primary',
  'resolutionOrigin',
  'packageId',
]);
const RAW_RESULT_KNOWN_KEYS = new Set([
  'resolvedModule',
  'resolvedTypeReferenceDirective',
  'failedLookupLocations',
  'affectingLocations',
]);

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (const item of value) {
    if (typeof item !== 'string') return false;
  }
  return true;
}

function isJsonValue(value: unknown): boolean {
  if (value === null) return true;
  const valueType = typeof value;
  if (valueType === 'string' || valueType === 'boolean') return true;
  if (valueType === 'number') return Number.isFinite(value as number);
  if (valueType !== 'object') return false;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!isJsonValue(item)) return false;
    }
    return true;
  }
  if (!isPlainRecord(value)) return false;
  for (const item of Object.values(value)) {
    if (!isJsonValue(item)) return false;
  }
  return true;
}

function isDependencyArray(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  for (const item of value) {
    if (isSharedValidatedDependency(item)) continue;
    if (
      !isPlainRecord(item) ||
      Object.keys(item).length !== 2 ||
      typeof item.inputId !== 'string' ||
      typeof item.expectedVersion !== 'string'
    )
      return false;
  }
  return true;
}

export function isValidResolutionOrigin(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const expectedKeys = value.originalPath === undefined ? 4 : 5;
  return (
    countOwnKeys(value) === expectedKeys &&
    value.version === 1 &&
    typeof value.compiler === 'string' &&
    typeof value.route === 'string' &&
    RESOLUTION_ORIGIN_ROUTES.has(value.route) &&
    typeof value.target === 'string' &&
    (value.originalPath === undefined || typeof value.originalPath === 'string')
  );
}

function isValidInputRecord(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  let expectedKeys = 3;
  if (value.contentStamp !== undefined) {
    if (typeof value.contentStamp !== 'string') return false;
    expectedKeys += 1;
  }
  if (value.textVersions !== undefined) {
    const text = value.textVersions;
    if (!isPlainRecord(text) || typeof text.utf8 !== 'string') return false;
    const textKeys = text.typescript === undefined ? 1 : 2;
    if (
      countOwnKeys(text) !== textKeys ||
      (text.typescript !== undefined && typeof text.typescript !== 'string')
    )
      return false;
    expectedKeys += 1;
  }
  return (
    countOwnKeys(value) === expectedKeys &&
    typeof value.path === 'string' &&
    typeof value.kind === 'string' &&
    INPUT_KINDS.has(value.kind) &&
    typeof value.version === 'string'
  );
}

export function isValidOccurrence(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const { compilerRequest, configurationSource, locator } = value;
  let expectedKeys = 6;
  if (compilerRequest !== undefined) {
    expectedKeys += 1;
    if (!isPlainRecord(compilerRequest)) return false;
    const requestKeys = compilerRequest.mode === undefined ? 6 : 7;
    if (
      countOwnKeys(compilerRequest) !== requestKeys ||
      typeof compilerRequest.contextConfig !== 'string' ||
      typeof compilerRequest.fileName !== 'string' ||
      (compilerRequest.role !== 'import' &&
        compilerRequest.role !== 'augmentation') ||
      (compilerRequest.mode !== undefined &&
        !isFiniteNumber(compilerRequest.mode)) ||
      !isFiniteNumber(compilerRequest.occurrence) ||
      !isFiniteNumber(compilerRequest.start) ||
      !isFiniteNumber(compilerRequest.end)
    )
      return false;
  }
  if (configurationSource !== undefined) {
    expectedKeys += 1;
    if (!isPlainRecord(configurationSource)) return false;
    const sourceKeys = configurationSource.resolutionMode === undefined ? 2 : 3;
    if (
      countOwnKeys(configurationSource) !== sourceKeys ||
      typeof configurationSource.configPath !== 'string' ||
      (configurationSource.option !== 'jsxImportSource' &&
        configurationSource.option !== 'importHelpers') ||
      (configurationSource.resolutionMode !== undefined &&
        !isFiniteNumber(configurationSource.resolutionMode))
    )
      return false;
  }
  return (
    isPlainRecord(locator) &&
    countOwnKeys(value) === expectedKeys &&
    typeof value.filePath === 'string' &&
    typeof value.domain === 'string' &&
    typeof value.kind === 'string' &&
    isFiniteNumber(value.line) &&
    typeof value.specifier === 'string' &&
    countOwnKeys(locator) === 3 &&
    isFiniteNumber(locator.occurrence) &&
    isFiniteNumber(locator.sourceStart) &&
    isFiniteNumber(locator.sourceEnd)
  );
}

function isValidRawTarget(value: unknown): boolean {
  if (!isPlainRecord(value) || typeof value.resolvedFileName !== 'string')
    return false;
  if (value.extension !== undefined && typeof value.extension !== 'string')
    return false;
  if (
    value.isExternalLibraryImport !== undefined &&
    typeof value.isExternalLibraryImport !== 'boolean'
  )
    return false;
  if (
    value.originalPath !== undefined &&
    typeof value.originalPath !== 'string'
  )
    return false;
  if (value.primary !== undefined && typeof value.primary !== 'boolean')
    return false;
  if (
    value.resolutionOrigin !== undefined &&
    !isValidResolutionOrigin(value.resolutionOrigin)
  )
    return false;
  if (value.packageId !== undefined) {
    const packageId = value.packageId;
    if (!isPlainRecord(packageId)) return false;
    const packageKeys = packageId.peerDependencies === undefined ? 3 : 4;
    if (
      Object.keys(packageId).length !== packageKeys ||
      typeof packageId.name !== 'string' ||
      typeof packageId.subModuleName !== 'string' ||
      typeof packageId.version !== 'string' ||
      (packageId.peerDependencies !== undefined &&
        typeof packageId.peerDependencies !== 'string')
    )
      return false;
  }
  for (const [key, item] of Object.entries(value)) {
    if (RAW_TARGET_KNOWN_KEYS.has(key)) continue;
    if (!isJsonValue(item)) return false;
  }
  return true;
}

function isValidRawResult(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  if (
    value.resolvedModule !== undefined &&
    !isValidRawTarget(value.resolvedModule)
  )
    return false;
  if (
    value.resolvedTypeReferenceDirective !== undefined &&
    !isValidRawTarget(value.resolvedTypeReferenceDirective)
  )
    return false;
  if (
    value.failedLookupLocations !== undefined &&
    !isStringArray(value.failedLookupLocations)
  )
    return false;
  if (
    value.affectingLocations !== undefined &&
    !isStringArray(value.affectingLocations)
  )
    return false;
  for (const [key, item] of Object.entries(value)) {
    if (RAW_RESULT_KNOWN_KEYS.has(key)) continue;
    if (!isJsonValue(item)) return false;
  }
  return true;
}

function isValidQueryRecord(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const expectedKeys = value.targetOwners === undefined ? 6 : 7;
  return (
    countOwnKeys(value) === expectedKeys &&
    typeof value.contextId === 'string' &&
    typeof value.file === 'string' &&
    (value.coverage === 'complete' || value.coverage === 'unknown') &&
    isDependencyArray(value.dependencies) &&
    isValidRawResult(value.result) &&
    isJsonValue(value.request) &&
    (value.targetOwners === undefined ||
      value.targetOwners === null ||
      isStringArray(value.targetOwners))
  );
}

function isValidTypeEvidence(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  switch (value.kind) {
    case 'missing': {
      return Object.keys(value).length === 1;
    }
    case 'ambient': {
      return (
        Object.keys(value).length === 3 &&
        isStringArray(value.declarationFilePaths) &&
        typeof value.modulePattern === 'string'
      );
    }
    case 'concrete-declaration':
    case 'checker-source': {
      return (
        Object.keys(value).length === 2 && typeof value.filePath === 'string'
      );
    }
    default: {
      return false;
    }
  }
}

function isValidFactRecord(value: Record<string, unknown>): boolean {
  let expectedKeys = 3;
  if (value.nativeEvidence !== undefined) {
    expectedKeys += 1;
    const fast = parseImmutableFast(
      nativeFactEvidenceSchema,
      value.nativeEvidence,
    );
    if (fast === undefined) {
      const parsed = nativeFactEvidenceSchema.safeParse(value.nativeEvidence);
      if (!parsed.success) return false;
      if (value.nativeEvidence !== parsed.data)
        value.nativeEvidence = parsed.data;
    } else if (value.nativeEvidence !== fast) {
      value.nativeEvidence = fast;
    }
  }
  if (value.eligibility !== undefined) {
    expectedKeys += 1;
    const elig = value.eligibility;
    if (
      !isPlainRecord(elig) ||
      Object.keys(elig).length !== 2 ||
      typeof elig.governance !== 'boolean' ||
      typeof elig.expansion !== 'boolean'
    )
      return false;
  }
  if (value.typeEvidence !== undefined) {
    expectedKeys += 1;
    if (!isValidTypeEvidence(value.typeEvidence)) return false;
  }
  if (value.redirect !== undefined) {
    expectedKeys += 1;
    const redirect = value.redirect;
    if (
      !isPlainRecord(redirect) ||
      Object.keys(redirect).length !== 4 ||
      typeof redirect.originalTarget !== 'string' ||
      typeof redirect.declarationTarget !== 'string' ||
      typeof redirect.referenceConfig !== 'string' ||
      (redirect.availability !== 'present' &&
        redirect.availability !== 'missing')
    )
      return false;
  }
  if (
    countOwnKeys(value) !== expectedKeys ||
    typeof value.admission !== 'string' ||
    !ADMISSIONS.has(value.admission)
  )
    return false;
  const requirement = value.referenceRequirement;
  if (
    requirement !== null &&
    (!isPlainRecord(requirement) ||
      countOwnKeys(requirement) !== 2 ||
      (requirement.kind !== 'compiler-membership' &&
        requirement.kind !== 'source-semantic') ||
      typeof requirement.targetFileName !== 'string')
  )
    return false;
  const resolution = value.resolution;
  if (!isPlainRecord(resolution)) return false;
  const resolutionKeys = resolution.resolutionMode === undefined ? 4 : 5;
  if (
    countOwnKeys(resolution) !== resolutionKeys ||
    typeof resolution.channel !== 'string' ||
    !RESOLUTION_CHANNELS.has(resolution.channel) ||
    typeof resolution.identity !== 'string' ||
    (resolution.redirectedReferenceIdentity !== null &&
      typeof resolution.redirectedReferenceIdentity !== 'string') ||
    (resolution.resolutionMode !== undefined &&
      !isFiniteNumber(resolution.resolutionMode))
  )
    return false;
  const target = resolution.target;
  if (target !== null) {
    if (!isPlainRecord(target)) return false;
    const targetKeys = target.resolutionOrigin === undefined ? 3 : 4;
    if (
      countOwnKeys(target) !== targetKeys ||
      typeof target.resolvedFileName !== 'string' ||
      target.resolvedBy !== 'typescript' ||
      typeof target.isExternalLibraryImport !== 'boolean' ||
      (target.resolutionOrigin !== undefined &&
        !isValidResolutionOrigin(target.resolutionOrigin))
    )
      return false;
    if (
      value.nativeEvidence === undefined &&
      !hasDeclarationReceipt(
        target as Parameters<typeof hasDeclarationReceipt>[0],
      )
    )
      return false;
  }
  return true;
}

function isValidImporterRecord(value: unknown): boolean {
  if (
    !isPlainRecord(value) ||
    countOwnKeys(value) !== 10 ||
    typeof value.contextId !== 'string' ||
    typeof value.filePath !== 'string' ||
    typeof value.sourceVersion !== 'string' ||
    typeof value.environmentVersion !== 'string' ||
    typeof value.membershipVersion !== 'string' ||
    (value.coverage !== 'complete' && value.coverage !== 'unknown') ||
    !isDependencyArray(value.dependencies) ||
    !isStringArray(value.queryIds) ||
    !Array.isArray(value.occurrences) ||
    !isPlainRecord(value.facts)
  )
    return false;
  for (const occurrence of value.occurrences) {
    if (!isValidOccurrence(occurrence)) return false;
  }
  for (const fact of Object.values(value.facts)) {
    if (!isPlainRecord(fact) || !isValidFactRecord(fact)) return false;
  }
  return true;
}

function isValidFileFactsRecord(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const expectedKeys = value.jsxRuntime === undefined ? 11 : 12;
  if (
    Object.keys(value).length !== expectedKeys ||
    value.version !== 1 ||
    typeof value.compilerVersion !== 'string' ||
    typeof value.filePath !== 'string' ||
    typeof value.sourceVersion !== 'string' ||
    typeof value.physicalVersion !== 'string' ||
    typeof value.externalModule !== 'boolean' ||
    typeof value.declaration !== 'boolean' ||
    typeof value.containsJsx !== 'boolean' ||
    typeof value.noDefaultLib !== 'boolean' ||
    (value.jsxRuntime !== undefined && typeof value.jsxRuntime !== 'string') ||
    !Array.isArray(value.requests) ||
    !isStringArray(value.libraries)
  )
    return false;
  for (const request of value.requests) {
    if (!isPlainRecord(request)) return false;
    let requestKeys = 3;
    if (request.explicitMode !== undefined) {
      if (!isFiniteNumber(request.explicitMode)) return false;
      requestKeys += 1;
    }
    if (request.externalModuleOnly !== undefined) {
      if (typeof request.externalModuleOnly !== 'boolean') return false;
      requestKeys += 1;
    }
    if (
      countOwnKeys(request) !== requestKeys ||
      typeof request.governance !== 'boolean' ||
      typeof request.expansion !== 'boolean' ||
      !isValidOccurrence(request.occurrence)
    )
      return false;
  }
  return true;
}

function isValidProjectRecord(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    Object.keys(value).length === 4 &&
    isStringArray(value.roots) &&
    isStringArray(value.members) &&
    isStringArray(value.environment) &&
    isJsonValue(value.references)
  );
}

function isValidTypeEnvironment(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const expectedKeys = value.reason === undefined ? 5 : 6;
  return (
    Object.keys(value).length === expectedKeys &&
    value.policy === 'physical-type-roots-v1' &&
    isStringArray(value.effectiveTypeRoots) &&
    typeof value.typeRootsHash === 'string' &&
    isDependencyArray(value.dependencies) &&
    (value.evidence === 'observed' || value.evidence === 'unknown') &&
    (value.reason === undefined || typeof value.reason === 'string')
  );
}

function isValidVueContextRecord(
  value: unknown,
  decodeValues: WeakMap<object, unknown>,
): boolean {
  if (
    !isPlainRecord(value) ||
    Object.keys(value).length !== 13 ||
    value.adapter !== VUE_ANALYSIS_ADAPTER ||
    typeof value.moduleContextId !== 'string' ||
    typeof value.complete !== 'boolean' ||
    !isJsonValue(value.identity) ||
    !isDependencyArray(value.dependencies) ||
    !isValidTypeEnvironment(value.environment) ||
    !isStringArray(value.members) ||
    !isStringArray(value.queryIds) ||
    !isPlainRecord(value.project) ||
    !isPlainRecord(value.generated) ||
    !isPlainRecord(value.declarationCoverage) ||
    !isPlainRecord(value.queries) ||
    !isPlainRecord(value.moduleResolutions)
  )
    return false;
  const project = value.project;
  const projectKeys = project.sourceConfigPath === undefined ? 1 : 2;
  if (
    Object.keys(project).length !== projectKeys ||
    typeof project.configPath !== 'string' ||
    (project.sourceConfigPath !== undefined &&
      typeof project.sourceConfigPath !== 'string')
  )
    return false;
  for (const digest of Object.values(value.generated)) {
    if (typeof digest !== 'string') return false;
  }
  for (const decision of Object.values(value.declarationCoverage)) {
    if (
      !isPlainRecord(decision) ||
      Object.keys(decision).length !== 4 ||
      typeof decision.allowed !== 'boolean' ||
      typeof decision.state !== 'string' ||
      !COVERAGE_STATES.has(decision.state) ||
      (decision.completeness !== 'complete' &&
        decision.completeness !== 'incomplete') ||
      !isStringArray(decision.members)
    )
      return false;
  }
  for (const query of Object.values(value.queries)) {
    if (
      !isPlainRecord(query) ||
      Object.keys(query).length !== 2 ||
      typeof query.kind !== 'string' ||
      !VUE_QUERY_KINDS.has(query.kind)
    )
      return false;
  }
  for (const resolution of Object.values(value.moduleResolutions)) {
    if (
      !isPlainRecord(resolution) ||
      Object.keys(resolution).length !== 4 ||
      !isStringArray(resolution.members) ||
      !isDependencyArray(resolution.dependencies) ||
      (resolution.targetOwners !== null &&
        !isStringArray(resolution.targetOwners)) ||
      (!isRecordTableData(resolution.result) &&
        !isJsonValue(resolution.result)) ||
      !isQualifiedVueModuleResult(resolution.result, decodeValues)
    )
      return false;
  }
  return true;
}

function isValidRecordMap(
  group: unknown,
  isValid: (entry: unknown) => boolean,
): boolean {
  if (!isPlainRecord(group)) return false;
  for (const entry of Object.values(group)) {
    if (!isValid(entry)) return false;
  }
  return true;
}

function parseZodGroup(
  group: unknown,
  schema: z.ZodType<unknown>,
): Record<string, unknown> | undefined {
  if (!isPlainRecord(group)) return undefined;
  const entries = Object.entries(group);
  if (entries.length === 0) return {};
  const parsed: Record<string, unknown> = {};
  for (const [key, item] of entries) {
    const result = schema.safeParse(item);
    if (!result.success) return undefined;
    if (Object.hasOwn(Object.prototype, key)) {
      Object.defineProperty(parsed, key, {
        value: result.data,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      parsed[key] = result.data;
    }
  }
  return parsed;
}

export function tryFastParseStoredSnapshotRecords(
  value: unknown,
  schemas: {
    readonly context: z.ZodType<unknown>;
    readonly sourceConfig: z.ZodType<unknown>;
    readonly moduleProjection: z.ZodType<unknown>;
  },
): SnapshotRecordGroups | undefined {
  if (!isPlainRecord(value) || countOwnKeys(value) !== 10) return undefined;
  const contexts = parseZodGroup(value.contexts, schemas.context);
  if (contexts === undefined) return undefined;
  if (
    !isValidRecordMap(value.inputs, isValidInputRecord) ||
    !isValidRecordMap(value.files, isValidFileFactsRecord) ||
    !isValidRecordMap(value.projects, isValidProjectRecord) ||
    !isValidRecordMap(value.queries, isValidQueryRecord) ||
    !isValidRecordMap(value.runtimeQueries, isValidQueryRecord) ||
    !isValidRecordMap(value.importers, isValidImporterRecord)
  )
    return undefined;
  const decodeValues = new WeakMap<object, unknown>();
  if (
    !isValidRecordMap(value.vueContexts, (entry) =>
      isValidVueContextRecord(entry, decodeValues),
    )
  )
    return undefined;
  const sourceConfigs = parseZodGroup(
    value.sourceConfigs,
    schemas.sourceConfig,
  );
  if (sourceConfigs === undefined) return undefined;
  const moduleProjections = parseZodGroup(
    value.moduleProjections,
    schemas.moduleProjection,
  );
  if (moduleProjections === undefined) return undefined;
  return {
    inputs: value.inputs,
    files: value.files,
    queries: value.queries,
    runtimeQueries: value.runtimeQueries,
    importers: value.importers,
    projects: value.projects,
    contexts,
    vueContexts: value.vueContexts,
    sourceConfigs,
    moduleProjections,
  } as unknown as SnapshotRecordGroups;
}
