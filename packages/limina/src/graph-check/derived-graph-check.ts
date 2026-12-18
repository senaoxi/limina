import type { ResolvedLiminaConfig } from '#config/runner';
import { toRelativePath } from '#utils/path';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import type {
  DerivedReferenceGraphData,
  GovernanceTaskSummary,
} from '../daemon/protocol';
import { reportGovernanceWork } from '../execution/progress';
import {
  createCheckCounter,
  createCheckItemAccumulator,
} from '../execution/stats';
import type { TaskReadView } from '../preflight/task-read-view';
import { createDeniedProjectReferenceFinding } from './access-denied';
import { getProjectCheckerName } from './finding-utilities';
import type {
  GraphConfigInvalidFinding,
  GraphFinding,
  GraphWorkspaceDependencyUndeclaredFinding,
  GraphWorkspacePackageNameMissingFinding,
} from './findings';
import { isFinishGraphCheck } from './result-reporting';
import {
  getDeniedRefRules as getDeniedReferenceRules,
  normalizeGraphRules,
} from './rules';
import { recordGraphCheckProjects } from './run-state';
import {
  GRAPH_CHECK_ITEM_NAMES,
  type RunGraphCheckImplOptions,
} from './runner-types';

export interface DerivedGraphCheckResult {
  readonly passed: boolean;
  readonly summary: GovernanceTaskSummary | undefined;
}

function addNamelessPackageFinding(options: {
  checkerName: string | undefined;
  config: ResolvedLiminaConfig;
  findings: GraphFinding[];
  from: string;
  packageManifestPath: string;
  packageRole: 'referencing' | 'referenced';
  to: string;
}): void {
  const { config, from, packageManifestPath, packageRole, to } = options;
  const detailLines = [
    'Project reference crosses workspace package without package identity:',
    `  ${packageRole} package.json: ${toRelativePath(config.rootDir, packageManifestPath)}`,
    `  referencing project: ${toRelativePath(config.rootDir, from)}`,
    `  referenced project: ${toRelativePath(config.rootDir, to)}`,
    '  reason: cross-package graph references need non-empty package.json names so Limina can validate dependency identity.',
    '  fix: add a non-empty package.json name when this workspace package should participate in package dependency graph checks.',
  ];
  options.findings.push({
    checkerName: options.checkerName,
    code: LIMINA_CHECK_ISSUE_CODES.graphWorkspacePackageNameMissing,
    evidence: [
      {
        label: `${packageRole} package manifest`,
        value: packageManifestPath,
      },
    ],
    facts: {
      packageManifestPath,
      packageRole,
      referencedProjectPath: to,
      referencingProjectPath: from,
    },
    filePath: from,
    locations: [
      { filePath: from, label: 'referencing project' },
      { filePath: to, label: 'referenced project' },
      { label: `${packageRole} package`, packageManifestPath },
    ],
    packageManifestPath,
    presentation: {
      detailLines,
      fix: 'Add a non-empty package.json name when this workspace package should participate in package dependency graph checks.',
      reason:
        'Cross-package graph references need non-empty package.json names so Limina can validate dependency identity.',
      title:
        'Project reference crosses workspace package without package identity',
    },
    task: 'graph:check',
  } satisfies GraphWorkspacePackageNameMissingFinding);
}

function addUndeclaredWorkspaceDependencyFinding(options: {
  checkerName: string | undefined;
  config: ResolvedLiminaConfig;
  findings: GraphFinding[];
  from: string;
  packageManifestPath: string;
  referencedPackageName: string;
  referencingPackageName: string;
  to: string;
}): void {
  const {
    config,
    from,
    packageManifestPath,
    referencedPackageName,
    referencingPackageName,
    to,
  } = options;
  const detailLines = [
    'Project reference crosses workspace packages without a declared dependency:',
    `  referencing project: ${toRelativePath(config.rootDir, from)}`,
    `  referenced project: ${toRelativePath(config.rootDir, to)}`,
    `  referencing package: ${referencingPackageName}`,
    `  referenced package: ${referencedPackageName}`,
    `  package manifest: ${toRelativePath(config.rootDir, packageManifestPath)}`,
    `  reason: this reference has a package-name request or an explicit implicitRefs entry, so ${referencingPackageName} must declare ${referencedPackageName} in dependencies, devDependencies, peerDependencies, or optionalDependencies.`,
    `  fix: declare "${referencedPackageName}" in the referencing package manifest. If this package intentionally consumes built artifacts, remove the project reference.`,
  ];
  options.findings.push({
    checkerName: options.checkerName,
    code: LIMINA_CHECK_ISSUE_CODES.graphWorkspaceDependencyUndeclared,
    evidence: [
      { label: 'referenced package', value: referencedPackageName },
      { label: 'package manifest', value: packageManifestPath },
    ],
    facts: {
      packageManifestPath,
      referencedPackageName,
      referencedProjectPath: to,
      referencingPackageName,
      referencingProjectPath: from,
    },
    filePath: from,
    locations: [
      { filePath: from, label: 'referencing project' },
      { filePath: to, label: 'referenced project' },
      { label: 'referencing package', packageManifestPath },
    ],
    packageManifestPath,
    packageName: referencingPackageName,
    presentation: {
      detailLines,
      fix: `Declare "${referencedPackageName}" in the referencing package manifest. If this package intentionally consumes built artifacts, remove the project reference.`,
      reason: `This reference has a package-name request or an explicit implicitRefs entry, so ${referencingPackageName} must declare ${referencedPackageName}.`,
      title:
        'Project reference crosses workspace packages without a declared dependency',
    },
    task: 'graph:check',
  } satisfies GraphWorkspaceDependencyUndeclaredFinding);
}

/**
Evaluate soft graph governance policies (`graph.rules` and cross-package
workspace dependency declarations) against the daemon's slim symmetric derived
reference graph. Hard boundaries (B-2 user tsconfig graph and derived SCC
cycles) are enforced by the daemon before this graph is delivered.
*/
export function evaluateDerivedReferenceGraph(
  config: ResolvedLiminaConfig,
  data: DerivedReferenceGraphData,
  options: RunGraphCheckImplOptions,
  readView: TaskReadView | undefined,
): DerivedGraphCheckResult {
  readView?.assertCurrent();
  const findings: GraphFinding[] = [];
  const checks = createCheckCounter();
  const checkItems = createCheckItemAccumulator(
    () => findings.length,
    () => checks.value,
    { plannedItems: GRAPH_CHECK_ITEM_NAMES, progress: options.progress },
  );
  const projectPaths = [...data.nodes];
  const nodeSet = new Set(data.nodes);
  const projectCheckerNamesByPath = new Map(Object.entries(data.nodeCheckers));
  const rules = normalizeGraphRules({
    config,
    findings,
    packages: [],
    projectPaths,
    solutionConfigPaths: new Set(data.solutionNodes),
    sourceConfigPaths: data.nodes,
  });

  const routeBefore = checks.value;
  checkItems.start('source graph routes');
  const routeDiagnostics = data.routeDiagnostics ?? [];
  for (const diagnostic of routeDiagnostics) {
    const filePath = diagnostic.filePath ?? config.configPath;
    findings.push({
      checkerName: diagnostic.checkerName,
      code: LIMINA_CHECK_ISSUE_CODES.graphConfigInvalid,
      evidence: [{ label: 'checker', value: diagnostic.checkerName }],
      facts: {
        configPath: config.configPath,
        kind: 'route',
      },
      filePath,
      locations: [{ filePath, label: 'checker graph route' }],
      presentation: {
        detailLines: [...diagnostic.detailLines],
        reason: diagnostic.reason,
        title: diagnostic.title,
      },
      task: 'graph:check',
    } satisfies GraphConfigInvalidFinding);
  }
  checks.add(projectPaths.length);
  checkItems.record('source graph routes', { unit: 'projects' });
  const routes = checks.value - routeBefore;

  const referenceBefore = checks.value;
  checkItems.start('project references');
  if (rules.rules.length > 0) {
    for (const edge of data.edges) {
      if (!nodeSet.has(edge.to)) continue;
      checks.add();
      for (const rule of getDeniedReferenceRules(rules, edge.from, edge.to)) {
        findings.push(
          createDeniedProjectReferenceFinding(
            {
              config,
              project: { configPath: edge.from },
              projectCheckerNamesByPath,
            },
            edge.to,
            rule,
          ),
        );
      }
    }
  }
  checkItems.record('project references', { unit: 'checks' });
  const references = checks.value - referenceBefore;

  const completenessBefore = checks.value;
  checkItems.start('reference completeness');
  const nodePackages = data.nodePackages;
  const packages = data.packages;
  if (nodePackages !== undefined && packages !== undefined) {
    for (const edge of data.edges) {
      if (edge.requiresPackageDeclaration !== true || !nodeSet.has(edge.to)) {
        continue;
      }
      const sourceDirectory = nodePackages[edge.from];
      if (sourceDirectory === undefined) continue;
      const sourcePackage = packages[sourceDirectory];
      if (sourcePackage === undefined) continue;
      checks.add();
      const targetDirectory = nodePackages[edge.to];
      if (
        targetDirectory === undefined ||
        targetDirectory === sourceDirectory
      ) {
        continue;
      }
      const targetPackage = packages[targetDirectory];
      if (targetPackage === undefined) continue;
      const checkerName = getProjectCheckerName(
        projectCheckerNamesByPath,
        edge.from,
      );
      if (!sourcePackage.name) {
        addNamelessPackageFinding({
          checkerName,
          config,
          findings,
          from: edge.from,
          packageManifestPath: sourcePackage.manifestPath,
          packageRole: 'referencing',
          to: edge.to,
        });
      } else if (!targetPackage.name) {
        addNamelessPackageFinding({
          checkerName,
          config,
          findings,
          from: edge.from,
          packageManifestPath: targetPackage.manifestPath,
          packageRole: 'referenced',
          to: edge.to,
        });
      } else if (
        !sourcePackage.declaredDependencies.includes(targetPackage.name)
      ) {
        addUndeclaredWorkspaceDependencyFinding({
          checkerName,
          config,
          findings,
          from: edge.from,
          packageManifestPath: sourcePackage.manifestPath,
          referencedPackageName: targetPackage.name,
          referencingPackageName: sourcePackage.name,
          to: edge.to,
        });
      }
    }
  }
  checkItems.record('reference completeness', { unit: 'references' });
  const completeness = checks.value - completenessBefore;

  const total = projectPaths.length;
  recordGraphCheckProjects(total, 0, total);
  reportGovernanceWork(options, {
    checked: total,
    reused: 0,
    unit: 'project',
  });
  const isPassed = isFinishGraphCheck({
    checkItems,
    checks,
    config,
    findings,
    options,
    projectPaths,
    readView,
  });
  return {
    passed: isPassed,
    summary: isPassed
      ? {
          checks: routes + references + completeness,
          phaseChecks: { completeness, references, routes },
          projects: total,
        }
      : undefined,
  };
}
