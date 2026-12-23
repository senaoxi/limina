import { z } from 'zod';
import { regionsConfigShapeSchema } from './checkers';
import { validateGraphConfig, validateProofConfig } from './graph-proof';
import {
  executionConfigShapeSchema,
  releaseConfigShapeSchema,
} from './release-execution';
import {
  addConfigIssue,
  addUnknownFieldIssues,
  type ConfigValidationContext,
  isPlainConfigRecord,
} from './shared';
import { validateSourceImportAuthorityConfig } from './source-authority';
import { validateSourceKnipConfig } from './source-knip';
import { validateSourceRulesConfig } from './source-rules';
import { validateSourceRuntimeModulesConfig } from './source-runtime-modules';

const sourceConfigKeys = new Set([
  'forbidCrossPackageRelativeImports',
  'importAuthority',
  'knip',
  'rules',
  'runtimeModules',
]);
const cacheConfigKeys = new Set<PropertyKey>(['dependencies']);

const cacheOptionsShapeSchema = z.looseObject({
  dependencies: z.array(
    z
      .string()
      .refine(
        (value) =>
          value.trim().length > 0 &&
          !/[\0*?[\]{}]/u.test(value) &&
          !/^[a-z][a-z\d+.-]+:/iu.test(value),
        'cache.dependencies must contain exact file paths, without globs or URLs.',
      ),
  ),
});

function validateCacheFields(
  value: object,
  context: ConfigValidationContext,
): void {
  // Validate original keys; Zod object copies omit hidden and symbol fields.
  for (const key of Reflect.ownKeys(value)) {
    if (cacheConfigKeys.has(key)) continue;
    addConfigIssue(context, [String(key)], 'unknown cache config field.');
  }
}

function validateCacheOptions(
  value: unknown,
  context: ConfigValidationContext,
): void {
  const result = cacheOptionsShapeSchema.safeParse(value);
  if (result.success) {
    validateCacheFields(value as object, context);
    return;
  }
  for (const issue of result.error.issues)
    addConfigIssue(context, issue.path, issue.message);
}

const cacheConfigShapeSchema = z.unknown().superRefine((value, context) => {
  if (typeof value === 'boolean') return;
  validateCacheOptions(value, context);
});

function validateSourceConfig(
  value: unknown,
  context: ConfigValidationContext,
): void {
  if (value === undefined) return;
  if (!isPlainConfigRecord(value)) {
    addConfigIssue(context, ['source'], 'source config must be an object.');
    return;
  }
  validateSourceFields(value, context);
}

function validateSourceFields(
  value: Record<string, unknown>,
  context: ConfigValidationContext,
): void {
  addUnknownFieldIssues({
    allowed: sourceConfigKeys,
    ctx: context,
    message: 'unknown source config field.',
    path: ['source'],
    value,
  });
  if (Object.keys(value).every((key) => !sourceConfigKeys.has(key)))
    addConfigIssue(
      context,
      ['source'],
      'source config must declare knip, forbidCrossPackageRelativeImports, importAuthority, rules, or runtimeModules.',
    );
  validateSourceImportAuthorityConfig(value.importAuthority, context);
  validateSourceRulesConfig(value.rules, context);
  validateSourceRuntimeModulesConfig(value.runtimeModules, context);
  if (
    value.forbidCrossPackageRelativeImports !== undefined &&
    typeof value.forbidCrossPackageRelativeImports !== 'boolean'
  )
    addConfigIssue(
      context,
      ['source', 'forbidCrossPackageRelativeImports'],
      'expected a boolean.',
    );
  validateSourceKnipConfig(value.knip, context);
  if (
    (value.knip === true || isPlainConfigRecord(value.knip)) &&
    value.forbidCrossPackageRelativeImports === false
  )
    addConfigIssue(
      context,
      ['source', 'forbidCrossPackageRelativeImports'],
      'Enabling source.knip requires source.forbidCrossPackageRelativeImports. Omit the field or set it to true.',
    );
}

const fields = {
  regions: regionsConfigShapeSchema.optional(),
  graph: z.unknown().optional(),
  source: z.unknown().optional(),
  proof: z.unknown().optional(),
  package: z.unknown().optional(),
  release: releaseConfigShapeSchema.optional(),
  pipelines: z.unknown().optional(),
  cache: cacheConfigShapeSchema.optional(),
  concurrency: executionConfigShapeSchema.optional(),
};
const liminaConfigKeys = new Set(Object.keys(fields));

export const liminaConfigShapeSchema: z.ZodType<Record<string, unknown>> = z
  .custom<Record<string, unknown>>(isPlainConfigRecord)
  .superRefine((config, context) => {
    // Unknown keys must be checked on the input before Zod copies its fields.
    addUnknownFieldIssues({
      allowed: liminaConfigKeys,
      ctx: context,
      message: 'unknown Limina config field.',
      path: [],
      value: config,
    });
  })
  .pipe(z.object(fields))
  .superRefine((config, context) => {
    if (Object.hasOwn(config, 'graph'))
      validateGraphConfig(config.graph, context);
    validateSourceConfig(config.source, context);
    if (Object.hasOwn(config, 'proof'))
      validateProofConfig(config.proof, context);
  });
