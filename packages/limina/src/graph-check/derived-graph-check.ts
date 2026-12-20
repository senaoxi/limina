import type { ResolvedLiminaConfig } from '#config/runner';
import { toRelativePath } from '#utils/path';
import { randomUUID } from 'node:crypto';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import type { LiminaCheckItemUnit } from '../check-reporting/snapshot';
import type { GraphRuleId } from '../core/facts/subscription';
import type { DerivedReferenceGraphData } from '../daemon/protocol';
import { reportGovernanceWork } from '../execution/progress';
import {
  createCheckCounter,
  createCheckItemAccumulator,
} from '../execution/stats';
import { haveSameVersions } from '../governance/subscriptions';
import {
  type GraphRuleDelivery,
  requestGovernanceRule,
} from '../preflight/daemon-bridge';
import type { LiminaPreflightManager } from '../preflight/manager';
import type { CaptureTaskReadView } from '../preflight/task-read-view';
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

// Obtain the individual decisions first. A disconnect can still fall back to
// local evaluation here without publishing partial progress or findings.
export async function runDerivedGraphCheck(
  config: ResolvedLiminaConfig,
  options: RunGraphCheckImplOptions,
  preflight: LiminaPreflightManager,
  canCache: boolean,
  capture?: CaptureTaskReadView,
): Promise<boolean | undefined> {
  const checkId = randomUUID();
  const snapshotId = preflight.daemonSnapshotId;
  const request = (subtaskId: GraphRuleId) =>
    requestGovernanceRule<DerivedReferenceGraphData>({
      cache: canCache,
      checkId,
      snapshotId,
      subtaskId,
      taskId: 'graph:check',
    });

  const routes = await request('graph:routes');
  if (!routes) return undefined;
  // Once a miss supplies the graph, independent requests can share it.
  // A cached route alone does not seed the session's payload cache.
  const pendingReferences = request('graph:project-references');
  if (routes.kind === 'skip') await pendingReferences;
  const [references, completeness] = await Promise.all([
    pendingReferences,
    request('graph:reference-completeness'),
  ]);
  if (!references || !completeness) return undefined;
  let graph: DerivedReferenceGraphData | undefined;
  let projects: number | undefined;
  for (const delivery of [routes, references, completeness]) {
    if (
      !haveSameVersions(delivery.versions, routes.versions) ||
      delivery.dataVersion !== routes.dataVersion
    )
      return undefined;
    if (delivery.kind === 'execute') graph = delivery.payload;
    const count =
      delivery.kind === 'skip'
        ? delivery.summary?.projects
        : delivery.payload?.nodes.length;
    if (count === undefined || (projects !== undefined && projects !== count))
      return undefined;
    projects = count;
  }
  if (projects === undefined) return undefined;
  const readView = capture?.(preflight);
  readView?.assertCurrent();
  const findings: GraphFinding[] = [];
  const checks = createCheckCounter();
  const checkItems = createCheckItemAccumulator(
    () => findings.length,
    () => checks.value,
    { plannedItems: GRAPH_CHECK_ITEM_NAMES, progress: options.progress },
  );
  const nodeSet = new Set(graph?.nodes);
  const projectCheckerNamesByPath = new Map(
    Object.entries(graph?.nodeCheckers ?? {}),
  );
  const receipts: (() => Promise<boolean>)[] = [];
  function phase(
    delivery: GraphRuleDelivery,
    name: string,
    unit: LiminaCheckItemUnit,
    evaluate: (data: DerivedReferenceGraphData) => void,
  ): void {
    checkItems.start(name);
    if (delivery.kind === 'skip') {
      checks.add(delivery.summary.checks);
    } else {
      const before = checks.value;
      const issuesBefore = findings.length;
      evaluate(delivery.payload);
      const isPassed = findings.length === issuesBefore;
      const count = checks.value - before;
      receipts.push(() =>
        delivery.report({
          status: isPassed ? 'ok' : 'error',
          summary: isPassed ? { checks: count, projects } : undefined,
        }),
      );
    }
    checkItems.record(name, { unit });
  }

  phase(routes, 'source graph routes', 'projects', (data) => {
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
    checks.add(data.nodes.length);
  });

  phase(references, 'project references', 'checks', (data) => {
    const rules = normalizeGraphRules({
      config,
      findings,
      packages: [],
      projectPaths: [...data.nodes],
      solutionConfigPaths: new Set(data.solutionNodes),
      sourceConfigPaths: data.nodes,
    });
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
  });

  phase(completeness, 'reference completeness', 'references', (data) => {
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
  });

  const reused = graph === undefined ? projects : 0;
  recordGraphCheckProjects(projects, reused, projects - reused);
  reportGovernanceWork(options, {
    checked: projects - reused,
    reused,
    unit: 'project',
  });
  const isPassed = isFinishGraphCheck(
    {
      checkItems,
      checks,
      config,
      findings,
      options,
      readView,
    },
    projects,
  );
  await Promise.all(receipts.map((report) => report()));
  return isPassed;
}
