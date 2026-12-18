import { isSourceKnipEnabled, type ResolvedLiminaConfig } from '#config/runner';
import { currentProfile } from '../application/analysis/observability';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import type { ValidatedWorkspaceContext } from '../core/workspace/validated-context';
import type {
  GovernanceProjectTaskReport,
  GovernanceProjectTaskRequest,
  GovernanceProjectTaskResponse,
  GovernanceTaskSummary,
  SourceKnipPlanData,
  SourceProjectsManifestData,
} from '../daemon/protocol';
import {
  createCheckCounter,
  createCheckItemAccumulator,
} from '../execution/stats';
import {
  computeWorkspaceDigest,
  hashGovernanceInput,
} from '../governance/digests';
import {
  canUseVerdictCache,
  readVerdictCache,
  type SourceImportVerdictEntry,
  type SourceKnipVerdictEntry,
  type SourceVerdictCacheData,
  type VerdictCacheScope,
  writeVerdictCache,
} from '../governance/verdict-cache';
import {
  currentDaemonSession,
  type DaemonSessionContext,
  ensureCachedDerivedReferenceGraph,
  runGovernanceTaskThroughDaemon,
} from '../preflight/daemon-bridge';
import type { CaptureTaskReadView } from '../preflight/task-read-view';
import { createSourceDiagnosticFinding } from './finding-utilities';
import type { SourceFinding } from './findings';
import { addImportAuthorityOwnerConfigProblems } from './import-authority-config-findings';
import {
  compileImportAuthorityAllowRules,
  getSourceOwnerIdentity,
} from './import-authority-grants';
import { findWorkspaceRootPackage } from './import-authorization-resolution';
import { addKnipBackedSourceProblems } from './knip/source-validation';
import {
  evaluateSourceProjectImports,
  precheckKnipDependency,
  recordSourceWork,
} from './phases';
import { computeSourceImportPolicyDigests } from './plan';
import type { SourceCheckIssue } from './report';
import { isFinishSourceCheck } from './result-reporting';
import { normalizeSourceRules } from './rule-normalization';
import {
  type RunSourceCheckImplOptions,
  SOURCE_CHECK_ITEM_NAMES,
} from './runner-types';
import { compileRuntimeModuleRules } from './runtime-modules';
import type { SourceImportOptions } from './source-import-validation';

const SOURCE_PROJECTS_TASK_ID = 'builtin:source-projects';
const SOURCE_IMPORT_BATCH_TASK_ID = 'builtin:source-import-batch';
const SOURCE_KNIP_TASK_ID = 'builtin:source-knip';

function sourceImportTaskId(configPath: string): string {
  return `builtin:source-import:${configPath}`;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

interface ParsedSourceProjectsSummary {
  readonly importAuthority: number;
  readonly importFiles: number;
  readonly ownership: number;
  readonly projects: number;
  readonly routes: number;
  readonly tsconfigGovernance: number;
}

function parseSourceProjectsSummary(
  summary: GovernanceTaskSummary | undefined,
): ParsedSourceProjectsSummary | undefined {
  const phases = summary?.phaseChecks;
  const counts = summary?.counts;
  if (
    !isNonNegativeInteger(phases?.routes) ||
    !isNonNegativeInteger(phases?.tsconfigGovernance) ||
    !isNonNegativeInteger(phases?.ownership) ||
    !isNonNegativeInteger(phases?.importAuthority) ||
    !isNonNegativeInteger(counts?.projects) ||
    !isNonNegativeInteger(counts?.importFiles)
  ) {
    return undefined;
  }
  const totalChecks =
    phases.routes +
    phases.tsconfigGovernance +
    phases.ownership +
    phases.importAuthority;
  if (summary?.checks !== undefined && summary.checks !== totalChecks) {
    return undefined;
  }
  return {
    importAuthority: phases.importAuthority,
    importFiles: counts.importFiles,
    ownership: phases.ownership,
    projects: counts.projects,
    routes: phases.routes,
    tsconfigGovernance: phases.tsconfigGovernance,
  };
}

function isUsingCustomSourceProviders(
  options: RunSourceCheckImplOptions,
): boolean {
  const preflight = options.preflight;
  return (
    preflight === undefined ||
    preflight.isUsingCustomProviders ||
    options.knipRunner !== undefined ||
    (options.providers !== undefined &&
      options.providers !== preflight.providers)
  );
}

type SourceProjectsRunValue =
  | { readonly kind: 'fallback' }
  | {
      readonly batchReported: boolean;
      readonly dirtyFiles: number;
      readonly hitCount: number;
      readonly hitFiles: number;
      readonly importChecks: number;
      readonly importFindings: readonly SourceFinding[];
      readonly kind: 'ok';
      readonly nextImportAuthority: Record<string, SourceImportVerdictEntry>;
      readonly nextTsconfigGovernance?: {
        readonly checks: number;
        readonly digest: string;
        readonly findings: readonly SourceFinding[];
      };
      readonly ownershipChecks: number;
      readonly ownershipFindings: readonly SourceFinding[];
      readonly projectCount: number;
      readonly routeChecks: number;
      readonly routeFindings: readonly SourceFinding[];
      readonly transferred: number;
      readonly tsconfigChecks: number;
      readonly tsconfigFindings: readonly SourceFinding[];
      readonly tsconfigHit: boolean;
    };

type SourceBatchRunValue =
  | { readonly kind: 'fallback' }
  | {
      readonly dirtyFiles: number;
      readonly hadReports: boolean;
      readonly hitCount: number;
      readonly hitFiles: number;
      readonly kind: 'ok';
      readonly nextImportAuthority: Record<string, SourceImportVerdictEntry>;
      readonly transferred: number;
    };

interface SourceKnipRunValue {
  readonly cacheEntry?: SourceKnipVerdictEntry;
  readonly checks: number;
  readonly findings: readonly SourceFinding[];
  readonly hit: boolean;
  readonly sourceIssues: readonly SourceCheckIssue[];
}

export async function isRunDaemonSourceCheck(
  config: ResolvedLiminaConfig,
  options: RunSourceCheckImplOptions,
  capture?: CaptureTaskReadView,
): Promise<boolean | undefined> {
  const preflight = options.preflight;
  const session = currentDaemonSession();
  if (
    preflight === undefined ||
    session === undefined ||
    session.client.isClosed ||
    session.config.configPath !== config.configPath ||
    isUsingCustomSourceProviders(options)
  ) {
    return undefined;
  }

  precheckKnipDependency(config, options);

  const readView = capture?.(preflight);
  const canCache = canUseVerdictCache({
    config,
    force: preflight.isForcedAnalysis || session.force,
    hasCustomMocks: false,
  });
  const verdictScope: VerdictCacheScope = {
    config,
    enabled: canCache,
    namespace: preflight.artifactNamespace,
    assertCurrent: () => readView?.assertCurrent(),
  };
  const previousCache = canCache
    ? readVerdictCache<SourceVerdictCacheData>(verdictScope, 'source')
    : undefined;

  let isWorkspaceHydrated = preflight.daemonSnapshotId !== undefined;
  const ensureWorkspaceHydrated = (
    activeSession: DaemonSessionContext,
    workspaceContext: ValidatedWorkspaceContext,
  ): void => {
    if (isWorkspaceHydrated) return;
    preflight.providers.workspace.hydrateValidatedContext(
      activeSession.rehydrateValidatedWorkspace(workspaceContext),
    );
    isWorkspaceHydrated = true;
  };

  const manifestOutcome = await runGovernanceTaskThroughDaemon<
    SourceProjectsManifestData,
    SourceProjectsRunValue
  >({
    cache: canCache,
    configPath: config.configPath,
    dataKind: 'source-projects-manifest',
    run: async (manifest) => {
      const derivedGraph = await ensureCachedDerivedReferenceGraph({
        configPath: config.configPath,
        expectedVersion: manifest.derivedGraphVersion,
        snapshotId: preflight.daemonSnapshotId,
      });
      if (
        derivedGraph === undefined ||
        derivedGraph.dataVersion !== manifest.derivedGraphVersion
      ) {
        return {
          shouldReport: false,
          status: 'error',
          value: { kind: 'fallback' },
        };
      }

      const routeFindings: SourceFinding[] = (
        derivedGraph.routeDiagnostics ?? []
      ).map((diagnostic) =>
        createSourceDiagnosticFinding({
          checkerName: diagnostic.checkerName,
          code: LIMINA_CHECK_ISSUE_CODES.sourceTsconfigGovernance,
          facts: {
            checkerName: diagnostic.checkerName,
            configPath: diagnostic.filePath,
            kind: 'checker-route',
          },
          filePath: diagnostic.filePath,
          lines: [...diagnostic.detailLines],
          reason: diagnostic.reason,
          title: diagnostic.title,
        }),
      );
      const routeChecks = manifest.routeProjectCount;
      const tsconfigChecks = manifest.tsconfigGovernance.checks;
      const tsconfigFindings = [...manifest.tsconfigGovernance.findings];
      const cachedTsconfig = previousCache?.tsconfigGovernance;
      const isTsconfigHit =
        canCache &&
        cachedTsconfig !== undefined &&
        cachedTsconfig.digest === manifest.tsconfigGovernance.digest;
      const nextTsconfigGovernance = isTsconfigHit
        ? cachedTsconfig
        : tsconfigFindings.length === 0
          ? {
              checks: tsconfigChecks,
              digest: manifest.tsconfigGovernance.digest,
              findings: [],
            }
          : undefined;

      const ownershipFindings: SourceFinding[] = [];
      let ownershipChecks = 0;
      for (const entry of manifest.projects) {
        ownershipChecks += entry.ownershipChecks;
        ownershipFindings.push(...entry.ownershipFindings);
      }

      ensureWorkspaceHydrated(session, manifest.workspaceContext);
      const [workspaceLookup, workspacePathIndex] = await Promise.all([
        preflight.ensureWorkspaceLookupIndex(),
        preflight.ensureWorkspacePathIndex(),
      ]);
      const workspaceDigest = computeWorkspaceDigest({
        packageOwners: manifest.packageOwners,
        workspaceContext: manifest.workspaceContext,
        workspaceDependencyDeclarations:
          manifest.workspaceDependencyDeclarations,
        workspacePackages: manifest.workspacePackages,
      });
      const solutionConfigPaths = new Set(derivedGraph.solutionNodes);
      const policyDigests = computeSourceImportPolicyDigests({
        config,
        entries: manifest.projects,
        packageOwners: manifest.packageOwners,
        solutionConfigPaths,
        sourceConfigPaths: manifest.sourceConfigPaths,
        workspaceDigest,
      });

      const importChecks = createCheckCounter();
      const importFindings: SourceFinding[] = [];
      const compiled = compileImportAuthorityAllowRules(config);
      importChecks.add(compiled.checks);
      importFindings.push(...compiled.findings);
      const runtimeModuleRules = compileRuntimeModuleRules(config);
      const ownerIdentities = new Set(
        manifest.packageOwners.map((owner) =>
          getSourceOwnerIdentity({ config, owner }),
        ),
      );
      addImportAuthorityOwnerConfigProblems({
        checks: importChecks,
        config,
        findings: importFindings,
        ownerIdentities,
      });
      const sourceRules = normalizeSourceRules({
        checks: importChecks,
        config,
        findings: importFindings,
        projectPathAliases: new Map(manifest.pathAliases),
        projectPaths: manifest.projects.map((entry) => entry.configPath),
        solutionConfigPaths,
        sourceConfigPaths: manifest.sourceConfigPaths,
      });
      const packages = [...manifest.workspacePackages];
      const base: SourceImportOptions = {
        checks: importChecks,
        config,
        findings: importFindings,
        importAuthorityAllowRules: compiled.rules,
        packages,
        pathIndex: workspacePathIndex,
        rootPackage: findWorkspaceRootPackage({ config, packages }),
        runtimeModuleRules,
        sourceRules,
        workspaceLookup,
      };

      let hitCount = 0;
      let hitFiles = 0;
      let dirtyFiles = 0;
      let transferred = 0;
      let isBatchReported = true;
      let nextImportAuthority: Record<string, SourceImportVerdictEntry> = {};

      if (manifest.projects.length > 0) {
        const projectTasks: GovernanceProjectTaskRequest[] =
          manifest.projects.map((entry) => {
            const digest = canCache
              ? policyDigests.get(entry.configPath)
              : undefined;
            const previous = previousCache?.importAuthority[entry.configPath];
            const cached =
              digest !== undefined && previous?.digest === digest
                ? previous
                : undefined;
            return {
              cache: canCache,
              ...(cached !== undefined && {
                clientHasVersion: cached.factsDigest,
              }),
              configPath: entry.configPath,
              taskId: sourceImportTaskId(entry.configPath),
            };
          });
        const batchOutcome = await runGovernanceTaskThroughDaemon<
          readonly GovernanceProjectTaskResponse[],
          SourceBatchRunValue
        >({
          cache: canCache,
          configPath: config.configPath,
          dataKind: 'source-project-facts',
          projectTasks,
          run: (responses, batchVersion) => {
            if (batchVersion !== manifest.dataVersion) {
              return {
                shouldReport: false,
                status: 'error',
                value: { kind: 'fallback' },
              };
            }
            const byPath = new Map(
              responses.map((response) => [response.configPath, response]),
            );
            const projectReports: GovernanceProjectTaskReport[] = [];
            const updatedCache: Record<string, SourceImportVerdictEntry> = {};
            let localHitCount = 0;
            let localHitFiles = 0;
            let localDirtyFiles = 0;
            let localTransferred = 0;

            for (const entry of manifest.projects) {
              const response = byPath.get(entry.configPath);
              if (response === undefined) {
                return {
                  shouldReport: false,
                  status: 'error',
                  value: { kind: 'fallback' },
                };
              }
              const digest = canCache
                ? policyDigests.get(entry.configPath)
                : undefined;
              const previous = previousCache?.importAuthority[entry.configPath];
              const cached =
                digest !== undefined && previous?.digest === digest
                  ? previous
                  : undefined;

              if (response.kind === 'skip') {
                const skipChecks = response.summary?.checks;
                const skipFiles = response.summary?.counts?.importFiles;
                if (
                  !isNonNegativeInteger(skipChecks) ||
                  !isNonNegativeInteger(skipFiles)
                ) {
                  return {
                    shouldReport: false,
                    status: 'error',
                    value: { kind: 'fallback' },
                  };
                }
                localHitCount++;
                localHitFiles += skipFiles;
                importChecks.add(skipChecks);
                if (cached !== undefined) {
                  updatedCache[entry.configPath] = cached;
                }
                continue;
              }

              if (response.reuseClientData) {
                if (
                  cached === undefined ||
                  cached.factsDigest !== response.dataVersion
                ) {
                  return {
                    shouldReport: false,
                    status: 'error',
                    value: { kind: 'fallback' },
                  };
                }
                const fileCount = Object.keys(cached.files).length;
                localHitCount++;
                localHitFiles += fileCount;
                importChecks.add(cached.checks);
                updatedCache[entry.configPath] = cached;
                projectReports.push({
                  configPath: entry.configPath,
                  dataVersion: response.dataVersion,
                  status: 'ok',
                  summary: {
                    checks: cached.checks,
                    counts: { importFiles: fileCount },
                  },
                  taskId: sourceImportTaskId(entry.configPath),
                });
                continue;
              }

              if (response.imports === undefined) {
                return {
                  shouldReport: false,
                  status: 'error',
                  value: { kind: 'fallback' },
                };
              }
              localTransferred++;
              const beforeChecks = importChecks.value;
              const evaluated = evaluateSourceProjectImports({
                base,
                cached,
                checkerNames: entry.checkerNames,
                configPath: entry.configPath,
                digest,
                factsDigest: response.dataVersion,
                imports: response.imports,
                resolverConfigPath: entry.resolverConfigPath,
              });
              const projectChecks = importChecks.value - beforeChecks;
              localHitFiles += evaluated.hitFiles;
              localDirtyFiles += evaluated.dirtyFiles;
              if (evaluated.cacheEntry !== undefined) {
                updatedCache[entry.configPath] = evaluated.cacheEntry;
              }
              if (canCache || !evaluated.passed) {
                projectReports.push({
                  configPath: entry.configPath,
                  dataVersion: response.dataVersion,
                  status: evaluated.passed ? 'ok' : 'error',
                  ...(evaluated.passed && {
                    summary: {
                      checks: projectChecks,
                      counts: {
                        importFiles: evaluated.hitFiles + evaluated.dirtyFiles,
                      },
                    },
                  }),
                  taskId: sourceImportTaskId(entry.configPath),
                });
              }
            }

            return {
              projectReports,
              shouldReport: projectReports.length > 0,
              ...(preflight.daemonSnapshotId !== undefined && {
                snapshotId: preflight.daemonSnapshotId,
              }),
              status: 'ok',
              value: {
                dirtyFiles: localDirtyFiles,
                hadReports: projectReports.length > 0,
                hitCount: localHitCount,
                hitFiles: localHitFiles,
                kind: 'ok',
                nextImportAuthority: updatedCache,
                transferred: localTransferred,
              },
            };
          },
          snapshotId: preflight.daemonSnapshotId,
          taskId: SOURCE_IMPORT_BATCH_TASK_ID,
        });
        if (
          batchOutcome === undefined ||
          batchOutcome.kind !== 'executed' ||
          batchOutcome.value.kind === 'fallback'
        ) {
          return {
            shouldReport: false,
            status: 'error',
            value: { kind: 'fallback' },
          };
        }
        hitCount = batchOutcome.value.hitCount;
        hitFiles = batchOutcome.value.hitFiles;
        dirtyFiles = batchOutcome.value.dirtyFiles;
        transferred = batchOutcome.value.transferred;
        nextImportAuthority = batchOutcome.value.nextImportAuthority;
        isBatchReported =
          !batchOutcome.value.hadReports || batchOutcome.reported;
      }

      const isTaskAPassed =
        routeFindings.length === 0 &&
        tsconfigFindings.length === 0 &&
        ownershipFindings.length === 0 &&
        importFindings.length === 0;
      const shouldReport = !isTaskAPassed || canCache;
      return {
        shouldReport,
        ...(preflight.daemonSnapshotId !== undefined && {
          snapshotId: preflight.daemonSnapshotId,
        }),
        status: isTaskAPassed ? 'ok' : 'error',
        summary: isTaskAPassed
          ? {
              checks:
                routeChecks +
                tsconfigChecks +
                ownershipChecks +
                importChecks.value,
              counts: {
                importFiles: hitFiles + dirtyFiles,
                projects: manifest.projects.length,
              },
              phaseChecks: {
                importAuthority: importChecks.value,
                ownership: ownershipChecks,
                routes: routeChecks,
                tsconfigGovernance: tsconfigChecks,
              },
              projects: manifest.projects.length,
            }
          : undefined,
        value: {
          batchReported: isBatchReported,
          dirtyFiles,
          hitCount,
          hitFiles,
          importChecks: importChecks.value,
          importFindings,
          kind: 'ok',
          nextImportAuthority,
          ...(nextTsconfigGovernance !== undefined && {
            nextTsconfigGovernance,
          }),
          ownershipChecks,
          ownershipFindings,
          projectCount: manifest.projects.length,
          routeChecks,
          routeFindings,
          transferred,
          tsconfigChecks,
          tsconfigFindings,
          tsconfigHit: isTsconfigHit,
        },
      };
    },
    snapshotId: preflight.daemonSnapshotId,
    taskId: SOURCE_PROJECTS_TASK_ID,
  });

  if (manifestOutcome === undefined) return undefined;

  let taskASummary: ParsedSourceProjectsSummary | undefined;
  let taskAResult: Extract<SourceProjectsRunValue, { kind: 'ok' }> | undefined;
  if (manifestOutcome.kind === 'skip') {
    taskASummary = parseSourceProjectsSummary(manifestOutcome.summary);
    if (taskASummary === undefined) return undefined;
  } else {
    if (manifestOutcome.value.kind === 'fallback') return undefined;
    taskAResult = manifestOutcome.value;
  }

  const isKnipDisabled = !isSourceKnipEnabled(config);
  let knipChecksCount = 0;
  let isKnipHit = false;
  let knipFindings: readonly SourceFinding[] = [];
  let knipSourceIssues: readonly SourceCheckIssue[] = [];
  let nextKnipCache: SourceKnipVerdictEntry | undefined = previousCache?.knip;
  let isKnipReported = true;

  if (!isKnipDisabled) {
    const knipOutcome = await runGovernanceTaskThroughDaemon<
      SourceKnipPlanData,
      SourceKnipRunValue
    >({
      cache: canCache,
      configPath: config.configPath,
      dataKind: 'source-knip-plan',
      run: async (planData, planVersion) => {
        if (!planData.enabled) {
          return {
            shouldReport: canCache,
            ...(preflight.daemonSnapshotId !== undefined && {
              snapshotId: preflight.daemonSnapshotId,
            }),
            status: 'ok',
            summary: { checks: 0 },
            value: { checks: 0, findings: [], hit: false, sourceIssues: [] },
          };
        }
        const knipVerdictDigest = hashGovernanceInput({
          dataVersion: planVersion,
          knipConfig: config.source?.knip,
        });
        const cachedKnip = canCache ? previousCache?.knip : undefined;
        if (
          cachedKnip !== undefined &&
          cachedKnip.digest === knipVerdictDigest
        ) {
          return {
            shouldReport: true,
            ...(preflight.daemonSnapshotId !== undefined && {
              snapshotId: preflight.daemonSnapshotId,
            }),
            status: 'ok',
            summary: { checks: cachedKnip.checks },
            value: {
              cacheEntry: cachedKnip,
              checks: cachedKnip.checks,
              findings: [...cachedKnip.findings],
              hit: true,
              sourceIssues: [...cachedKnip.sourceIssues],
            },
          };
        }

        ensureWorkspaceHydrated(session, planData.workspaceContext);
        const [workspaceLookup, workspacePathIndex] = await Promise.all([
          preflight.ensureWorkspaceLookupIndex(),
          preflight.ensureWorkspacePathIndex(),
        ]);
        const localChecks = createCheckCounter();
        const localFindings: SourceFinding[] = [];
        const localIssues: SourceCheckIssue[] = [];
        await addKnipBackedSourceProblems({
          checks: localChecks,
          config,
          findings: localFindings,
          generatedGraph: {
            generatedFiles: planData.generatedFiles,
            generatedKnipConfigs: planData.generatedKnipConfigs,
            generatedKnipDiagnostics: planData.generatedKnipDiagnostics,
          },
          ownerModuleSets: [...planData.ownerModuleSets],
          pathIndex: workspacePathIndex,
          sourceIssues: localIssues,
          workspaceContext: planData.workspaceContext,
          workspaceDependencyDeclarations: [
            ...planData.workspaceDependencyDeclarations,
          ],
          workspaceLookup,
          workspacePackages: [...planData.workspacePackages],
        });
        const isKnipClean =
          localFindings.length === 0 && localIssues.length === 0;
        return {
          shouldReport: !isKnipClean || canCache,
          ...(preflight.daemonSnapshotId !== undefined && {
            snapshotId: preflight.daemonSnapshotId,
          }),
          status: isKnipClean ? 'ok' : 'error',
          summary: isKnipClean ? { checks: localChecks.value } : undefined,
          value: {
            ...(isKnipClean &&
              canCache && {
                cacheEntry: {
                  checks: localChecks.value,
                  digest: knipVerdictDigest,
                  findings: [],
                  sourceIssues: [],
                },
              }),
            checks: localChecks.value,
            findings: localFindings,
            hit: false,
            sourceIssues: localIssues,
          },
        };
      },
      snapshotId: preflight.daemonSnapshotId,
      taskId: SOURCE_KNIP_TASK_ID,
    });
    if (knipOutcome === undefined) return undefined;
    if (knipOutcome.kind === 'skip') {
      if (!isNonNegativeInteger(knipOutcome.summary?.checks)) {
        return undefined;
      }
      knipChecksCount = knipOutcome.summary.checks;
      isKnipHit = true;
    } else {
      knipChecksCount = knipOutcome.value.checks;
      isKnipHit = knipOutcome.value.hit;
      knipFindings = knipOutcome.value.findings;
      knipSourceIssues = knipOutcome.value.sourceIssues;
      nextKnipCache = knipOutcome.value.cacheEntry;
      isKnipReported = knipOutcome.reported;
    }
  }

  const findings: SourceFinding[] = [];
  const sourceIssues: SourceCheckIssue[] = [];
  const checks = createCheckCounter();
  const checkItems = createCheckItemAccumulator(
    () => findings.length + sourceIssues.length,
    () => checks.value,
    { plannedItems: SOURCE_CHECK_ITEM_NAMES, progress: options.progress },
  );

  checkItems.start('source graph routes');
  if (taskAResult === undefined) {
    checks.add(taskASummary!.routes);
  } else {
    findings.push(...taskAResult.routeFindings);
    checks.add(taskAResult.routeChecks);
  }
  checkItems.record('source graph routes', { unit: 'projects' });

  checkItems.start('tsconfig governance');
  if (taskAResult === undefined) {
    checks.add(taskASummary!.tsconfigGovernance);
    currentProfile()?.metric(
      'governance.source.tsconfig-hit',
      ['invocation'],
      'calls',
      1,
    );
  } else {
    findings.push(...taskAResult.tsconfigFindings);
    checks.add(taskAResult.tsconfigChecks);
    if (taskAResult.tsconfigHit) {
      currentProfile()?.metric(
        'governance.source.tsconfig-hit',
        ['invocation'],
        'calls',
        1,
      );
    }
  }
  checkItems.record('tsconfig governance', { unit: 'checks' });

  if (isKnipDisabled) {
    checkItems.skip('knip source usage', 'source.knip is disabled', {
      unit: 'checks',
    });
  } else {
    checkItems.start('knip source usage');
    findings.push(...knipFindings);
    sourceIssues.push(...knipSourceIssues);
    checks.add(knipChecksCount);
    currentProfile()?.metric(
      'governance.source.knip-hit',
      ['invocation'],
      'calls',
      Number(isKnipHit),
    );
    checkItems.record('knip source usage', { unit: 'checks' });
  }

  checkItems.start('source project ownership');
  if (taskAResult === undefined) {
    checks.add(taskASummary!.ownership);
  } else {
    findings.push(...taskAResult.ownershipFindings);
    checks.add(taskAResult.ownershipChecks);
  }
  checkItems.record('source project ownership', { unit: 'checks' });

  checkItems.start('source import authority');
  if (taskAResult === undefined) {
    checks.add(taskASummary!.importAuthority);
    recordSourceWork(
      options,
      taskASummary!.projects,
      taskASummary!.projects,
      taskASummary!.importFiles,
      0,
      0,
    );
  } else {
    findings.push(...taskAResult.importFindings);
    checks.add(taskAResult.importChecks);
    recordSourceWork(
      options,
      taskAResult.projectCount,
      taskAResult.hitCount,
      taskAResult.hitFiles,
      taskAResult.dirtyFiles,
      taskAResult.transferred,
    );
  }
  checkItems.record('source import authority', { unit: 'imports' });

  const isManifestReported =
    manifestOutcome.kind === 'skip' || manifestOutcome.reported;
  const isAllBatchReported =
    taskAResult === undefined || taskAResult.batchReported;
  const hasAnyExecution =
    taskAResult !== undefined || (!isKnipDisabled && !isKnipHit);
  if (
    canCache &&
    hasAnyExecution &&
    isManifestReported &&
    isAllBatchReported &&
    isKnipReported &&
    findings.length === 0 &&
    sourceIssues.length === 0
  ) {
    const nextCache: SourceVerdictCacheData = {
      importAuthority:
        taskAResult === undefined
          ? { ...previousCache?.importAuthority }
          : taskAResult.nextImportAuthority,
      ...(nextKnipCache !== undefined && { knip: nextKnipCache }),
      ownership: { ...previousCache?.ownership },
      ...((taskAResult?.nextTsconfigGovernance ??
        previousCache?.tsconfigGovernance) !== undefined && {
        tsconfigGovernance:
          taskAResult?.nextTsconfigGovernance ??
          previousCache?.tsconfigGovernance,
      }),
    };
    await writeVerdictCache(verdictScope, 'source', nextCache);
  }

  return isFinishSourceCheck({
    checkItems,
    checks,
    config,
    findings,
    options,
    preflight,
    projectCount:
      taskAResult === undefined
        ? taskASummary!.projects
        : taskAResult.projectCount,
    readView,
    sourceIssues,
  });
}
