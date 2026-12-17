import type { ResolvedLiminaConfig } from '#config/runner';
import type { ProjectInfo } from '#core/import-graph/context';
import { toRelativePath } from '#utils/path';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { CheckCounter } from '../execution/stats';
import { getProjectCheckerName } from './finding-utilities';
import type { GraphAccessDeniedFinding, GraphFinding } from './findings';
import {
  getDeniedDepRuleForPackage as getDeniedDependencyRuleForPackage,
  getDeniedRefRules as getDeniedReferenceRules,
  type GraphRuleDependencyDeny,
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
  workspaceLookup: WorkspaceLookupIndex;
}

function getDeniedDependencyRule(
  context: DeniedReferenceContext,
  referencedProject: ProjectInfo,
): GraphRuleDependencyDeny | null {
  const packageName = context.workspaceLookup.findPackageForFile(
    referencedProject.resolverConfigPath,
  )?.name;

  return packageName
    ? getDeniedDependencyRuleForPackage(
        context.rules,
        context.project.resolverConfigPath,
        packageName,
      )
    : null;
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

function addDeniedDependencyReference(
  context: DeniedReferenceContext,
  referencePath: string,
  rule: GraphRuleDependencyDeny,
): void {
  const projectPath = context.project.configPath;
  const detailLines = [
    'Denied graph access:',
    `  rule: ${rule.ruleId}`,
    `  referencing project: ${toRelativePath(context.config.rootDir, projectPath)}`,
    `  referenced project: ${toRelativePath(context.config.rootDir, referencePath)}`,
    `  denied dependency: ${rule.name}`,
    `  reason: ${rule.reason}`,
  ];

  context.findings.push({
    checkerName: getProjectCheckerName(
      context.projectCheckerNamesByPath,
      projectPath,
    ),
    code: LIMINA_CHECK_ISSUE_CODES.graphAccessDenied,
    evidence: [
      { label: 'referenced project', value: referencePath },
      { label: 'denied dependency', value: rule.name },
    ],
    facts: {
      kind: 'project-reference',
      labels: [rule.ruleId],
      referencedProjectPath: referencePath,
      referencingProjectPath: projectPath,
      ruleKind: 'dependency',
      ruleReason: rule.reason,
      ruleValue: rule.name,
    },
    filePath: projectPath,
    locations: createReferenceLocations(projectPath, referencePath),
    packageName: rule.name,
    presentation: {
      detailLines,
      reason: rule.reason,
      title: 'Denied graph access',
    },
    task: 'graph:check',
  } satisfies GraphAccessDeniedFinding);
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

  const dependencyRule = getDeniedDependencyRule(context, referencedProject);
  if (dependencyRule) {
    addDeniedDependencyReference(context, referencePath, dependencyRule);
    return;
  }

  if (!context.skipReferenceRules) {
    addDeniedProjectReferenceIfNeeded(context, referencePath);
  }
}

export function addDeniedReferenceProblems(
  context: DeniedReferenceContext,
): void {
  if (context.rules.rules.length === 0) {
    return;
  }

  for (const referencePath of context.project.references) {
    checkDeniedReference(context, referencePath);
  }
}
