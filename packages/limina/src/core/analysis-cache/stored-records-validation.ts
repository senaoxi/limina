import { isPlainRecord } from '#utils/values';
import type { z } from 'zod';
import {
  freezeOwnedNativeData,
  isPublishedNativeData,
} from '../../domain/analysis/native-evidence-freeze';
import { hasDeclarationReceipt } from './declaration-schema';
import { isSharedValidatedDependency } from './dependency-schema';
import { parseImmutableFast } from './immutable-schema';
import { nativeEvidenceSchema } from './native-evidence-schema';
import { nativeFactEvidenceSchema } from './native-obligation-schema';
import { isRecordTableData } from './record-table';
import type { SnapshotRecordGroups } from './snapshot-shards';
import { VUE_ANALYSIS_ADAPTER } from './vue-identity';
import { isQualifiedVueModuleResult } from './vue-module-result';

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
  if (isRecordTableData(value)) return true;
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
    Object.keys(value).length === expectedKeys &&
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
      Object.keys(text).length !== textKeys ||
      (text.typescript !== undefined && typeof text.typescript !== 'string')
    )
      return false;
    expectedKeys += 1;
  }
  return (
    Object.keys(value).length === expectedKeys &&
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
      Object.keys(compilerRequest).length !== requestKeys ||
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
      Object.keys(configurationSource).length !== sourceKeys ||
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
    Object.keys(value).length === expectedKeys &&
    typeof value.filePath === 'string' &&
    typeof value.domain === 'string' &&
    typeof value.kind === 'string' &&
    isFiniteNumber(value.line) &&
    typeof value.specifier === 'string' &&
    Object.keys(locator).length === 3 &&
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
    Object.keys(value).length === expectedKeys &&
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
    Object.keys(value).length !== expectedKeys ||
    typeof value.admission !== 'string' ||
    !ADMISSIONS.has(value.admission)
  )
    return false;
  const requirement = value.referenceRequirement;
  if (
    requirement !== null &&
    (!isPlainRecord(requirement) ||
      Object.keys(requirement).length !== 2 ||
      (requirement.kind !== 'compiler-membership' &&
        requirement.kind !== 'source-semantic') ||
      typeof requirement.targetFileName !== 'string')
  )
    return false;
  const resolution = value.resolution;
  if (!isPlainRecord(resolution)) return false;
  const resolutionKeys = resolution.resolutionMode === undefined ? 4 : 5;
  if (
    Object.keys(resolution).length !== resolutionKeys ||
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
      Object.keys(target).length !== targetKeys ||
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
    Object.keys(value).length !== 10 ||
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
      Object.keys(request).length !== requestKeys ||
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

const SIMPLE_PATH_DISCOVERY_KINDS = new Set([
  'file-identity',
  'file-binding',
  'missing-child',
  'directory',
  'directories',
  'realpath',
  'staged-realpath',
  'file',
  'content',
  'file-digest',
  'source-digest',
  'file-size',
  'config-text',
]);
const ADMISSION_MODES = new Set([
  'full-program',
  'root-facts',
  'coverage-bounded',
]);
const DECLARATION_ENTRY_KINDS = new Set([
  'root',
  'type-environment',
  'framework-environment',
]);
const SOURCE_AUTHORITY_FAMILIES = new Set([
  'astro',
  'svelte',
  'typescript',
  'vue',
]);
const SOURCE_AUTHORITY_SOURCES = new Set(['explicit', 'config', 'baseline']);

function isValidStringRecord(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  for (const item of Object.values(value)) {
    if (typeof item !== 'string') return false;
  }
  return true;
}

function isValidJsonRecord(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  if (isRecordTableData(value)) return true;
  for (const item of Object.values(value)) {
    if (!isJsonValue(item)) return false;
  }
  return true;
}

function isValidDiscoveryDescriptor(value: unknown): boolean {
  if (!isPlainRecord(value) || typeof value.kind !== 'string') return false;
  if (SIMPLE_PATH_DISCOVERY_KINDS.has(value.kind)) {
    return Object.keys(value).length === 2 && typeof value.path === 'string';
  }
  if (value.kind === 'typescript-content') {
    const expectedKeys = value.reader === undefined ? 2 : 3;
    return (
      Object.keys(value).length === expectedKeys &&
      typeof value.path === 'string' &&
      (value.reader === undefined || value.reader === 'physical')
    );
  }
  if (value.kind === 'ts-directory') {
    const argumentList = value.arguments;
    return (
      Object.keys(value).length === 2 &&
      Array.isArray(argumentList) &&
      argumentList.length === 5 &&
      typeof argumentList[0] === 'string' &&
      (argumentList[1] === null || isStringArray(argumentList[1])) &&
      (argumentList[2] === null || isStringArray(argumentList[2])) &&
      (argumentList[3] === null || isStringArray(argumentList[3])) &&
      (argumentList[4] === null || isFiniteNumber(argumentList[4]))
    );
  }
  if (value.kind === 'glob') {
    const expectedKeys = value.lexicalDirectories === undefined ? 3 : 4;
    if (
      Object.keys(value).length !== expectedKeys ||
      !isStringArray(value.patterns) ||
      (value.lexicalDirectories !== undefined &&
        typeof value.lexicalDirectories !== 'boolean') ||
      !isPlainRecord(value.options)
    )
      return false;
    const options = value.options;
    let optionKeys = 3;
    if (options.onlyDirectories !== undefined) {
      if (typeof options.onlyDirectories !== 'boolean') return false;
      optionKeys += 1;
    }
    if (options.onlyFiles !== undefined) {
      if (typeof options.onlyFiles !== 'boolean') return false;
      optionKeys += 1;
    }
    if (options.expandDirectories !== undefined) {
      if (typeof options.expandDirectories !== 'boolean') return false;
      optionKeys += 1;
    }
    if (options.dot !== undefined) {
      if (typeof options.dot !== 'boolean') return false;
      optionKeys += 1;
    }
    if (options.followSymbolicLinks !== undefined) {
      if (typeof options.followSymbolicLinks !== 'boolean') return false;
      optionKeys += 1;
    }
    return (
      Object.keys(options).length === optionKeys &&
      options.absolute === true &&
      typeof options.cwd === 'string' &&
      isStringArray(options.ignore)
    );
  }
  return false;
}

function isValidDiscoveryRecord(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const expectedKeys = value.configStamp === undefined ? 5 : 6;
  return (
    Object.keys(value).length === expectedKeys &&
    typeof value.key === 'string' &&
    typeof value.path === 'string' &&
    typeof value.version === 'string' &&
    typeof value.binding === 'string' &&
    (value.configStamp === undefined ||
      typeof value.configStamp === 'string') &&
    isValidDiscoveryDescriptor(value.descriptor)
  );
}

function isValidDiscoveryArray(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  for (const item of value) {
    if (!isValidDiscoveryRecord(item)) return false;
  }
  return true;
}

function isValidCompilerInventory(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  let expectedKeys = 7;
  if (value.inclusions !== undefined) {
    expectedKeys += 1;
    const inc = value.inclusions;
    if (
      !isPlainRecord(inc) ||
      Object.keys(inc).length !== 2 ||
      !Array.isArray(inc.requests) ||
      !isStringArray(inc.projectReferences)
    )
      return false;
    for (const item of inc.requests) {
      if (
        !isPlainRecord(item) ||
        Object.keys(item).length !== 2 ||
        typeof item.requestId !== 'string' ||
        typeof item.source !== 'string'
      )
        return false;
    }
  }
  if (
    Object.keys(value).length !== expectedKeys ||
    !Array.isArray(value.modules) ||
    !Array.isArray(value.paths) ||
    !isStringArray(value.members) ||
    !Array.isArray(value.syntax) ||
    !Array.isArray(value.occurrences) ||
    !Array.isArray(value.loads) ||
    !Array.isArray(value.roots)
  )
    return false;
  for (const moduleEntry of value.modules) {
    if (!isPlainRecord(moduleEntry)) return false;
    let moduleKeys = 7;
    if (moduleEntry.sourceLoadGap !== undefined) {
      if (typeof moduleEntry.sourceLoadGap !== 'string') return false;
      moduleKeys += 1;
    }
    if (moduleEntry.mode !== undefined) {
      if (!isFiniteNumber(moduleEntry.mode)) return false;
      moduleKeys += 1;
    }
    if (moduleEntry.options !== undefined) {
      if (!isValidJsonRecord(moduleEntry.options)) return false;
      moduleKeys += 1;
    }
    if (moduleEntry.targetExtension !== undefined) {
      if (typeof moduleEntry.targetExtension !== 'string') return false;
      moduleKeys += 1;
    }
    if (
      Object.keys(moduleEntry).length !== moduleKeys ||
      typeof moduleEntry.requestId !== 'string' ||
      (moduleEntry.role !== 'import' && moduleEntry.role !== 'augmentation') ||
      typeof moduleEntry.sourceFingerprint !== 'string' ||
      typeof moduleEntry.sourceIsDeclaration !== 'boolean' ||
      typeof moduleEntry.sourceIsExternal !== 'boolean' ||
      typeof moduleEntry.excludedDocumentation !== 'boolean' ||
      typeof moduleEntry.ownAmbient !== 'boolean'
    )
      return false;
  }
  for (const entry of value.paths) {
    if (!isPlainRecord(entry)) return false;
    const pathKeys = entry.sourceLoadGap === undefined ? 2 : 3;
    if (
      Object.keys(entry).length !== pathKeys ||
      typeof entry.requestId !== 'string' ||
      typeof entry.sourceIsExternal !== 'boolean' ||
      (entry.sourceLoadGap !== undefined &&
        typeof entry.sourceLoadGap !== 'string')
    )
      return false;
  }
  for (const entry of value.syntax) {
    if (
      !isPlainRecord(entry) ||
      Object.keys(entry).length !== 2 ||
      typeof entry.file !== 'string' ||
      typeof entry.fingerprint !== 'string'
    )
      return false;
  }
  for (const entry of value.occurrences) {
    if (
      !isPlainRecord(entry) ||
      Object.keys(entry).length !== 2 ||
      typeof entry.requestId !== 'string' ||
      typeof entry.fingerprint !== 'string'
    )
      return false;
  }
  for (const entry of value.loads) {
    if (
      !isPlainRecord(entry) ||
      Object.keys(entry).length !== 3 ||
      typeof entry.requestId !== 'string' ||
      typeof entry.target !== 'string' ||
      typeof entry.source !== 'string'
    )
      return false;
  }
  for (const entry of value.roots) {
    if (
      !isPlainRecord(entry) ||
      Object.keys(entry).length !== 2 ||
      typeof entry.root !== 'string' ||
      typeof entry.source !== 'string'
    )
      return false;
  }
  return true;
}

function isValidContextProject(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  let expectedKeys = 3;
  if (value.sourceConfigPath !== undefined) {
    if (typeof value.sourceConfigPath !== 'string') return false;
    expectedKeys += 1;
  }
  if (value.projectReferences !== undefined) {
    if (!Array.isArray(value.projectReferences)) return false;
    expectedKeys += 1;
    for (const reference of value.projectReferences) {
      if (!isPlainRecord(reference)) return false;
      let referenceKeys = 1;
      if (reference.originalPath !== undefined) {
        if (typeof reference.originalPath !== 'string') return false;
        referenceKeys += 1;
      }
      if (reference.prepend !== undefined) {
        if (typeof reference.prepend !== 'boolean') return false;
        referenceKeys += 1;
      }
      if (reference.circular !== undefined) {
        if (typeof reference.circular !== 'boolean') return false;
        referenceKeys += 1;
      }
      if (
        Object.keys(reference).length !== referenceKeys ||
        typeof reference.path !== 'string'
      )
        return false;
    }
  }
  if (value.admissionMode !== undefined) {
    if (
      typeof value.admissionMode !== 'string' ||
      !ADMISSION_MODES.has(value.admissionMode)
    )
      return false;
    expectedKeys += 1;
  }
  if (value.analysisBinding !== undefined) {
    const binding = value.analysisBinding;
    if (!isPlainRecord(binding)) return false;
    const bindingKeys =
      binding.workspaceSourceBoundaryIdentity === undefined ? 2 : 3;
    if (
      Object.keys(binding).length !== bindingKeys ||
      (binding.phase !== 'pending' && binding.phase !== 'locked') ||
      typeof binding.checker !== 'string' ||
      (binding.workspaceSourceBoundaryIdentity !== undefined &&
        typeof binding.workspaceSourceBoundaryIdentity !== 'string')
    )
      return false;
    expectedKeys += 1;
  }
  if (value.compilationObligationScope !== undefined) {
    if (value.compilationObligationScope !== 'generated-declaration-project-v1')
      return false;
    expectedKeys += 1;
  }
  return (
    Object.keys(value).length === expectedKeys &&
    typeof value.configPath === 'string' &&
    isStringArray(value.fileNames) &&
    isValidJsonRecord(value.options)
  );
}

function isValidContextRecord(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  let expectedKeys = 9;
  if (value.native !== undefined) {
    expectedKeys += 1;
    const native = value.native;
    if (!isPlainRecord(native)) return false;
    let nativeKeys = 5;
    if (native.stagedOutput !== undefined) {
      const staged = native.stagedOutput;
      if (
        !isPlainRecord(staged) ||
        Object.keys(staged).length !== 2 ||
        typeof staged.identity !== 'string' ||
        !isStringArray(staged.files)
      )
        return false;
      nativeKeys += 1;
    }
    if (
      Object.keys(native).length !== nativeKeys ||
      typeof native.boundaryIdentity !== 'string' ||
      !isValidStringRecord(native.queryReceipts) ||
      !isValidDiscoveryArray(native.discovery) ||
      !isValidCompilerInventory(native.inventory)
    )
      return false;
    const parsedSnapshot = parseImmutableFast(
      nativeEvidenceSchema,
      native.snapshot,
    );
    if (parsedSnapshot === undefined) return false;
    if (native.snapshot !== parsedSnapshot) {
      if (Object.isFrozen(native)) return false;
      native.snapshot = parsedSnapshot;
    }
  }
  if (value.collection !== undefined) {
    expectedKeys += 1;
    const collection = value.collection;
    if (!isPlainRecord(collection)) return false;
    const collectionKeys = collection.reason === undefined ? 2 : 3;
    if (
      Object.keys(collection).length !== collectionKeys ||
      collection.adapter !== 'native-requests-v1' ||
      (collection.mode !== 'programless' &&
        collection.mode !== 'compatibility') ||
      (collection.reason !== undefined && typeof collection.reason !== 'string')
    )
      return false;
  }
  if (
    Object.keys(value).length !== expectedKeys ||
    !Array.isArray(value.typeEntries) ||
    !isValidContextProject(value.project) ||
    !isPlainRecord(value.sharedEnvironment) ||
    !isValidTypeEnvironment(value.environment) ||
    !isDependencyArray(value.dependencies) ||
    !isStringArray(value.queryIds) ||
    !Array.isArray(value.boundary) ||
    !isPlainRecord(value.sources) ||
    typeof value.complete !== 'boolean'
  )
    return false;
  const shared = value.sharedEnvironment;
  if (
    Object.keys(shared).length !== 3 ||
    !isDependencyArray(shared.dependencies) ||
    !isStringArray(shared.queryIds) ||
    typeof shared.version !== 'string'
  )
    return false;
  const shouldRequireReceipt = value.native === undefined;
  for (const entry of value.typeEntries) {
    if (!isPlainRecord(entry)) return false;
    let entryKeys = 2;
    if (entry.name !== undefined) {
      if (typeof entry.name !== 'string') return false;
      entryKeys += 1;
    }
    if (entry.origin !== undefined) {
      if (!isValidResolutionOrigin(entry.origin)) return false;
      entryKeys += 1;
    }
    if (
      Object.keys(entry).length !== entryKeys ||
      typeof entry.kind !== 'string' ||
      !DECLARATION_ENTRY_KINDS.has(entry.kind) ||
      typeof entry.fileName !== 'string'
    )
      return false;
    if (
      shouldRequireReceipt &&
      entry.kind !== 'root' &&
      !hasDeclarationReceipt({
        resolvedFileName: entry.fileName,
        resolutionOrigin: entry.origin as Parameters<
          typeof hasDeclarationReceipt
        >[0]['resolutionOrigin'],
      })
    )
      return false;
  }
  for (const item of value.boundary) {
    if (
      !Array.isArray(item) ||
      item.length !== 2 ||
      typeof item[0] !== 'string' ||
      typeof item[1] !== 'boolean'
    )
      return false;
  }
  for (const source of Object.values(value.sources)) {
    if (source !== null && typeof source !== 'string') return false;
  }
  if (
    isPlainRecord(value.native) &&
    !Object.isFrozen(value.native) &&
    value.native.inventory !== undefined &&
    !isPublishedNativeData(value.native.inventory) &&
    !Object.isFrozen(value.native.inventory)
  ) {
    value.native.inventory = freezeOwnedNativeData(value.native.inventory);
  }
  return true;
}

function isValidSourceConfigRecord(value: unknown): boolean {
  if (
    !isPlainRecord(value) ||
    Object.keys(value).length !== 2 ||
    !isPlainRecord(value.authority) ||
    !isPlainRecord(value.projections)
  )
    return false;
  const auth = value.authority;
  if (
    Object.keys(auth).length !== 4 ||
    typeof auth.family !== 'string' ||
    !SOURCE_AUTHORITY_FAMILIES.has(auth.family) ||
    typeof auth.source !== 'string' ||
    !SOURCE_AUTHORITY_SOURCES.has(auth.source) ||
    typeof auth.provider !== 'string' ||
    typeof auth.toolchain !== 'string'
  )
    return false;
  for (const projection of Object.values(value.projections)) {
    if (
      !isPlainRecord(projection) ||
      Object.keys(projection).length !== 3 ||
      typeof projection.data !== 'string' ||
      typeof projection.integrity !== 'string' ||
      !isValidDiscoveryArray(projection.reads) ||
      (projection.reads as unknown[]).length === 0
    )
      return false;
  }
  return true;
}

function isValidModuleProjectionRecord(value: unknown): boolean {
  if (
    !isPlainRecord(value) ||
    Object.keys(value).length !== 5 ||
    typeof value.sourceConfig !== 'string' ||
    typeof value.identity !== 'string' ||
    !Array.isArray(value.resolutions) ||
    !isValidDiscoveryArray(value.reads) ||
    !isStringArray(value.stagedFiles)
  )
    return false;
  for (const resolution of value.resolutions) {
    if (resolution === null) continue;
    if (
      !isPlainRecord(resolution) ||
      Object.keys(resolution).length !== 2 ||
      typeof resolution.target !== 'string' ||
      typeof resolution.external !== 'boolean'
    )
      return false;
  }
  return true;
}

function isValidAstroContextRecord(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    Object.keys(value).length === 5 &&
    typeof value.configPath === 'string' &&
    typeof value.identity === 'string' &&
    typeof value.data === 'string' &&
    typeof value.integrity === 'string' &&
    Array.isArray(value.reads) &&
    value.reads.length > 0 &&
    value.reads.every((entry) => isValidDiscoveryRecord(entry))
  );
}

function isValidDeclarationCandidateRecord(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    Object.keys(value).length === 6 &&
    typeof value.sourceConfig === 'string' &&
    typeof value.generatedConfig === 'string' &&
    typeof value.identity === 'string' &&
    typeof value.data === 'string' &&
    typeof value.integrity === 'string' &&
    Array.isArray(value.reads) &&
    value.reads.length > 0 &&
    value.reads.every((entry) => isValidDiscoveryRecord(entry))
  );
}

function parseGroupWithFastPath(
  group: unknown,
  isValid: (entry: unknown) => boolean,
  schema: z.ZodType<unknown>,
): Record<string, unknown> | undefined {
  if (!isPlainRecord(group)) return undefined;
  const entries = Object.entries(group);
  if (entries.length === 0) return {};
  let parsed: Record<string, unknown> | undefined;
  for (let index = 0; index < entries.length; index += 1) {
    const [key, item] = entries[index]!;
    if (isValid(item)) {
      if (parsed !== undefined) {
        if (Object.hasOwn(Object.prototype, key)) {
          Object.defineProperty(parsed, key, {
            value: item,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        } else {
          parsed[key] = item;
        }
      }
      continue;
    }
    const result = schema.safeParse(item);
    if (!result.success) return undefined;
    if (parsed === undefined) {
      parsed = {};
      for (let prior = 0; prior < index; prior += 1) {
        const [priorKey, priorItem] = entries[prior]!;
        if (Object.hasOwn(Object.prototype, priorKey)) {
          Object.defineProperty(parsed, priorKey, {
            value: priorItem,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        } else {
          parsed[priorKey] = priorItem;
        }
      }
    }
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
  return parsed ?? group;
}

export function tryFastParseStoredSnapshotRecords(
  value: unknown,
  schemas: {
    readonly astroContext: z.ZodType<unknown>;
    readonly context: z.ZodType<unknown>;
    readonly declarationCandidate: z.ZodType<unknown>;
    readonly sourceConfig: z.ZodType<unknown>;
    readonly moduleProjection: z.ZodType<unknown>;
  },
): SnapshotRecordGroups | undefined {
  if (!isPlainRecord(value)) return undefined;
  const keyCount = Object.keys(value).length;
  const hasAstroContexts = Object.hasOwn(value, 'astroContexts');
  const hasDeclarationCandidates = Object.hasOwn(
    value,
    'declarationCandidates',
  );
  const expectedKeyCount =
    10 + (hasAstroContexts ? 1 : 0) + (hasDeclarationCandidates ? 1 : 0);
  if (keyCount !== expectedKeyCount) return undefined;
  const contexts = parseGroupWithFastPath(
    value.contexts,
    isValidContextRecord,
    schemas.context,
  );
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
  const astroContexts = hasAstroContexts
    ? parseGroupWithFastPath(
        value.astroContexts,
        isValidAstroContextRecord,
        schemas.astroContext,
      )
    : {};
  if (astroContexts === undefined) return undefined;
  const sourceConfigs = parseGroupWithFastPath(
    value.sourceConfigs,
    isValidSourceConfigRecord,
    schemas.sourceConfig,
  );
  if (sourceConfigs === undefined) return undefined;
  const moduleProjections = parseGroupWithFastPath(
    value.moduleProjections,
    isValidModuleProjectionRecord,
    schemas.moduleProjection,
  );
  if (moduleProjections === undefined) return undefined;
  const declarationCandidates = hasDeclarationCandidates
    ? parseGroupWithFastPath(
        value.declarationCandidates,
        isValidDeclarationCandidateRecord,
        schemas.declarationCandidate,
      )
    : {};
  if (declarationCandidates === undefined) return undefined;
  return {
    inputs: value.inputs,
    files: value.files,
    queries: value.queries,
    runtimeQueries: value.runtimeQueries,
    importers: value.importers,
    projects: value.projects,
    contexts,
    vueContexts: value.vueContexts,
    astroContexts,
    sourceConfigs,
    moduleProjections,
    declarationCandidates,
  } as unknown as SnapshotRecordGroups;
}
