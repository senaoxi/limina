import { PathBindingReplay } from '#utils/path-binding';
import ts from 'typescript';
import {
  type AnalysisObserver,
  currentProfile,
} from '../../application/analysis/observability';
import type { NativeEvidenceFailure } from '../../domain/analysis/native-evidence';
import { recordBatchProgram } from '../analysis-cache/batch-observation';
import { DirectoryChildrenReplay } from '../analysis-cache/negative-probe';
import { observeWork, profileContextScope } from '../analysis-profile';
import { traceProgramCreation } from '../incremental-program';
import { measureBoundedProgram } from './metrics';
import { isStockTypeScriptSys } from './native-host-inputs';
import type { NativeProgramObservationOptions } from './native-observation-adapter';
import { initializeNativeCompiler } from './native-observation-failure';
import {
  nativeObservedProgram,
  type NativeObservedProgram,
} from './native-program-api';
import type { NativeProgramFrontier } from './native-program-frontier';
import {
  createNativeProgramHost,
  type NativeProgramHost,
  nativeProgramSourceConfig,
} from './native-program-host';
import { collectNativeProgramInventory } from './native-program-inventory';
import { NativeProgramLoads } from './native-program-loads';
import {
  type NativeModuleObservation,
  NativeProgramRequests,
} from './native-program-requests';
import { assertNativeObservationInputs } from './native-program-validity';
import type { ProgramBudget } from './program-budget';
export function createBoundedProgramClosure(
  options: NativeProgramObservationOptions & {
    observationRootNames: readonly string[];
  },
  compiler: typeof ts,
  frontier: NativeProgramFrontier,
  budget: ProgramBudget,
): {
  program: NativeObservedProgram;
  host: NativeProgramHost;
  modules: readonly NativeModuleObservation[];
  requests: NativeProgramRequests;
  loads: NativeProgramLoads;
  configReads: string[];
  failures: NativeEvidenceFailure[];
} {
  const { project, context, observationRootNames } = options;
  const observer = currentProfile();
  observer?.runtime({ typescript: compiler.version });
  const scope =
    observer === undefined
      ? undefined
      : nativeProgramProfileScope(observer, options);
  let pass = 0;
  const configReads: string[] = [];
  const failures: NativeEvidenceFailure[] = [];
  const loads = new NativeProgramLoads({
    project,
    observationRootNames,
    compiler,
    frontier,
    failures: { contextId: context.id, failures },
    skipBuiltInLibraries:
      options.profileRole !== 'type-evidence' ||
      project.declarationContextValidation !== undefined,
  });
  let requests: NativeProgramRequests;
  let program: NativeObservedProgram;
  let host: NativeProgramHost;
  let modules: readonly NativeModuleObservation[];
  let isRepeat: boolean;
  const canUsePassReplay = compiler === ts && isStockTypeScriptSys();
  do {
    const passNumber = ++pass;
    const passInput = {
      options,
      compiler,
      frontier,
      budget,
      observer,
      scope,
      loads,
      configReads,
      failures,
      passNumber,
    };
    const passResult = canUsePassReplay
      ? new DirectoryChildrenReplay().run(() =>
          new PathBindingReplay({
            reuseLeafBindings: true,
            reuseAbsentListings: true,
          }).run(() => runBoundedProgramPass(passInput)),
        )
      : runBoundedProgramPass(passInput);
    ({ program, host, modules, requests, isRepeat } = passResult);
    assertNativeObservationInputs(options, compiler);
  } while (isRepeat);
  loads.observeTargets(
    program,
    requests.entries.flatMap(({ resolution }) =>
      resolution.target === null ? [] : [resolution.target.lexicalPath],
    ),
  );
  return { program, host, modules, requests, loads, configReads, failures };
}

function runBoundedProgramPass(input: {
  options: NativeProgramObservationOptions & {
    observationRootNames: readonly string[];
  };
  compiler: typeof ts;
  frontier: NativeProgramFrontier;
  budget: ProgramBudget;
  observer: AnalysisObserver | undefined;
  scope: ReturnType<typeof nativeProgramProfileScope> | undefined;
  loads: NativeProgramLoads;
  configReads: string[];
  failures: NativeEvidenceFailure[];
  passNumber: number;
}): {
  program: NativeObservedProgram;
  host: NativeProgramHost;
  modules: readonly NativeModuleObservation[];
  requests: NativeProgramRequests;
  isRepeat: boolean;
} {
  const {
    options,
    compiler,
    frontier,
    budget,
    observer,
    scope,
    loads,
    configReads,
    failures,
    passNumber,
  } = input;
  const { project, context, observationRootNames } = options;
  const revision = loads.revision;
  const requests = new NativeProgramRequests(context, frontier.identities);
  loads.paths.clear();
  const host = createNativeProgramHost({
    project,
    compiler,
    queries: options.queries,
    frontier,
    loads,
    configReads,
    requests,
    contextId: context.id,
    failures,
    budget,
    collectSyntaxParents: options.collectSyntaxParents,
    syntaxFiles: options.syntaxFiles,
  });
  const create = () =>
    traceProgramCreation(
      () => ({
        category: 'native',
        config: nativeProgramSourceConfig(project),
        role: nativeProgramRole(options),
        pass: passNumber,
        roots: observationRootNames,
      }),
      () =>
        initializeNativeCompiler(() =>
          compiler.createProgram({
            rootNames: [...observationRootNames],
            options: project.options,
            projectReferences: project.projectReferences,
            host,
          }),
        ),
    );
  recordBatchProgram();
  const rawProgram = measureBoundedProgram(
    observer === undefined
      ? create
      : () =>
          observeWork(
            observer,
            'native-program-create',
            create,
            scope,
            passNumber,
            'computed',
          ),
    options.metrics,
  );
  if (observer !== undefined && scope !== undefined) {
    observer.metric(
      'program-roots',
      scope,
      'items',
      rawProgram.getRootFileNames().length,
    );
    observer.metric(
      'program-source-files',
      scope,
      'items',
      rawProgram.getSourceFiles().length,
    );
  }
  const program = nativeObservedProgram(
    rawProgram,
    compiler,
    requests.optionsBySource,
  );
  const modules = collectNativeProgramInventory({
    program,
    compiler,
    requests,
    frontier,
  });
  // A newly discovered import can change physical loading. Register it in
  // the same convergence protocol as resolver callbacks, before freezing.
  registerInventoryLoads(loads, modules, program);
  // TS 6 can use built-in libraries without invoking resolveLibrary. These
  // are actual Compiler inventory targets, not filesystem pre-scan grants.
  for (const { request, resolution } of requests.entries)
    if (request.channel === 'library')
      loads.grantLibrary(
        resolution.target?.lexicalPath,
        resolution.externalLibrary === true,
      );
  const isRepeat = loads.finishPass(rawProgram, revision);
  return { program, host, modules, requests, isRepeat };
}

function nativeProgramRole({
  project,
  profileRole,
}: NativeProgramObservationOptions) {
  if (project.declarationContextValidation) return 'declaration-candidate';
  if (profileRole) return profileRole;
  return project.analysisBinding?.checker.endsWith(':output')
    ? 'output-projection'
    : (project.analysisBinding?.phase ?? 'dependency');
}

function nativeProgramProfileScope(
  observer: AnalysisObserver,
  options: NativeProgramObservationOptions,
) {
  const { project, context } = options;
  return profileContextScope(observer, {
    instance: context,
    configPath: nativeProgramSourceConfig(project),
    checker: project.analysisBinding?.checker.replace(/:output$/u, '') ?? 'tsc',
    provider: 'typescript',
    role: nativeProgramRole(options),
  });
}

function registerInventoryLoads(
  loads: NativeProgramLoads,
  modules: readonly NativeModuleObservation[],
  program: NativeObservedProgram,
): void {
  for (const observation of modules)
    registerInventoryLoad(loads, observation, program);
}
function registerInventoryLoad(
  loads: NativeProgramLoads,
  observation: NativeModuleObservation,
  program: NativeObservedProgram,
): void {
  const options = program.getCompilerOptionsForFile(observation.source);
  if (
    options !== undefined &&
    observation.role === 'import' &&
    !options.noResolve
  )
    loads.resolved(moduleTarget(observation));
}
function moduleTarget(
  observation: NativeModuleObservation,
): string | undefined {
  return observation.raw?.resolvedModule?.resolvedFileName;
}
