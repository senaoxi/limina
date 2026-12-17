import type { ResolvedLiminaConfig } from '#config/runner';
import {
  formatImportRecordLocation,
  type ImportRecord,
  type ProjectInfo,
} from '#core/import-graph/context';
import { toRelativePath } from '#utils/path';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import {
  createGraphImportEvidence,
  createGraphImportFact,
  createGraphImportLocation,
  getProjectCheckerName,
} from './finding-utilities';
import type { GraphAccessDeniedFinding, GraphFinding } from './findings';
import type { GraphRuleDependencyDeny, GraphRuleReferenceDeny } from './rules';

interface DeniedImportOptions {
  config: ResolvedLiminaConfig;
  findings: GraphFinding[];
  importRecord: ImportRecord;
  project: ProjectInfo;
  projectCheckerNamesByPath: ReadonlyMap<string, string>;
}

export function addDeniedDependencyImportProblem(
  options: DeniedImportOptions & { rule: GraphRuleDependencyDeny },
): void {
  const detailLines = [
    'Denied graph access:',
    `  rule: ${options.rule.ruleId}`,
    `  importing project: ${toRelativePath(options.config.rootDir, options.project.configPath)}`,
    `  file: ${formatImportRecordLocation(options.config.rootDir, options.importRecord)}`,
    `  imported specifier: ${options.importRecord.specifier}`,
    `  denied dependency: ${options.rule.name}`,
    `  reason: ${options.rule.reason}`,
  ];

  options.findings.push({
    checkerName: getProjectCheckerName(
      options.projectCheckerNamesByPath,
      options.project.configPath,
    ),
    code: LIMINA_CHECK_ISSUE_CODES.graphAccessDenied,
    evidence: [
      createGraphImportEvidence(options.importRecord),
      { label: 'denied dependency', value: options.rule.name },
    ],
    facts: {
      deniedDependency: options.rule.name,
      import: createGraphImportFact(options.importRecord),
      importingProjectPath: options.project.configPath,
      kind: 'import-dependency',
      labels: [options.rule.ruleId],
      ruleReason: options.rule.reason,
    },
    filePath: options.importRecord.filePath,
    locations: [
      createGraphImportLocation(options.importRecord),
      { filePath: options.project.configPath, label: 'importing project' },
    ],
    packageName: options.rule.name,
    presentation: {
      detailLines,
      reason: options.rule.reason,
      title: 'Denied graph access',
    },
    task: 'graph:check',
  } satisfies GraphAccessDeniedFinding);
}

export function addDeniedReferenceImportProblem(
  options: DeniedImportOptions & {
    rule: GraphRuleReferenceDeny;
    targetProjectPath: string;
  },
): void {
  const detailLines = [
    'Denied graph access:',
    `  rule: ${options.rule.ruleId}`,
    `  importing project: ${toRelativePath(options.config.rootDir, options.project.configPath)}`,
    `  file: ${formatImportRecordLocation(options.config.rootDir, options.importRecord)}`,
    `  imported specifier: ${options.importRecord.specifier}`,
    `  target project: ${toRelativePath(options.config.rootDir, options.targetProjectPath)}`,
    options.rule.kind === 'not-allowed'
      ? `  allowed refs: ${options.rule.pattern || '(none)'}`
      : `  denied ref: ${toRelativePath(options.config.rootDir, options.rule.path)}`,
    `  reason: ${options.rule.reason}`,
  ];

  options.findings.push({
    checkerName: getProjectCheckerName(
      options.projectCheckerNamesByPath,
      options.project.configPath,
    ),
    code: LIMINA_CHECK_ISSUE_CODES.graphAccessDenied,
    evidence: [
      createGraphImportEvidence(options.importRecord),
      { label: 'denied reference', value: options.rule.path },
    ],
    facts: {
      deniedReferencePath: options.rule.path,
      import: createGraphImportFact(options.importRecord),
      importingProjectPath: options.project.configPath,
      kind: 'import-reference',
      labels: [options.rule.ruleId],
      ruleReason: options.rule.reason,
      targetProjectPath: options.targetProjectPath,
    },
    filePath: options.importRecord.filePath,
    locations: [
      createGraphImportLocation(options.importRecord),
      { filePath: options.project.configPath, label: 'importing project' },
      { filePath: options.targetProjectPath, label: 'target project' },
    ],
    presentation: {
      detailLines,
      reason: options.rule.reason,
      title: 'Denied graph access',
    },
    task: 'graph:check',
  } satisfies GraphAccessDeniedFinding);
}
