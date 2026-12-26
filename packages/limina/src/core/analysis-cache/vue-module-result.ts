import { isPlainRecord } from '#utils/values';
import type ts from 'typescript';
import { z } from 'zod';
import { decodeData, encodeData } from './data-codec';
import {
  RESOLUTION_ORIGIN_ROUTES,
  resolutionOriginSchema,
} from './declaration-schema';
import { isStringArray } from './immutable-schema';
import { isRecordTableData } from './record-table';
import type { VueModuleRecord } from './vue-contracts';

type LiteralResolver = NonNullable<
  ts.LanguageServiceHost['resolveModuleNameLiterals']
>;
export type ModuleResult = ReturnType<LiteralResolver>[number];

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

const qualified = new WeakMap<object, string | null>();

// Schema validation has already decoded immutable table entries. Coverage
// needs only their resolved target, not another copy of failed lookups.
export function vueModuleTarget(
  data: unknown,
  decodeValues?: WeakMap<object, unknown>,
): string | null | undefined {
  const isPrivateData = isRecordTableData(data);
  if (isPrivateData && qualified.has(data)) return qualified.get(data);
  const decoded = decodeVueModuleResult(data, decodeValues, isPrivateData);
  if (decoded === undefined) return undefined;
  const target = decoded.resolvedModule?.resolvedFileName ?? null;
  if (isPrivateData) qualified.set(data, target);
  return target;
}

export function isQualifiedVueModuleResult(
  data: unknown,
  decodeValues?: WeakMap<object, unknown>,
): boolean {
  return vueModuleTarget(data, decodeValues) !== undefined;
}

// Keep the original tagged value for replay. A privately reconstructed table
// already owns the JSON tree; mutable DTOs still need an independent copy.
export const vueModuleResultSchema: z.ZodType<unknown> = z
  .union([z.custom(isRecordTableData), z.json()])
  .refine((data) => isQualifiedVueModuleResult(data));
