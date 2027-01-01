import type { ResolvedLiminaConfig } from '#config/runner';
import {
  formatImportRecordLocation,
  type ImportRecord,
  type ProjectInfo,
} from '#core/import-graph/context';
import type { PackageOwner } from '#core/workspace/actions';
import { toRelativePath } from '#utils/path';
import { formatUnknownValue } from '#utils/values';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import { getResolvedPackageName } from '../governance/import-resolution';
import { getDeniedDependencyRulesForImport } from './dependency-rules';
import { createSourceDiagnosticFinding } from './finding-utilities';
import type { SourceFinding } from './findings';
import type {
  NormalizedSourceRules,
  SourceRuleDependencyDeny,
} from './rule-types';

export function addSourceRuleConfigFinding(options: {
  config: ResolvedLiminaConfig;
  details: readonly string[];
  field: string;
  findings: SourceFinding[];
  reason: string;
  value?: unknown;
}): void {
  const title = 'Invalid source rule config';
  options.findings.push(
    createSourceDiagnosticFinding({
      code: LIMINA_CHECK_ISSUE_CODES.sourceRuleInvalid,
      facts: {
        configPath: options.config.configPath,
        field: options.field,
        kind: 'source-rule',
        ...(Object.hasOwn(options, 'value') && { value: options.value }),
      },
      filePath: options.config.configPath,
      lines: [`${title}:`, ...options.details],
      locations: [
        { filePath: options.config.configPath, label: 'Limina config' },
        { label: 'field', scope: options.field },
      ],
      reason: options.reason,
      scope: options.field,
      title,
    }),
  );
}

export function addSourceRuleValueConfigFinding(options: {
  config: ResolvedLiminaConfig;
  field: string;
  findings: SourceFinding[];
  reason: string;
  value: unknown;
}): void {
  addSourceRuleConfigFinding({
    config: options.config,
    details: [
      `  field: ${options.field}`,
      `  value: ${formatUnknownValue(options.value)}`,
      `  reason: ${options.reason}`,
    ],
    field: options.field,
    findings: options.findings,
    reason: options.reason,
    value: options.value,
  });
}

function addDeniedDependencyImportFinding(options: {
  checkerName?: string;
  config: ResolvedLiminaConfig;
  findings: SourceFinding[];
  importRecord: ImportRecord;
  owner: PackageOwner;
  project: Pick<ProjectInfo, 'resolverConfigPath'>;
  resolvedFilePath: string | null;
  rule: SourceRuleDependencyDeny;
}): void {
  const title = 'Denied source dependency import';
  const sourceConfigPath = options.project.resolverConfigPath;
  const lines = [
    `${title}:`,
    `  rule: source.${options.rule.ruleId}`,
    `  source config: ${toRelativePath(options.config.rootDir, sourceConfigPath)}`,
    `  file: ${formatImportRecordLocation(options.config.rootDir, options.importRecord)}`,
    `  imported specifier: ${options.importRecord.specifier}`,
    ...(options.resolvedFilePath === null
      ? []
      : [
          `  resolved file: ${toRelativePath(options.config.rootDir, options.resolvedFilePath)}`,
        ]),
    `  denied dependency: ${options.rule.dep}`,
    `  reason: ${options.rule.reason}`,
  ];

  options.findings.push(
    createSourceDiagnosticFinding({
      checkerName: options.checkerName,
      code: LIMINA_CHECK_ISSUE_CODES.sourceDependencyDenied,
      evidence: [
        { label: 'import', value: options.importRecord.specifier },
        { label: 'denied dependency', value: options.rule.dep },
        { label: 'diagnostic', lines },
      ],
      facts: {
        deniedDependency: options.rule.dep,
        importerPath: options.importRecord.filePath,
        importingConfigPath: sourceConfigPath,
        kind: 'source-dependency-denied',
        line: options.importRecord.line,
        packageManifestPath: options.owner.packageJsonPath,
        packageName: options.owner.name ?? undefined,
        ...(options.resolvedFilePath !== null && {
          resolvedTargetPath: options.resolvedFilePath,
        }),
        ruleId: options.rule.ruleId,
        ruleReason: options.rule.reason,
        specifier: options.importRecord.specifier,
      },
      filePath: options.importRecord.filePath,
      lines,
      locations: [
        {
          filePath: options.importRecord.filePath,
          label: 'import',
          line: options.importRecord.line,
        },
        {
          filePath: sourceConfigPath,
          label: 'source config',
        },
      ],
      ownerName: options.owner.name ?? undefined,
      packageJsonPath: options.owner.packageJsonPath,
      reason: options.rule.reason,
      title,
    }),
  );
}

export function addDeniedDependencyImportProblems(options: {
  checkerName?: string;
  config: ResolvedLiminaConfig;
  findings: SourceFinding[];
  importRecord: ImportRecord;
  owner: PackageOwner;
  project: Pick<ProjectInfo, 'resolverConfigPath'>;
  resolvedFilePath: string | null;
  sourceRules: NormalizedSourceRules;
  workspaceLookup: WorkspaceLookupIndex;
}): void {
  if (options.sourceRules.rules.length === 0) {
    return;
  }
  const resolvedPackageName =
    options.resolvedFilePath === null
      ? null
      : getResolvedPackageName(
          options.resolvedFilePath,
          options.workspaceLookup,
        );
  const violations = getDeniedDependencyRulesForImport({
    fromConfigPath: options.project.resolverConfigPath,
    resolvedPackageName,
    rules: options.sourceRules,
    specifier: options.importRecord.specifier,
  });
  for (const rule of violations) {
    addDeniedDependencyImportFinding({ ...options, rule });
  }
}
