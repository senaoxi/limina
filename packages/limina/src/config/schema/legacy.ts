import { isPlainConfigRecord } from './shared';

const removedImportAnalysisReason =
  'config.imports.vue was removed in the Vue semantic architecture release. Delete config.imports.vue; there is no replacement field.';

function executionFieldTarget(key: string): string {
  return key === 'pipelines' || key === 'concurrency'
    ? key
    : `concurrency.${key}`;
}

function executionProblems(value: unknown): string[] {
  const fields = isPlainConfigRecord(value)
    ? Object.getOwnPropertyNames(value)
    : [];
  return fields.length === 0
    ? [
        'execution has moved to concurrency. Configure pipelines at the top level.',
      ]
    : fields.map(
        (key) => `execution.${key} has moved to ${executionFieldTarget(key)}.`,
      );
}

const removedGroups: Readonly<Record<string, (value: unknown) => string[]>> = {
  checks: () => [
    'checks is not supported. Configure graph, source, proof, package, and release at the top level.',
  ],
  execution: executionProblems,
};

function movedFieldMessage(from: string, field: string): string {
  if (from === 'config' && field === 'imports')
    return removedImportAnalysisReason;
  const target = field === 'regions' ? 'scope' : field;
  return `${from}.${field} has moved to regions.${target}.`;
}

function movedFieldProblems(from: string, value: unknown): string[] {
  const fields = isPlainConfigRecord(value)
    ? Object.getOwnPropertyNames(value)
    : [];
  return fields.length === 0
    ? [`${from} has moved to regions.`]
    : fields.map((field) => movedFieldMessage(from, field));
}

// Older configs declared structural options directly under the same root key.
function legacyRegionProblems(regions: unknown): string[] {
  return isPlainConfigRecord(regions)
    ? ['exclude', 'extendNestedPackageScopes']
        .filter((field) => Object.hasOwn(regions, field))
        .map((field) => `regions.${field} has moved to regions.scope.${field}.`)
    : [];
}

function rootFieldProblems(
  value: Record<string, unknown>,
  key: string,
): string[] {
  if (Object.hasOwn(removedGroups, key)) return removedGroups[key]!(value[key]);
  if (key === 'scope' || key === 'config')
    return movedFieldProblems(key, value[key]);
  return key === 'regions'
    ? legacyRegionProblems(Object.getOwnPropertyDescriptor(value, key)?.value)
    : [];
}

/**
Reject legacy keys even when hidden or explicitly undefined; never translate them.
*/
export function legacyConfigProblems(value: unknown): string[] {
  return isPlainConfigRecord(value)
    ? Object.getOwnPropertyNames(value).flatMap((key) =>
        rootFieldProblems(value, key),
      )
    : [];
}
