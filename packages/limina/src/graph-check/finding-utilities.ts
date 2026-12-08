import type { ImportRecord } from '#core/import-graph/context';
import type {
  LiminaCheckIssueEvidence,
  LiminaCheckIssueLocation,
} from '../check-reporting/snapshot';
import type { GraphImportFact } from './findings';

export const GRAPH_CHECK_DEFAULT_REASON =
  'Graph check found architecture, dependency, resolver, or config violations.';

export function createGraphImportEvidence(
  importRecord: ImportRecord,
): LiminaCheckIssueEvidence {
  return {
    label: 'import',
    lines: [
      `file: ${importRecord.filePath}`,
      `line: ${importRecord.line}`,
      `kind: ${importRecord.kind}`,
    ],
    value: importRecord.specifier,
  };
}

export function createGraphImportLocation(
  importRecord: ImportRecord,
): LiminaCheckIssueLocation {
  return {
    filePath: importRecord.filePath,
    label: 'import',
    line: importRecord.line,
  };
}

export function createGraphImportFact(
  importRecord: ImportRecord,
): GraphImportFact {
  return {
    filePath: importRecord.filePath,
    kind: importRecord.kind,
    line: importRecord.line,
    specifier: importRecord.specifier,
  };
}

export function getProjectCheckerName(
  projectCheckerNamesByPath: ReadonlyMap<string, string>,
  projectPath: string,
): string | undefined {
  return projectCheckerNamesByPath.get(projectPath);
}
