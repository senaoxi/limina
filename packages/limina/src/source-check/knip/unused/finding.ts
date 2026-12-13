import { formatUnknownValue, isPlainRecord } from '#utils/values';
import {
  createSourceKnipConfigFinding,
  type SourceFinding,
} from '../../findings';

export interface ConfigField {
  field: string;
  findings: SourceFinding[];
  kind: 'dependency-ignore' | 'entry' | 'file-ignore';
  packageJsonPath?: string;
  packageName?: string;
}

const titles = {
  'dependency-ignore': 'Invalid source Knip dependency ignore config',
  entry: 'Invalid source Knip entry config',
  'file-ignore': 'Invalid source Knip file ignore config',
};

export function addKnipConfigFinding(
  options: ConfigField & {
    dependencyName?: string;
    details: readonly string[];
    file?: string;
    importerName?: string;
    reason: string;
    value?: unknown;
  },
): void {
  const title = titles[options.kind];
  options.findings.push(
    createSourceKnipConfigFinding({
      ...options,
      title,
      lines: [
        `${title}:`,
        `  field: ${options.field}`,
        ...options.details,
        `  reason: ${options.reason}`,
      ],
    }),
  );
}

export function invalidValue(
  site: ConfigField,
  value: unknown,
  reason: string,
): void {
  addKnipConfigFinding({
    ...site,
    details: [`  value: ${formatUnknownValue(value)}`],
    reason,
    value,
  });
}

export function hasReason(site: ConfigField, value: unknown): boolean {
  if (typeof value === 'string' && value.trim().length > 0) return true;
  invalidValue(
    { ...site, field: `${site.field}.reason` },
    value,
    'reason must be a non-empty string.',
  );
  return false;
}

export function parseIgnore(
  site: ConfigField,
  entry: unknown,
  key: 'file' | 'dep',
): string | null {
  if (!isPlainRecord(entry)) {
    invalidValue(
      site,
      entry,
      key === 'file'
        ? 'ignoreFiles entries must be objects with non-empty file and reason fields.'
        : 'ignoreDependencies entries must be objects with non-empty dep and reason fields.',
    );
    return null;
  }
  const value = entry[key];
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) {
    invalidValue(
      { ...site, field: `${site.field}.${key}` },
      value,
      key === 'file'
        ? 'file must be a non-empty config-root-relative path.'
        : 'dep must be a non-empty workspace package name.',
    );
  }
  const isReasonValid = hasReason(site, entry.reason);
  return name && isReasonValid ? name : null;
}
