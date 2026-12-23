import { isPlainRecord } from '#utils/values';
import type { JSONReport } from 'knip';

const issueFields = [
  'files',
  'dependencies',
  'devDependencies',
  'optionalPeerDependencies',
] as const;

function validateRow(row: unknown) {
  if (!isPlainRecord(row) || typeof row.file !== 'string' || !row.file.trim())
    throw new TypeError('Invalid Knip issue file.');
  let count = 0;
  for (const field of issueFields) {
    const entries = row[field];
    if (entries === undefined) continue;
    if (
      !Array.isArray(entries) ||
      entries.some(
        (item) =>
          !isPlainRecord(item) ||
          typeof item.name !== 'string' ||
          !item.name.trim(),
      )
    )
      throw new TypeError(`Invalid Knip ${field} issue.`);
    count += entries.length;
  }
  if (count === 0) throw new TypeError('Empty Knip issue row.');
}

export function parseKnipJsonReport(source: string): JSONReport {
  // Some project plugins log before the JSON reporter. Consume exactly one
  // complete report, never a nested object or a prefix of truncated output.
  const trimmed = source.trim();
  try {
    const start = trimmed.search(/^[ \t]*\{/mu);
    const value: unknown = JSON.parse(
      start < 0 ? trimmed : trimmed.slice(start),
    );
    if (
      !isPlainRecord(value) ||
      !Array.isArray(value.issues) ||
      Object.keys(value).length !== 1
    )
      throw new TypeError(
        'JSON report must be an object with an issues array.',
      );
    for (const row of value.issues) validateRow(row);
    return value as unknown as JSONReport;
  } catch (error) {
    throw new Error(
      [
        'Failed to parse Knip JSON report.',
        "  reason: Limina expects Knip's json reporter to write a JSON object with an issues array.",
        `  error: ${error instanceof Error ? error.message : String(error)}`,
        '  output:',
        trimmed.slice(0, 2000),
      ].join('\n'),
      { cause: error },
    );
  }
}

export function countKnipIssues(report: JSONReport): number {
  let count = 0;
  for (const row of report.issues)
    for (const field of issueFields) count += row[field]?.length ?? 0;
  return count;
}
