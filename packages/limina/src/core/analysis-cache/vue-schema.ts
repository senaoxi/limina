import { isPlainRecord } from '#utils/values';
import { z } from 'zod';
import { declarationRequestSchema } from '../declaration-governance/schema';
import { decodeData } from './data-codec';
import {
  declarationEntrySchema,
  hasDeclarationReceipt,
  requestEligibilitySchema,
  resolutionOriginSchema,
} from './declaration-schema';
import { dependencySchema } from './dependency-schema';
import { typeEnvironmentSchema } from './environment-schema';
import { occurrenceSchema } from './occurrence-schema';
import { isDecodedRecord } from './record-table';
import type { VueQueryKind, VueQueryResults } from './vue-contracts';
import { VUE_ANALYSIS_ADAPTER } from './vue-identity';
import { vueModuleResultSchema } from './vue-module-result';
const redirectSchema = z.object({
  originalTarget: z.string(),
  declarationTarget: z.string(),
  referenceConfig: z.string(),
  availability: z.enum(['present', 'missing']),
});

const text = z.string();
const texts = z.array(text);
const target = z
  .object({
    resolutionOrigin: resolutionOriginSchema.optional(),
    resolvedFileName: text,
    resolvedBy: z.enum(['typescript', 'checker-source']),
    isExternalLibraryImport: z.boolean(),
  })
  .refine(hasDeclarationReceipt);
const managedSource = z
  .object({
    checkerNames: texts,
    declarationFilePath: text,
    mappedSourceFilePath: text,
    reason: z.literal('owned-source'),
    sourceConfigPath: text,
  })
  .optional();
const evidence = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('missing') }),
  z.object({
    kind: z.literal('ambient'),
    declarationFilePaths: texts,
    modulePattern: text,
  }),
  z.object({ kind: z.literal('checker-source'), filePath: text }),
  z.object({
    kind: z.literal('concrete-declaration'),
    filePath: text,
    managedSource,
  }),
]);
const compilerRequest = z.object({
  fileName: text,
  start: z.number(),
  end: z.number(),
  specifier: text,
  mode: z.number().optional(),
  role: z.enum(['import', 'augmentation', 'path-directive', 'type-directive']),
  target: text.nullable(),
});
const compilationObligation = z.object({
  state: z.enum(['present', 'absent', 'unknown']),
  contextConfig: text,
  reason: text,
  requests: z.array(compilerRequest),
});
const compilerFact = z.object({
  compilationObligation,
  eligibility: requestEligibilitySchema.optional(),
  framework: z.literal('vue'),
  importRecord: occurrenceSchema,
  provenance: z.enum([
    'direct-source',
    'strict-source-map',
    'compiler-request',
  ]),
  resolutionMode: text,
  runtimeOnly: z.never().optional(),
  semanticSpecifier: text,
  target: target.nullable(),
  redirect: redirectSchema.optional(),
  typeEvidence: evidence.optional(),
  typeEvidenceOrigin: z
    .object({
      contextIdentity: text,
      fileName: text,
      start: z.number(),
      end: z.number(),
    })
    .optional(),
  compilerMembership: z
    .enum(['covered', 'not-covered', 'unobserved'])
    .optional(),
});
const runtimeOccurrence = z.object({
  compilerRequest: z.never().optional(),
  configurationSource: z.never().optional(),
  kind: z.enum(['commonjs', 'require-resolve', 'jsdoc-import']),
});
const runtimeFact = z.strictObject({
  compilationObligation: z.never().optional(),
  framework: z.literal('vue'),
  importRecord: occurrenceSchema.and(runtimeOccurrence),
  provenance: z.literal('strict-source-map'),
  resolutionMode: z.enum(['default', 'import', 'require']),
  runtimeOnly: z.literal(true),
  semanticSpecifier: text,
  target: target.nullable(),
  typeEvidence: z.never().optional(),
  typeEvidenceOrigin: z.never().optional(),
});
const preparation = z.object({
  kind: z.literal('supported'),
  directSourceRecords: z.array(occurrenceSchema),
  facts: z.array(compilerFact),
  unmapped: z.array(
    z.object({ generatedFilePath: text, semanticSpecifier: text }),
  ),
});
const nonNegativeInteger = z.number().int().nonnegative();
const syntaxOverride = z.tuple([nonNegativeInteger, text, nonNegativeInteger]);
const runtimeSourceSyntax = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('compiler-source'),
    overrides: z.array(syntaxOverride).optional(),
  }),
  z.strictObject({
    mode: z.literal('explicit'),
    records: z.array(occurrenceSchema),
  }),
]);
const schemas = {
  'request-inventory': z.object({
    complete: z.boolean(),
    requests: z.array(declarationRequestSchema),
  }),
  'compiler-source': z.array(occurrenceSchema),
  'type-environment-entries': z.array(declarationEntrySchema),
  'support-inputs': z.array(
    z.object({ filePath: text, records: z.array(occurrenceSchema) }),
  ),
  'dependency-observation': z.object({
    coverage: z.literal('complete'),
    compilationObligation,
    redirect: redirectSchema.optional(),
  }),
  evidence,
  preparation,
  'runtime-preparation': preparation.extend({
    facts: z.array(z.union([compilerFact, runtimeFact])),
  }),
  'runtime-source-syntax': runtimeSourceSyntax,
  'runtime-resolution': z.strictObject({
    resolutionMode: z.enum(['default', 'import', 'require']),
    target: target.nullable(),
  }),
  resolution: z.object({
    framework: z.literal('vue'),
    profile: z
      .enum(['vue-sfc', 'petite-vue-html', 'vitepress-markdown'])
      .optional(),
    provenance: z.enum([
      'direct-source',
      'strict-source-map',
      'compiler-request',
    ]),
    resolutionMode: text,
    semanticSpecifier: text,
    sourceRecord: occurrenceSchema,
    target: target.nullable(),
  }),
};
const decoded = new WeakMap<object, Map<VueQueryKind, unknown>>();

const VUE_PROVENANCES = new Set([
  'direct-source',
  'strict-source-map',
  'compiler-request',
]);
const VUE_PROFILES = new Set([
  'vue-sfc',
  'petite-vue-html',
  'vitepress-markdown',
]);
const VUE_OBLIGATION_STATES = new Set(['present', 'absent', 'unknown']);
const VUE_COMPILER_REQUEST_ROLES = new Set([
  'import',
  'augmentation',
  'path-directive',
  'type-directive',
]);
const VUE_DECL_RESOLUTION_STATES = new Set([
  'resolved',
  'unresolved',
  'ambient',
  'suppressed',
  'unavailable',
]);
const VUE_ORIGIN_ROUTES = new Set([
  'local',
  'package',
  'type-root',
  'incomplete',
]);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isFastOrigin(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const expectedKeys = value.originalPath === undefined ? 4 : 5;
  return (
    Object.keys(value).length === expectedKeys &&
    value.version === 1 &&
    typeof value.compiler === 'string' &&
    typeof value.route === 'string' &&
    VUE_ORIGIN_ROUTES.has(value.route) &&
    typeof value.target === 'string' &&
    (value.originalPath === undefined || typeof value.originalPath === 'string')
  );
}

function isFastVueTarget(value: unknown): boolean {
  if (value === null) return true;
  if (!isPlainRecord(value)) return false;
  const expectedKeys = value.resolutionOrigin === undefined ? 3 : 4;
  return (
    Object.keys(value).length === expectedKeys &&
    typeof value.resolvedFileName === 'string' &&
    (value.resolvedBy === 'typescript' ||
      value.resolvedBy === 'checker-source') &&
    typeof value.isExternalLibraryImport === 'boolean' &&
    (value.resolutionOrigin === undefined ||
      isFastOrigin(value.resolutionOrigin)) &&
    hasDeclarationReceipt(value as Parameters<typeof hasDeclarationReceipt>[0])
  );
}

function isFastOccurrence(value: unknown): boolean {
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

function isFastCompilerRequest(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const expectedKeys = value.mode === undefined ? 6 : 7;
  return (
    Object.keys(value).length === expectedKeys &&
    typeof value.fileName === 'string' &&
    isFiniteNumber(value.start) &&
    isFiniteNumber(value.end) &&
    typeof value.specifier === 'string' &&
    (value.mode === undefined || isFiniteNumber(value.mode)) &&
    typeof value.role === 'string' &&
    VUE_COMPILER_REQUEST_ROLES.has(value.role) &&
    (value.target === null || typeof value.target === 'string')
  );
}

function isFastCompilationObligation(value: unknown): boolean {
  if (
    !isPlainRecord(value) ||
    Object.keys(value).length !== 4 ||
    typeof value.state !== 'string' ||
    !VUE_OBLIGATION_STATES.has(value.state) ||
    typeof value.contextConfig !== 'string' ||
    typeof value.reason !== 'string' ||
    !Array.isArray(value.requests)
  )
    return false;
  for (const request of value.requests) {
    if (!isFastCompilerRequest(request)) return false;
  }
  return true;
}

function isFastRedirect(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    Object.keys(value).length === 4 &&
    typeof value.originalTarget === 'string' &&
    typeof value.declarationTarget === 'string' &&
    typeof value.referenceConfig === 'string' &&
    (value.availability === 'present' || value.availability === 'missing')
  );
}

function isFastResolutionQuery(data: unknown): boolean {
  if (!isPlainRecord(data)) return false;
  const expectedKeys = data.profile === undefined ? 6 : 7;
  return (
    Object.keys(data).length === expectedKeys &&
    data.framework === 'vue' &&
    (data.profile === undefined ||
      (typeof data.profile === 'string' && VUE_PROFILES.has(data.profile))) &&
    typeof data.provenance === 'string' &&
    VUE_PROVENANCES.has(data.provenance) &&
    typeof data.resolutionMode === 'string' &&
    typeof data.semanticSpecifier === 'string' &&
    isFastOccurrence(data.sourceRecord) &&
    isFastVueTarget(data.target)
  );
}

function isFastDependencyObservationQuery(data: unknown): boolean {
  if (!isPlainRecord(data)) return false;
  const expectedKeys = data.redirect === undefined ? 2 : 3;
  return (
    Object.keys(data).length === expectedKeys &&
    data.coverage === 'complete' &&
    isFastCompilationObligation(data.compilationObligation) &&
    (data.redirect === undefined || isFastRedirect(data.redirect))
  );
}

function isFastOccurrenceArray(data: unknown): boolean {
  if (!Array.isArray(data)) return false;
  for (const item of data) {
    if (!isFastOccurrence(item)) return false;
  }
  return true;
}

function isFastSupportInputsQuery(data: unknown): boolean {
  if (!Array.isArray(data)) return false;
  for (const item of data) {
    if (
      !isPlainRecord(item) ||
      Object.keys(item).length !== 2 ||
      typeof item.filePath !== 'string' ||
      !isFastOccurrenceArray(item.records)
    )
      return false;
  }
  return true;
}

function isFastRequestInventoryQuery(data: unknown): boolean {
  if (
    !isPlainRecord(data) ||
    Object.keys(data).length !== 2 ||
    typeof data.complete !== 'boolean' ||
    !Array.isArray(data.requests)
  )
    return false;
  for (const request of data.requests) {
    if (
      !isPlainRecord(request) ||
      Object.keys(request).length !== 10 ||
      typeof request.file !== 'string' ||
      !isFiniteNumber(request.position) ||
      typeof request.channel !== 'string' ||
      typeof request.specifier !== 'string' ||
      (request.mode !== null && typeof request.mode !== 'string') ||
      (request.target !== null && typeof request.target !== 'string') ||
      typeof request.resolutionState !== 'string' ||
      !VUE_DECL_RESOLUTION_STATES.has(request.resolutionState) ||
      !Array.isArray(request.redirects) ||
      !isPlainRecord(request.environment) ||
      (request.externalLibrary !== null &&
        typeof request.externalLibrary !== 'boolean')
    )
      return false;
    for (const redirect of request.redirects) {
      if (typeof redirect !== 'string') return false;
    }
  }
  return true;
}

function countOwnKeys(record: Record<string, unknown>): number {
  let count = 0;
  for (const key in record) {
    if (Object.hasOwn(record, key)) count += 1;
  }
  return count;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isFastEvidenceQuery(data: unknown): boolean {
  if (!isPlainRecord(data)) return false;
  switch (data.kind) {
    case 'missing': {
      return countOwnKeys(data) === 1;
    }
    case 'checker-source': {
      return countOwnKeys(data) === 2 && typeof data.filePath === 'string';
    }
    case 'ambient': {
      if (
        countOwnKeys(data) !== 3 ||
        typeof data.modulePattern !== 'string' ||
        !Array.isArray(data.declarationFilePaths)
      )
        return false;
      for (const item of data.declarationFilePaths) {
        if (typeof item !== 'string') return false;
      }
      return true;
    }
    case 'concrete-declaration': {
      const expectedKeys = data.managedSource === undefined ? 2 : 3;
      if (
        countOwnKeys(data) !== expectedKeys ||
        typeof data.filePath !== 'string'
      )
        return false;
      if (data.managedSource !== undefined) {
        const managed = data.managedSource;
        if (
          !isPlainRecord(managed) ||
          countOwnKeys(managed) !== 5 ||
          !Array.isArray(managed.checkerNames) ||
          typeof managed.declarationFilePath !== 'string' ||
          typeof managed.mappedSourceFilePath !== 'string' ||
          managed.reason !== 'owned-source' ||
          typeof managed.sourceConfigPath !== 'string'
        )
          return false;
        for (const name of managed.checkerNames) {
          if (typeof name !== 'string') return false;
        }
      }
      return true;
    }
    default: {
      return false;
    }
  }
}

function isFastRuntimeResolutionQuery(data: unknown): boolean {
  return (
    isPlainRecord(data) &&
    countOwnKeys(data) === 2 &&
    ['default', 'import', 'require'].includes(data.resolutionMode as string) &&
    isFastVueTarget(data.target)
  );
}

function isFastRuntimeSourceSyntaxQuery(data: unknown): boolean {
  if (!isPlainRecord(data)) return false;
  if (data.mode === 'compiler-source') {
    const expectedKeys = data.overrides === undefined ? 1 : 2;
    if (countOwnKeys(data) !== expectedKeys) return false;
    if (data.overrides === undefined) return true;
    if (!Array.isArray(data.overrides)) return false;
    for (const override of data.overrides) {
      if (
        !Array.isArray(override) ||
        override.length !== 3 ||
        !isNonNegativeSafeInteger(override[0]) ||
        typeof override[1] !== 'string' ||
        !isNonNegativeSafeInteger(override[2])
      )
        return false;
    }
    return true;
  }
  return (
    data.mode === 'explicit' &&
    countOwnKeys(data) === 2 &&
    isFastOccurrenceArray(data.records)
  );
}

function isFastTypeEnvironmentEntriesQuery(data: unknown): boolean {
  if (!Array.isArray(data)) return false;
  for (const entry of data) {
    if (!isPlainRecord(entry)) return false;
    const kind = entry.kind;
    if (
      kind !== 'root' &&
      kind !== 'type-environment' &&
      kind !== 'framework-environment'
    )
      return false;
    if (typeof entry.fileName !== 'string') return false;
    let expectedKeys = 2;
    if (entry.name !== undefined) {
      if (typeof entry.name !== 'string') return false;
      expectedKeys += 1;
    }
    if (entry.origin !== undefined) {
      if (!isFastOrigin(entry.origin)) return false;
      expectedKeys += 1;
    }
    if (countOwnKeys(entry) !== expectedKeys) return false;
    if (
      kind !== 'root' &&
      !hasDeclarationReceipt({
        resolvedFileName: entry.fileName,
        resolutionOrigin: entry.origin as Parameters<
          typeof hasDeclarationReceipt
        >[0]['resolutionOrigin'],
      })
    )
      return false;
  }
  return true;
}

function isFastVueQuery(kind: VueQueryKind, data: unknown): boolean {
  switch (kind) {
    case 'resolution': {
      return isFastResolutionQuery(data);
    }
    case 'dependency-observation': {
      return isFastDependencyObservationQuery(data);
    }
    case 'compiler-source': {
      return isFastOccurrenceArray(data);
    }
    case 'support-inputs': {
      return isFastSupportInputsQuery(data);
    }
    case 'request-inventory': {
      return isFastRequestInventoryQuery(data);
    }
    case 'evidence': {
      return isFastEvidenceQuery(data);
    }
    case 'runtime-resolution': {
      return isFastRuntimeResolutionQuery(data);
    }
    case 'runtime-source-syntax': {
      return isFastRuntimeSourceSyntaxQuery(data);
    }
    case 'type-environment-entries': {
      return isFastTypeEnvironmentEntriesQuery(data);
    }
    default: {
      return false;
    }
  }
}

export function parseVueQuery<K extends VueQueryKind>(
  kind: K,
  data: unknown,
): VueQueryResults[K] | undefined {
  if (isFastVueQuery(kind, data)) return data as VueQueryResults[K];
  const parsed = schemas[kind].safeParse(data);
  return parsed.success ? (parsed.data as VueQueryResults[K]) : undefined;
}

export function decodeVueQuery<K extends VueQueryKind>(
  kind: K,
  data: unknown,
): VueQueryResults[K] | undefined {
  const value = qualifiedVueQuery(kind, data);
  freezeQueryResult(value);
  return value;
}

function isAlreadyFrozenQueryValue(value: object): boolean {
  return isDecodedRecord(value) || Object.isFrozen(value);
}

function freezeQueryResult(value: unknown): void {
  if (
    value === null ||
    typeof value !== 'object' ||
    isAlreadyFrozenQueryValue(value)
  )
    return;
  if (Array.isArray(value)) {
    for (const item of value) freezeQueryResult(item);
  } else {
    const record = value as Record<string, unknown>;
    for (const key in record) {
      if (Object.hasOwn(record, key)) freezeQueryResult(record[key]);
    }
  }
  Object.freeze(value);
}

function qualifiedVueQuery<K extends VueQueryKind>(
  kind: K,
  data: unknown,
  decodeValues?: WeakMap<object, unknown>,
): VueQueryResults[K] | undefined {
  const isPrivateData = isDecodedRecord(data);
  const prior = isPrivateData ? decoded.get(data) : undefined;
  if (prior?.has(kind)) return prior.get(kind) as VueQueryResults[K];
  try {
    const result = parseVueQuery(
      kind,
      decodeData(data, isPrivateData, decodeValues),
    );
    if (isPrivateData && result !== undefined) {
      const entries = prior ?? new Map<VueQueryKind, unknown>();
      entries.set(kind, result);
      decoded.set(data, entries);
    }
    return result;
  } catch {
    return undefined;
  }
}

export function hasValidVueQuery(
  kind: VueQueryKind,
  data: unknown,
  decodeValues?: WeakMap<object, unknown>,
): boolean {
  return qualifiedVueQuery(kind, data, decodeValues) !== undefined;
}

const querySchema = z.object({
  kind: z.enum([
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
  ]),
  data: z.unknown(),
});
const moduleResolutionSchema = z.object({
  members: texts,
  dependencies: z.array(dependencySchema),
  result: vueModuleResultSchema,
  targetOwners: texts.nullable(),
});
const declarationCoverageSchema = z.object({
  allowed: z.boolean(),
  state: z.enum(['uncovered', 'unavailable', 'unique', 'ambiguous']),
  completeness: z.enum(['complete', 'incomplete']),
  members: texts,
});
export const vueContextSchema: z.ZodType<unknown> = z.object({
  adapter: z.literal(VUE_ANALYSIS_ADAPTER),
  project: z.strictObject({
    configPath: text,
    sourceConfigPath: text.optional(),
  }),
  identity: z.json(),
  dependencies: z.array(dependencySchema),
  environment: typeEnvironmentSchema,
  members: texts,
  generated: z.record(text, text),
  declarationCoverage: z.record(text, declarationCoverageSchema),
  queryIds: texts,
  queries: z.record(text, querySchema),
  moduleResolutions: z.record(text, moduleResolutionSchema),
  moduleContextId: text,
  complete: z.boolean(),
});
