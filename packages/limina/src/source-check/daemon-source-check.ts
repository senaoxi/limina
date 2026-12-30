import { isSourceKnipEnabled, type ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { normalizeAbsolutePath } from '#utils/path';
import { randomUUID } from 'node:crypto';
import { currentClientGovernanceCollector } from '../application/analysis/daemon-governance-profile';
import { currentIncrementalTrace } from '../application/analysis/incremental-trace';
import { currentProfile } from '../application/analysis/observability';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import type { ValidatedWorkspaceContext } from '../core/workspace/validated-context';
import type {
  SourceFactsPage,
  SourceImportPolicyData,
  SourceKnipPackageFilesBatchData,
  SourceKnipPackagesData,
  SourceProjectsManifestData,
  SourceRoutesData,
} from '../daemon/protocol';
import {
  createInteractiveLivePhaseTracker,
  type LivePhaseTracker,
} from '../execution/progress';
import {
  createCheckCounter,
  createCheckItemAccumulator,
} from '../execution/stats';
import { hashGovernanceInput } from '../governance/digests';
import { sourcePolicyVersion } from '../governance/source-inputs';
import { sourcePageSize } from '../governance/subscriptions';
import {
  canUseVerdictCache,
  readVerdictCache,
  type SourceVerdictCacheData,
  type VerdictCacheScope,
  writeVerdictCache,
} from '../governance/verdict-cache';
import { reportCommandResult, SourceLogger } from '../logger';
import {
  type CallbackWork,
  currentDaemonSession,
  evaluateGovernanceRule,
  type GovernanceDelivery,
  isKnipPackagesReported,
  readGovernanceData,
  type RequestGovernanceRule,
  withGovernanceRequests,
} from '../preflight/daemon-bridge';
import type { CaptureTaskReadView } from '../preflight/task-read-view';
import { createSourceDiagnosticFinding } from './finding-utilities';
import type { SourceFinding } from './findings';
import { findWorkspaceRootPackage } from './import-authorization-resolution';
import { projectDenySelection } from './import-evidence';
import {
  executeKnipPackagePlans,
  prepareKnipPackagePlans,
  recordKnipWorkMetrics,
  validateKnipPlanConfig,
} from './knip/source-validation';
import type { OwnerSourceModuleSet } from './knip/unused';
import {
  compileSourcePolicy,
  evaluateSourceProjectImports,
  precheckKnipDependency,
  recordSourceWork,
  traceSourceImportFiles,
} from './phases';
import {
  addProjectOwnerProblems,
  type ProjectOwnerFacts,
} from './project-owner-findings';
import type { SourceCheckIssue } from './report';
import { isFinishSourceCheck } from './result-reporting';
import {
  type RunSourceCheckImplOptions,
  SOURCE_CHECK_ITEM_NAMES,
} from './runner-types';
import type { SourceImportOptions } from './source-import-validation';
import { addTsconfigScopeFindings } from './tsconfig-governance-collection';
import type { TsconfigScopeFacts } from './tsconfig-governance-types';

function sourcePhase(config: ResolvedLiminaConfig) {
  return {
    config,
    checks: createCheckCounter(),
    findings: [] as SourceFinding[],
    // An execute delivery can still reuse the local verdict for its subject.
    isCacheHit: false,
    reused: true,
    durationMs: 0,
  };
}

type SourcePhase = ReturnType<typeof sourcePhase>;

// A window limits in-flight IPC and preserves input order for diagnostics.
// Every item still has its own request ID, result and receipt.
function* pages<T>(items: readonly T[]) {
  for (let offset = 0; offset < items.length; offset += sourcePageSize)
    yield items.slice(offset, offset + sourcePageSize);
}

export async function isRunDaemonSourceCheck(
  config: ResolvedLiminaConfig,
  options: RunSourceCheckImplOptions,
  capture?: CaptureTaskReadView,
): Promise<boolean | undefined> {
  const preflight = options.preflight;
  const session = currentDaemonSession();
  if (
    !preflight ||
    !session ||
    session.client.isClosed ||
    session.config.configPath !== config.configPath ||
    preflight.isUsingCustomProviders ||
    options.knipRunner !== undefined ||
    (options.providers !== undefined &&
      options.providers !== preflight.providers)
  )
    return undefined;

  precheckKnipDependency(config, options);
  const live = createInteractiveLivePhaseTracker(options.progress, [
    'prepare source check inputs',
    ...SOURCE_CHECK_ITEM_NAMES,
  ]);
  const isKnipEnabled = isSourceKnipEnabled(config);
  if (!isKnipEnabled) {
    currentClientGovernanceCollector()?.recordKnipDisabled();
    live?.skip('knip source usage', 'source.knip is disabled');
  }
  const runDaemonSource = async (
    liveTracker: LivePhaseTracker | undefined,
    requestGovernanceRule: RequestGovernanceRule,
  ): Promise<boolean | undefined> => {
    const readView = capture?.(preflight);
    const canCache = canUseVerdictCache({
      config,
      force: preflight.isForcedAnalysis || session.force,
    });
    const verdictScope: VerdictCacheScope = {
      pending: session.completion?.verdicts,
      config,
      enabled: canCache,
      namespace: preflight.artifactNamespace,
      assertCurrent: () => readView?.assertCurrent(),
    };
    const previous = canCache
      ? readVerdictCache<SourceVerdictCacheData>(verdictScope, 'source')
      : undefined;
    const binding = {
      checkId: randomUUID(),
      snapshotId: preflight.daemonSnapshotId,
    };
    const preparing = performance.now();
    liveTracker?.start('prepare source check inputs');
    const manifest = await readGovernanceData<SourceProjectsManifestData>({
      ...binding,
      cache: canCache,
      kind: 'source-projects-manifest',
    });
    if (!manifest) return undefined;
    const { projects, graphVersion } = manifest;
    const request = {
      ...binding,
      cache: canCache,
      graphVersion,
      taskId: 'source:check',
    } as const;
    const routes = sourcePhase(config);
    const tsconfig = sourcePhase(config);
    const ownership = sourcePhase(config);
    const imports = sourcePhase(config);
    const knip = sourcePhase(config);
    const sourceIssues: SourceCheckIssue[] = [];
    const next: SourceVerdictCacheData = { importAuthority: {}, ownership: {} };
    const scopeResults: NonNullable<
      SourceVerdictCacheData['tsconfigGovernance']
    > = {};
    let areAllAccepted = true;
    const reports: (() => Promise<boolean>)[] = [];
    const flush = async () => {
      const results = await Promise.all(
        reports.splice(0).map((report) => report()),
      );
      if (results.includes(false)) areAllAccepted = false;
    };
    function evaluate<T>(
      phase: SourcePhase,
      delivery: GovernanceDelivery<T>,
      run: (data: T, work?: CallbackWork) => void | number,
      warnings?: readonly string[],
    ): number {
      if (delivery.kind === 'skip') {
        phase.checks.add(delivery.summary.checks);
        return delivery.summary.checks;
      }
      phase.reused = false;
      const before = phase.checks.value;
      const initial = phase.findings.length;
      const importFiles = evaluateGovernanceRule(delivery, run);
      const checks = phase.checks.value - before;
      const isPassed = phase.findings.length === initial;
      reports.push(() =>
        delivery.report({
          status: isPassed ? 'ok' : 'error',
          summary: isPassed
            ? {
                checks,
                ...(warnings?.length && { warnings }),
                ...(typeof importFiles === 'number' && {
                  counts: { importFiles },
                }),
              }
            : undefined,
        }),
      );
      return checks;
    }

    // In non-TTY mode, buffer progress until all deliveries belong to a current
    // read view so a disconnect fallback never emits duplicate stream lines.
    // Interactive TTY streams phases live and resets children on fallback.
    let started = performance.now();
    const preparationMs = started - preparing;
    liveTracker?.finish('prepare source check inputs', true, {
      durationMs: preparationMs,
    });
    const finishPhase = (
      phase: SourcePhase,
      name: (typeof SOURCE_CHECK_ITEM_NAMES)[number],
      extraIssues = 0,
    ) => {
      const now = performance.now();
      phase.durationMs = now - started;
      started = now;
      liveTracker?.finish(
        name,
        phase.findings.length === 0 && extraIssues === 0,
        phase,
      );
    };
    liveTracker?.start('source graph routes');
    const route = await requestGovernanceRule<SourceRoutesData>({
      ...request,
      subtaskId: 'source:routes',
    });
    if (!route) return undefined;
    evaluate(routes, route, (data) => {
      routes.checks.add(data.projectCount);
      for (const diagnostic of data.diagnostics) {
        routes.findings.push(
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
      }
    });
    await flush();
    routes.isCacheHit = route.kind === 'skip';
    finishPhase(routes, 'source graph routes');

    liveTracker?.start('tsconfig governance');
    tsconfig.isCacheHit = manifest.configPaths.length > 0;
    for (const page of pages(manifest.configPaths)) {
      const scopes = await Promise.all(
        page.map((target) =>
          requestGovernanceRule<TsconfigScopeFacts>({
            ...request,
            subtaskId: 'source:tsconfig-scope',
            target,
          }),
        ),
      );
      for (const [index, scope] of scopes.entries()) {
        if (!scope) return undefined;
        const before = tsconfig.findings.length;
        const cached = previous?.tsconfigGovernance?.[page[index]!];
        const checks = evaluate(tsconfig, scope, (data, work) => {
          if (cached?.digest === scope.dataVersion) {
            if (work) work.outcome = 'local-reuse';
            tsconfig.checks.add(cached.checks);
          } else {
            tsconfig.isCacheHit = false;
            addTsconfigScopeFindings({ ...tsconfig, scope: data });
          }
        });
        if (before === tsconfig.findings.length)
          scopeResults[page[index]!] = {
            checks,
            digest: scope.dataVersion,
            findings: [],
          };
      }
      await flush();
    }
    finishPhase(tsconfig, 'tsconfig governance');

    liveTracker?.start('source project ownership');
    ownership.isCacheHit = projects.length > 0;
    for (const page of pages(projects)) {
      const owners = await Promise.all(
        page.map(({ target }) =>
          requestGovernanceRule<readonly ProjectOwnerFacts[]>({
            ...request,
            subtaskId: 'source:project-ownership',
            target,
          }),
        ),
      );
      for (const [index, delivery] of owners.entries()) {
        if (!delivery) return undefined;
        const before = ownership.findings.length;
        const cached = previous?.ownership[page[index]!.configPath];
        const count = evaluate(ownership, delivery, (data, work) => {
          if (cached?.digest === delivery.dataVersion) {
            if (work) work.outcome = 'local-reuse';
            ownership.checks.add(cached.checks);
          } else {
            ownership.isCacheHit = false;
            addProjectOwnerProblems({ ...ownership, owners: data });
          }
        });
        if (before === ownership.findings.length)
          next.ownership[page[index]!.configPath] = {
            checks: count,
            digest: delivery.dataVersion,
            findings: [],
          };
      }
      await flush();
    }

    finishPhase(ownership, 'source project ownership');
    liveTracker?.start('source import authority');
    let isHydrated = binding.snapshotId !== undefined;
    const workspace = async (context: ValidatedWorkspaceContext) => {
      if (!isHydrated) {
        preflight.providers.workspace.hydrateValidatedContext(
          session.rehydrateValidatedWorkspace(context),
        );
        isHydrated = true;
      }
      const [workspaceLookup, pathIndex] = await Promise.all([
        preflight.ensureWorkspaceLookupIndex(),
        preflight.ensureWorkspacePathIndex(),
      ]);
      return { workspaceLookup, pathIndex };
    };
    const clientPolicy = sourcePolicyVersion(config);
    const policy = await requestGovernanceRule<SourceImportPolicyData>({
      policyDigest: clientPolicy,
      ...request,
      subtaskId: 'source:import-policy',
    });
    if (!policy) return undefined;
    const policyWarnings: string[] = [];
    const compile = (data: SourceImportPolicyData, shouldValidate: boolean) =>
      compileSourcePolicy({
        ...imports,
        packageOwners: data.packageOwners,
        projectPathAliases: data.pathAliases,
        projectPaths: projects.map((project) => project.configPath),
        solutionConfigPaths: new Set(data.solutionConfigPaths),
        sourceConfigPaths: data.sourceConfigPaths,
        validate: shouldValidate,
        warn: (message) => {
          policyWarnings.push(message);
        },
      });
    let compiled: ReturnType<typeof compile> | undefined;
    evaluate(
      imports,
      policy,
      (data) => {
        compiled = compile(data, true);
      },
      policyWarnings,
    );
    await flush();

    let base: SourceImportOptions | undefined;
    const currentRules = compiled?.sourceRules;
    const otherPolicy = sourcePolicyVersion(config, null);
    const selectionDigest = (
      project: (typeof projects)[number],
      rules: SourceImportOptions['sourceRules'],
    ) =>
      hashGovernanceInput([
        project.policyDigest,
        otherPolicy,
        projectDenySelection(rules, project.resolverConfigPath),
      ]);
    let hitCount = 0;
    const files = { hit: 0, dirty: 0 };
    let transferred = 0;
    if (projects.length > 0) {
      const prepared = await readGovernanceData<SourceFactsPage>({
        ...binding,
        graphVersion,
        kind: 'source-project-facts',
        includeImports: false,
        targets: projects.map((project) => project.target),
      });
      if (!prepared) return undefined;
    }
    for (const page of pages(projects)) {
      const decisions = await Promise.all(
        page.map(({ target }) =>
          requestGovernanceRule<void>({
            ...request,
            subtaskId: 'source:import-authority',
            policyDigest: clientPolicy,
            target,
          }),
        ),
      );
      if (decisions.includes(undefined)) return undefined;
      // A daemon rebinding can evict the in-memory decision. Compare the
      // validated project and effective deny selection before requesting imports.
      const candidates = page.map((project, index) => {
        const delivery = decisions[index]!;
        const earlier = previous?.importAuthority[project.configPath];
        const digest = hashGovernanceInput([
          project.policyDigest,
          clientPolicy,
        ]);
        const selection =
          currentRules && selectionDigest(project, currentRules);
        const cached =
          !earlier?.partial &&
          earlier?.factsDigest === delivery.dataVersion &&
          (earlier.digest === digest ||
            (selection && earlier.selection === selection))
            ? earlier
            : undefined;
        return { project, delivery, earlier, cached, digest, selection };
      });
      const targets = candidates
        .filter(
          ({ delivery, cached }) => delivery.kind === 'execute' && !cached,
        )
        .map(({ project }) => project.target);
      const facts =
        targets.length > 0
          ? await readGovernanceData<SourceFactsPage>({
              ...binding,
              graphVersion,
              kind: 'source-project-facts',
              includeImports: true,
              targets,
            })
          : undefined;
      if (!facts && targets.length > 0) return undefined;
      if (facts && !base) {
        const data =
          policy.kind === 'execute'
            ? policy.payload
            : await readGovernanceData<SourceImportPolicyData>({
                ...binding,
                graphVersion,
                kind: 'source-import-policy',
              });
        if (!data) return undefined;
        const packages = [...data.workspacePackages];
        base = {
          checks: imports.checks,
          config,
          findings: imports.findings,
          ...(compiled ?? compile(data, false)),
          packages,
          rootPackage: findWorkspaceRootPackage({ config, packages }),
          ...(await workspace(data.workspaceContext)),
        };
      }
      const rows = new Map(facts?.rows.map((row) => [row.target, row]));
      for (const {
        project,
        delivery,
        earlier,
        cached,
        digest,
        selection,
      } of candidates) {
        const { configPath, target } = project;
        if (delivery.kind === 'skip') {
          hitCount++;
          files.hit += delivery.summary.counts!.importFiles!;
          imports.checks.add(delivery.summary.checks);
          if (cached) {
            traceSourceImportFiles(
              configPath,
              cached.files,
              delivery.requestId,
            );
            next.importAuthority[configPath] = cached;
          }
          continue;
        }
        if (cached) {
          const total = Object.keys(cached.files).length;
          hitCount++;
          files.hit += total;
          evaluate(imports, delivery, (_, work) => {
            if (work) {
              work.outcome = 'local-reuse';
              work.hitFiles = total;
              work.dirtyFiles = 0;
              traceSourceImportFiles(
                configPath,
                cached.files,
                delivery.requestId,
              );
            }
            imports.checks.add(cached.checks);
            return total;
          });
          next.importAuthority[configPath] =
            cached.digest === digest
              ? cached
              : { ...cached, digest, selection };
          continue;
        }
        const row = rows.get(target);
        const projectBase = base;
        if (!projectBase || !row || row.factsDigest !== delivery.dataVersion)
          return undefined;
        transferred++;
        const entries = next.importAuthority;
        evaluate(imports, delivery, (_, work) => {
          const result = evaluateSourceProjectImports({
            base: projectBase,
            cached: earlier,
            checkerNames: project.checkerNames,
            configPath,
            digest: canCache ? digest : undefined,
            factsDigest: row.factsDigest,
            imports: row.imports,
            request: delivery.requestId,
            resolverConfigPath: project.resolverConfigPath,
          });
          if (work) {
            work.outcome = 'import-files';
            work.hitFiles = result.hitFiles;
            work.dirtyFiles = result.dirtyFiles;
          }
          files.hit += result.hitFiles;
          files.dirty += result.dirtyFiles;
          if (result.cacheEntry)
            entries[configPath] = result.cacheEntry.partial
              ? result.cacheEntry
              : {
                  ...result.cacheEntry,
                  selection:
                    selection ??
                    selectionDigest(project, projectBase.sourceRules),
                };
          return result.hitFiles + result.dirtyFiles;
        });
      }
      await flush();
    }

    imports.isCacheHit = policy.kind === 'skip' && hitCount === projects.length;
    finishPhase(imports, 'source import authority');
    if (isKnipEnabled) {
      liveTracker?.start('knip source usage');
      const packagesData = await readGovernanceData<SourceKnipPackagesData>({
        ...binding,
        cache: canCache,
        graphVersion,
        kind: 'source-knip-packages',
      });
      if (!packagesData) return undefined;
      const workspacePackages = [...packagesData.workspacePackages];
      const { workspaceContext } = packagesData;
      const { pathIndex } = await workspace(workspaceContext);
      const pendingByDirectory = new Map(
        packagesData.pendingPackages.map((item) => [
          normalizeAbsolutePath(item.packageDirectory),
          item,
        ]),
      );
      const collector = currentClientGovernanceCollector();
      let knipClientEvalUs = 0;
      const knipPlanStarted = collector?.now();
      const planConfig = validateKnipPlanConfig(
        {
          checks: knip.checks,
          config,
          findings: knip.findings,
          workspaceContext,
        },
        packagesData.generatedKnipDiagnostics,
      );
      if (collector !== undefined && knipPlanStarted !== undefined) {
        knipClientEvalUs += Math.max(0, collector.now() - knipPlanStarted);
      }
      const rootDirectory = normalizeAbsolutePath(
        config.governanceRoot.rootDir,
      );
      const fetchDirectories = new Set(
        planConfig ? pendingByDirectory.keys() : [],
      );
      if (packagesData.rootHasSourceModules && fetchDirectories.size > 0)
        fetchDirectories.add(rootDirectory);
      // Empty and ignored owners still need file-policy validation. Fetch
      // their membership without scheduling another Knip process.
      const workspaceConfigs = planConfig?.knipWorkspaceConfigs.values() ?? [];
      for (const record of workspaceConfigs) {
        if (
          (record.entry !== undefined || record.ignoreFiles !== undefined) &&
          packagesData.unselectedPackageDirectories.has(record.owner.directory)
        )
          fetchDirectories.add(record.owner.directory);
      }
      const ownerModuleSets: OwnerSourceModuleSet[] = [];
      const generatedFiles = new Map<string, string>();
      const generatedKnipConfigs: GeneratedTsconfigGraphResult['generatedKnipConfigs'] =
        [];
      let fetchedPackages = 0;
      const directoriesToFetch = [...fetchDirectories];
      for (
        let offset = 0;
        offset < directoriesToFetch.length;
        offset += sourcePageSize
      ) {
        const batchDirectories = directoriesToFetch.slice(
          offset,
          offset + sourcePageSize,
        );
        const batch = await readGovernanceData<SourceKnipPackageFilesBatchData>(
          {
            ...binding,
            graphVersion,
            kind: 'source-knip-package-files-batch',
            packageDirectories: batchDirectories,
          },
        );
        if (!batch || batch.packages.length !== batchDirectories.length) {
          return undefined;
        }
        for (const packageFiles of batch.packages) {
          fetchedPackages++;
          if (packageFiles.ownerModuleSet !== undefined) {
            ownerModuleSets.push(packageFiles.ownerModuleSet);
          }
          if (packageFiles.generatedKnipConfig !== undefined) {
            generatedKnipConfigs.push(packageFiles.generatedKnipConfig);
          }
          for (const [file, content] of packageFiles.generatedFiles) {
            generatedFiles.set(file, content);
          }
        }
      }
      currentProfile()?.metric(
        'governance.source.knip.members-transferred',
        ['invocation'],
        'items',
        fetchedPackages,
      );
      const knipPrepareStarted = collector?.now();
      const plans = prepareKnipPackagePlans({
        checks: knip.checks,
        config,
        enabled: false,
        findings: knip.findings,
        generatedGraph: {
          generatedFiles,
          generatedKnipConfigs,
          generatedKnipDiagnostics: packagesData.generatedKnipDiagnostics,
        },
        ownerModuleSets,
        selection: {
          planConfig,
          pending: new Set(pendingByDirectory.keys()),
          fetched: fetchDirectories,
        },
        workspaceContext,
        workspaceDependencyDeclarations: [
          ...packagesData.workspaceDependencyDeclarations,
        ],
        workspacePackages,
      });
      if (collector !== undefined && knipPrepareStarted !== undefined) {
        knipClientEvalUs += Math.max(0, collector.now() - knipPrepareStarted);
      }
      if (knip.findings.length === 0) {
        if (packagesData.hasCacheDependencies && session.completion)
          session.completion.requiresKnipValidation = true;
        knip.checks.add(packagesData.reusedChecks);
        const knipExecStarted = collector?.now();
        const outcomes = await executeKnipPackagePlans({
          assertCurrent: () => readView?.assertCurrent(),
          cachePolicyForPlan: (plan) => {
            if (!canCache || !plan.cacheEnabled) return 'clear';
            const pending = pendingByDirectory.get(
              normalizeAbsolutePath(plan.directory),
            );
            return pending?.clearKnipCache === false ? 'reuse' : 'refresh';
          },
          config,
          namespace: preflight.artifactNamespace,
          pathIndex,
          plans,
          workspaceContext,
          workspacePackages,
        });
        if (collector !== undefined && knipExecStarted !== undefined) {
          knipClientEvalUs += Math.max(0, collector.now() - knipExecStarted);
        }
        const completed: { checks: number; packageDirectory: string }[] = [];
        const cacheRefreshed: string[] = [];
        let failedPackages = 0;
        for (const outcome of outcomes) {
          knip.checks.add(outcome.checks);
          if (outcome.issues.length > 0) {
            failedPackages += 1;
            sourceIssues.push(...outcome.issues);
          } else if (outcome.cacheEnabled) {
            completed.push({
              checks: outcome.checks,
              packageDirectory: outcome.directory,
            });
          }
          if (outcome.cacheRefreshed) {
            cacheRefreshed.push(outcome.directory);
          }
        }
        collector?.recordKnipSummary({
          totalTargets: packagesData.totalTargets,
          reusedPackages: packagesData.reusedPackages,
          executedPackages: outcomes.length,
          failedPackages,
          clientEvalUs: knipClientEvalUs,
          details: outcomes.map((outcome) => ({
            directory: outcome.directory,
            outcome: outcome.issues.length > 0 ? 'failed' : 'executed',
            durationUs: outcome.durationUs ?? 0,
          })),
        });
        recordKnipWorkMetrics({
          executed: outcomes.length,
          reused: packagesData.reusedPackages,
          total: packagesData.totalTargets,
        });
        knip.reused = outcomes.length === 0;
        knip.isCacheHit =
          knip.reused &&
          packagesData.reusedPackages > 0 &&
          packagesData.reusedPackages === packagesData.totalTargets;
        if (canCache && (completed.length > 0 || cacheRefreshed.length > 0)) {
          const isAccepted = await isKnipPackagesReported({
            ...binding,
            cacheRefreshed,
            completed,
            graphVersion,
          });
          areAllAccepted &&= isAccepted;
        }
      } else {
        collector?.recordKnipSummary({
          totalTargets: packagesData.totalTargets,
          reusedPackages: packagesData.reusedPackages,
          executedPackages: 0,
          failedPackages: 0,
          clientEvalUs: knipClientEvalUs,
        });
        knip.reused = false;
      }
      finishPhase(knip, 'knip source usage', sourceIssues.length);
    }

    readView?.assertCurrent();
    const warnings =
      policy.kind === 'skip' ? (policy.summary.warnings ?? []) : policyWarnings;
    for (const warning of warnings)
      reportCommandResult(() => SourceLogger.warn(warning));
    const findings: SourceFinding[] = [];
    const checks = createCheckCounter();
    const issues: SourceCheckIssue[] = [];
    const checkItems = createCheckItemAccumulator(
      () => findings.length + issues.length,
      () => checks.value,
      {
        plannedItems: SOURCE_CHECK_ITEM_NAMES,
        progress: liveTracker === undefined ? options.progress : undefined,
      },
    );
    checkItems.recordPhase({
      itemKind: 'phase',
      name: 'prepare source check inputs',
      durationMs: preparationMs,
      status: 'passed',
    });
    function record(
      phase: SourcePhase,
      name: (typeof SOURCE_CHECK_ITEM_NAMES)[number],
      unit: 'checks' | 'projects' | 'imports',
    ) {
      checkItems.start(name);
      findings.push(...phase.findings);
      if (phase === knip) issues.push(...sourceIssues);
      checks.add(phase.checks.value);
      checkItems.record(name, {
        isCacheHit: phase.isCacheHit,
        durationMs: phase.durationMs,
        unit,
      });
    }
    record(routes, 'source graph routes', 'projects');
    record(tsconfig, 'tsconfig governance', 'checks');
    if (tsconfig.reused)
      currentProfile()?.metric(
        'governance.source.tsconfig-hit',
        ['invocation'],
        'calls',
        1,
      );
    if (isKnipEnabled) {
      record(knip, 'knip source usage', 'checks');
    } else {
      checkItems.skip('knip source usage', 'source.knip is disabled', {
        unit: 'checks',
      });
    }
    record(ownership, 'source project ownership', 'checks');
    record(imports, 'source import authority', 'imports');
    recordSourceWork(
      options,
      projects.length,
      hitCount,
      files.hit,
      files.dirty,
      transferred,
    );

    if (
      canCache &&
      areAllAccepted &&
      [routes, tsconfig, ownership, imports].some((phase) => !phase.reused)
    ) {
      await writeVerdictCache(verdictScope, 'source', {
        ...next,
        tsconfigGovernance: scopeResults,
      });
    }
    return isFinishSourceCheck({
      checkItems,
      checks,
      config,
      findings,
      options,
      preflight,
      projectCount: projects.length,
      readView,
      sourceIssues: issues,
    });
  };

  try {
    const result = await withGovernanceRequests((request) =>
      runDaemonSource(live, request),
    );
    if (result === undefined) {
      currentClientGovernanceCollector()?.recordDomainFallback(
        'source',
        'unavailable',
      );
      currentIncrementalTrace()?.emit({
        kind: 'client-fallback',
        domain: 'source',
        reason: 'unavailable',
      });
      live?.reset();
    }
    return result;
  } catch (error) {
    live?.failActive();
    throw error;
  }
}
