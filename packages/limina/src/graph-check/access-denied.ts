import type { ResolvedLiminaConfig } from '#config/runner';
import type { ProjectInfo } from '#core/import-graph/context';
import { toRelativePath } from '#utils/path';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import type { CheckCounter } from '../execution/stats';
import { getProjectCheckerName } from './finding-utilities';
import type { GraphAccessDeniedFinding, GraphFinding } from './findings';
import {
  getDeniedRefRules as getDeniedReferenceRules,
  type GraphRuleReferenceDeny,
  type NormalizedGraphRules,
} from './rules';

interface DeniedReferenceContext {
  checks: CheckCounter;
  config: ResolvedLiminaConfig;
  findings: GraphFinding[];
  project: ProjectInfo;
  projectCheckerNamesByPath: ReadonlyMap<string, string>;
  projectsByPath: Map<string, ProjectInfo>;
  rules: NormalizedGraphRules;
  skipReferenceRules?: boolean;
}

function createReferenceLocations(
  projectPath: string,
  referencePath: string,
): GraphAccessDeniedFinding['locations'] {
  return [
    { filePath: projectPath, label: 'referencing project' },
    { filePath: referencePath, label: 'referenced project' },
  ];
}

export function createDeniedProjectReferenceFinding(
  context: Pick<
    DeniedReferenceContext,
    'config' | 'projectCheckerNamesByPath'
  > & { project: Pick<ProjectInfo, 'configPath'> },
  referencePath: string,
  rule: GraphRuleReferenceDeny,
): GraphAccessDeniedFinding {
  const projectPath = context.project.configPath;
  const detailLines = [
    'Denied graph access:',
    `  rule: ${rule.ruleId}`,
    `  referencing project: ${toRelativePath(context.config.rootDir, projectPath)}`,
    `  referenced project: ${toRelativePath(context.config.rootDir, referencePath)}`,
    rule.kind === 'not-allowed'
      ? `  allowed refs: ${rule.pattern || '(none)'}`
      : `  denied ref: ${toRelativePath(context.config.rootDir, rule.path)}`,
    `  reason: ${rule.reason}`,
  ];

  return {
    checkerName: getProjectCheckerName(
      context.projectCheckerNamesByPath,
      projectPath,
    ),
    code: LIMINA_CHECK_ISSUE_CODES.graphAccessDenied,
    evidence: [
      { label: 'referenced project', value: referencePath },
      { label: 'denied reference', value: rule.path },
    ],
    facts: {
      kind: 'project-reference',
      labels: [rule.ruleId],
      referencedProjectPath: referencePath,
      referencingProjectPath: projectPath,
      ruleKind: 'reference',
      ruleReason: rule.reason,
      ruleValue: rule.path,
    },
    filePath: projectPath,
    locations: createReferenceLocations(projectPath, referencePath),
    presentation: {
      detailLines,
      reason: rule.reason,
      title: 'Denied graph access',
    },
    task: 'graph:check',
  };
}

function addDeniedProjectReferenceIfNeeded(
  context: DeniedReferenceContext,
  referencePath: string,
): void {
  const violations = getDeniedReferenceRules(
    context.rules,
    context.project.resolverConfigPath,
    referencePath,
  );
  for (const rule of violations) {
    context.findings.push(
      createDeniedProjectReferenceFinding(context, referencePath, rule),
    );
  }
}

function checkDeniedReference(
  context: DeniedReferenceContext,
  referencePath: string,
): void {
  context.checks.add();
  const referencedProject = context.projectsByPath.get(referencePath);
  if (referencedProject === undefined) {
    return;
  }

  addDeniedProjectReferenceIfNeeded(context, referencePath);
}

export function addDeniedReferenceProblems(
  context: DeniedReferenceContext,
): void {
  if (context.rules.rules.length === 0 || context.skipReferenceRules) {
    return;
  }

  for (const referencePath of context.project.references) {
    checkDeniedReference(context, referencePath);
  }
}
