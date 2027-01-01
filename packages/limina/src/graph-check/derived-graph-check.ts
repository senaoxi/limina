import type { ResolvedLiminaConfig } from '#config/runner';
import { randomUUID } from 'node:crypto';
import { currentClientGovernanceCollector } from '../application/analysis/daemon-governance-profile';
import { currentIncrementalTrace } from '../application/analysis/incremental-trace';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import type { LiminaCheckItemUnit } from '../check-reporting/snapshot';
import type { GraphRuleId } from '../core/facts/subscription';
import type { DerivedReferenceGraphData } from '../daemon/protocol';
import {
  createInteractiveLivePhaseTracker,
  type LivePhaseTracker,
  reportGovernanceWork,
} from '../execution/progress';
import {
  createCheckCounter,
  createCheckItemAccumulator,
} from '../execution/stats';
import { haveSameVersions } from '../governance/subscriptions';
import { GraphLogger, reportCommandResult } from '../logger';
import {
  evaluateGovernanceRule,
  type GraphRuleDelivery,
  type RequestGovernanceRule,
  withGovernanceRequests,
} from '../preflight/daemon-bridge';
import type { LiminaPreflightManager } from '../preflight/manager';
import type { CaptureTaskReadView } from '../preflight/task-read-view';
import { createDeniedProjectReferenceFinding } from './access-denied';
import { getProjectCheckerName } from './finding-utilities';
import type { GraphConfigInvalidFinding, GraphFinding } from './findings';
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
import {
  addNamelessPackageFinding,
  addUndeclaredWorkspaceDependencyFinding,
} from './workspace-reference-findings';

// Obtain the individual decisions first. A disconnect can still fall back to
// local evaluation here without publishing partial progress or findings.
export async function runDerivedGraphCheck(
  config: ResolvedLiminaConfig,
  options: RunGraphCheckImplOptions,
  preflight: LiminaPreflightManager,
  canCache: boolean,
  capture?: CaptureTaskReadView,
): Promise<boolean | undefined> {
  const live = createInteractiveLivePhaseTracker(
    options.progress,
    GRAPH_CHECK_ITEM_NAMES,
  );
  const runDerived = async (
    liveTracker: LivePhaseTracker | undefined,
    requestGovernanceRule: RequestGovernanceRule,
  ): Promise<boolean | undefined> => {
    function fallback(
      reason:
        | 'unavailable'
        | 'project-check'
        | 'inconsistent'
        | 'access-denied',
    ): undefined {
      currentClientGovernanceCollector()?.recordDomainFallback('graph', reason);
      currentIncrementalTrace()?.emit({
        kind: 'client-fallback',
        domain: 'graph',
        reason,
      });
    }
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

    liveTracker?.start('source graph routes');
    const routes = await request('graph:routes');
    if (!routes) return fallback('unavailable');
    if (routes.kind === 'execute' && routes.payload.requiresProjectCheck)
      return fallback('project-check');
    // Once a miss supplies the graph, independent requests can share it.
    // A cached route alone does not seed the session's payload cache.
    liveTracker?.start('project references');
    const pendingReferences = request('graph:project-references');
    if (routes.kind === 'skip') await pendingReferences;
    liveTracker?.start('reference completeness');
    const [references, completeness] = await Promise.all([
      pendingReferences,
      request('graph:reference-completeness'),
    ]);
    if (!references || !completeness) return fallback('unavailable');
    let graph: DerivedReferenceGraphData | undefined;
    let projects: number | undefined;
    for (const delivery of [routes, references, completeness]) {
      if (
        !haveSameVersions(delivery.versions, routes.versions) ||
        delivery.dataVersion !== routes.dataVersion
      )
        return fallback('inconsistent');
      if (delivery.kind === 'execute') graph = delivery.payload;
      const count =
        delivery.kind === 'skip'
          ? delivery.summary?.projects
          : delivery.payload?.nodes.length;
      if (count === undefined || (projects !== undefined && projects !== count))
        return fallback('inconsistent');
      projects = count;
    }
    if (projects === undefined) return fallback('inconsistent');
    if (graph?.requiresProjectCheck) return fallback('project-check');
    const readView = capture?.(preflight);
    readView?.assertCurrent();
    const findings: GraphFinding[] = [];
    const warnings: string[] = [];
    const checks = createCheckCounter();
    const checkItems = createCheckItemAccumulator(
      () => findings.length,
      () => checks.value,
      {
        plannedItems: GRAPH_CHECK_ITEM_NAMES,
        progress: liveTracker === undefined ? options.progress : undefined,
      },
    );
    const nodeSet = new Set(graph?.nodes);
    const projectCheckerNamesByPath = new Map(
      Object.entries(graph?.nodeCheckers ?? {}),
    );
    // Match rules against source configurations and report the same projects
    // as a local check of the generated declaration graph.
    const projectPath = (source: string) =>
      graph?.declarationProjects?.[source] ?? source;
    const receipts: (() => Promise<boolean>)[] = [];
    function phase(
      delivery: GraphRuleDelivery,
      name: string,
      unit: LiminaCheckItemUnit,
      evaluate: (data: DerivedReferenceGraphData) => void,
    ): void {
      checkItems.start(name);
      const issuesBefore = findings.length;
      if (delivery.kind === 'skip') {
        checks.add(delivery.summary.checks);
      } else {
        const before = checks.value;
        evaluateGovernanceRule(delivery, evaluate);
        const isPassed = findings.length === issuesBefore;
        const count = checks.value - before;
        receipts.push(() =>
          delivery.report({
            status: isPassed ? 'ok' : 'error',
            summary: isPassed
              ? {
                  checks: count,
                  projects,
                  ...(delivery === references &&
                    warnings.length > 0 && { warnings }),
                }
              : undefined,
          }),
        );
      }
      const isCacheHit = delivery.kind === 'skip';
      checkItems.record(name, { isCacheHit, unit });
      liveTracker?.finish(name, findings.length === issuesBefore, {
        isCacheHit,
      });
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
        warn: (message) => {
          warnings.push(message);
        },
      });
      if (rules.rules.length > 0) {
        for (const edge of data.edges) {
          if (!nodeSet.has(edge.to)) continue;
          checks.add();
          for (const rule of getDeniedReferenceRules(
            rules,
            edge.from,
            edge.to,
          )) {
            const from = projectPath(edge.from);
            const checker = data.nodeCheckers[edge.from];
            if (checker !== undefined)
              projectCheckerNamesByPath.set(from, checker);
            findings.push(
              createDeniedProjectReferenceFinding(
                {
                  config,
                  project: { configPath: from },
                  projectCheckerNamesByPath,
                },
                projectPath(edge.to),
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
          if (
            edge.requiresPackageDeclaration !== true ||
            !nodeSet.has(edge.to)
          ) {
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
              from: projectPath(edge.from),
              packageManifestPath: sourcePackage.manifestPath,
              packageRole: 'referencing',
              to: projectPath(edge.to),
            });
          } else if (!targetPackage.name) {
            addNamelessPackageFinding({
              checkerName,
              config,
              findings,
              from: projectPath(edge.from),
              packageManifestPath: targetPackage.manifestPath,
              packageRole: 'referenced',
              to: projectPath(edge.to),
            });
          } else if (
            !sourcePackage.declaredDependencies.includes(targetPackage.name)
          ) {
            addUndeclaredWorkspaceDependencyFinding({
              checkerName,
              config,
              findings,
              from: projectPath(edge.from),
              packageManifestPath: sourcePackage.manifestPath,
              isPrivateTarget: targetPackage.isPrivate,
              referencedPackageName: targetPackage.name,
              referencingPackageName: sourcePackage.name,
              to: projectPath(edge.to),
            });
          }
        }
      }
    });

    // Denied project references can also have import-specific findings. The
    // project pass owns those locations, including repeated imports of one edge.
    if (
      findings.some(
        (finding) =>
          finding.code === LIMINA_CHECK_ISSUE_CODES.graphAccessDenied,
      )
    ) {
      await Promise.all(receipts.map((report) => report()));
      return fallback('access-denied');
    }
    const reportedWarnings =
      references.kind === 'skip'
        ? (references.summary.warnings ?? [])
        : warnings;
    for (const warning of reportedWarnings)
      reportCommandResult(() => GraphLogger.warn(warning));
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
  };

  try {
    const result = await withGovernanceRequests((request) =>
      runDerived(live, request),
    );
    if (result === undefined) {
      live?.reset();
    }
    return result;
  } catch (error) {
    live?.failActive();
    throw error;
  }
}
