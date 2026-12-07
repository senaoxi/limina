import { isPlainRecord } from '#utils/values';
import type ts from 'typescript';
import { z } from 'zod';
import { decodeData, encodeData } from './data-codec';
import { resolutionOriginSchema } from './declaration-schema';
import { isRecordTableData } from './record-table';
import type { VueModuleRecord } from './vue-contracts';

type LiteralResolver = NonNullable<
  ts.LanguageServiceHost['resolveModuleNameLiterals']
>;
export type ModuleResult = ReturnType<LiteralResolver>[number];

const RESOLUTION_ORIGIN_ROUTES = new Set([
  'local',
  'package',
  'type-root',
  'incomplete',
]);

function isValidResolutionOrigin(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    value.version === 1 &&
    typeof value.compiler === 'string' &&
    typeof value.route === 'string' &&
    RESOLUTION_ORIGIN_ROUTES.has(value.route) &&
    typeof value.target === 'string' &&
    (value.originalPath === undefined || typeof value.originalPath === 'string')
  );
}

function isValidPackageId(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.version === 'string' &&
    typeof value.subModuleName === 'string' &&
    (value.peerDependencies === undefined ||
      typeof value.peerDependencies === 'string')
  );
}

function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (const item of value) {
    if (typeof item !== 'string') return false;
  }
  return true;
}

function isValidResolvedModule(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    typeof value.resolvedFileName === 'string' &&
    typeof value.extension === 'string' &&
    (value.originalPath === undefined ||
      typeof value.originalPath === 'string') &&
    (value.isExternalLibraryImport === undefined ||
      typeof value.isExternalLibraryImport === 'boolean') &&
    (value.resolutionOrigin === undefined ||
      isValidResolutionOrigin(value.resolutionOrigin)) &&
    (value.packageId === undefined || isValidPackageId(value.packageId))
  );
}

function isFastValidModuleResult(value: unknown): value is ModuleResult {
  return (
    isPlainRecord(value) &&
    (value.resolvedModule === undefined ||
      isValidResolvedModule(value.resolvedModule)) &&
    (value.failedLookupLocations === undefined ||
      isStringArray(value.failedLookupLocations)) &&
    (value.affectingLocations === undefined ||
      isStringArray(value.affectingLocations)) &&
    value.resolutionDiagnostics === undefined
  );
}

const packageIdSchema = z.object({
  name: z.string(),
  version: z.string(),
  subModuleName: z.string(),
  peerDependencies: z.string().optional(),
});
const resolvedModuleSchema = z.looseObject({
  resolvedFileName: z.string(),
  originalPath: z.string().optional(),
  extension: z.string(),
  isExternalLibraryImport: z.boolean().optional(),
  resolutionOrigin: resolutionOriginSchema.optional(),
  packageId: packageIdSchema.optional(),
});
const resultSchema = z.looseObject({
  resolvedModule: resolvedModuleSchema.optional(),
  failedLookupLocations: z.array(z.string()).optional(),
  affectingLocations: z.array(z.string()).optional(),
  resolutionDiagnostics: z.undefined().optional(),
});

export function decodeVueModuleResult(
  data: unknown,
  decodeValues?: WeakMap<object, unknown>,
  shouldShare = false,
): ModuleResult | undefined {
  try {
    const decoded = decodeData(data, shouldShare, decodeValues);
    if (isFastValidModuleResult(decoded)) {
      const module = decoded.resolvedModule as
        | (Record<string, unknown> & {
            resolutionOrigin?: Record<string, unknown>;
            packageId?: Record<string, unknown>;
          })
        | undefined;
      if (
        module === undefined ||
        ((module.resolutionOrigin === undefined ||
          Object.keys(module.resolutionOrigin).length <=
            (module.resolutionOrigin.originalPath === undefined ? 4 : 5)) &&
          (module.packageId === undefined ||
            Object.keys(module.packageId).length <=
              (module.packageId.peerDependencies === undefined ? 3 : 4)))
      )
        return decoded;
    }
    const parsed = resultSchema.safeParse(decoded);
    return parsed.success ? (parsed.data as ModuleResult) : undefined;
  } catch {
    return undefined;
  }
}

export function encodeVueModuleResult(
  result: ModuleResult,
): VueModuleRecord['result'] | undefined {
  if (!resultSchema.safeParse(result).success) return undefined;
  try {
    return encodeData(result);
  } catch {
    return undefined;
  }
}

const qualified = new WeakSet<object>();

export function isQualifiedVueModuleResult(
  data: unknown,
  decodeValues?: WeakMap<object, unknown>,
): boolean {
  const isPrivateData = isRecordTableData(data);
  if (isPrivateData && qualified.has(data)) return true;
  if (decodeVueModuleResult(data, decodeValues, isPrivateData) === undefined)
    return false;
  if (isPrivateData) qualified.add(data);
  return true;
}

// Keep the original tagged value for replay. A privately reconstructed table
// already owns the JSON tree; mutable DTOs still need an independent copy.
export const vueModuleResultSchema: z.ZodType<unknown> = z
  .union([z.custom(isRecordTableData), z.json()])
  .refine((data) => isQualifiedVueModuleResult(data));
