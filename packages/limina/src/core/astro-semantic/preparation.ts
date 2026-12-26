import type { AstroSemanticProject } from '#checkers';
import { normalizeAbsolutePath } from '#utils/path';
import type ts from 'typescript';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import { frameworkCompilationObligation } from '../framework-semantic/compilation-obligation';
import type {
  FrameworkSemanticDependencyPreparation,
  FrameworkSemanticUnmappedGeneratedDependency,
  PreparedDependencyFact,
} from '../framework-semantic/contracts';
import { createGeneratedImportCollector } from '../framework-semantic/generated-dependencies';
import {
  createPreparationFailure as createFailure,
  mergePreparedDirectSourceRecords,
  mergePreparedRuntimeFacts,
  prepareResolvedFrameworkCandidates,
} from '../framework-semantic/prepared-dependency';
import { requiresReferenceStructure } from '../framework-semantic/prepared-type-evidence';
import { collectGeneratedRuntimeFacts } from '../framework-semantic/runtime-dependencies';
import {
  collectFrameworkSupportContributions,
  type SupportContributionObserver,
} from '../framework-semantic/support-contributions';
import { strictBackprojectVolarDependency } from '../framework-semantic/volar-backprojection';
import {
  createLineStartsGetter,
  type ImportRecord,
} from '../import-analysis/records';
import {
  type ManagedOutputDeclarationLookup,
  managedOutputLookupIdentity,
} from '../import-graph/managed-output-provider';
import type { WorkspaceSourceBoundary } from '../typescript-semantic';
import {
  type AstroPreparedEntry,
  type AstroPreparedFileBase,
  type AstroProjectSupportSnapshot,
  replayAstroSupportContributions,
} from './cache';
import type {
  AstroSemanticContext,
  AstroSemanticContextManager,
  AstroServiceScriptDescriptor,
} from './context';
import type { AstroSemanticCandidate } from './dependency';
import { mapAstroServiceCandidates } from './projection';
import {
  createAstroCheckerResolution,
  createResolvedAstroCandidate,
} from './resolution-candidate';

function getSnapshotText(snapshot: ts.IScriptSnapshot): string {
  return snapshot.getText(0, snapshot.getLength());
}

type PreparationFailure = Extract<
  FrameworkSemanticDependencyPreparation,
  { kind: 'unsupported' }
>;

function isUnregisteredTransitiveExtra(
  options: { context: AstroSemanticContext; filePath: string },
  script: AstroServiceScriptDescriptor,
): boolean {
  const extraFile = script.serviceScript.fileName;
  if (
    extraFile === undefined ||
    !options.context.isUnregisteredExtraServiceScript(extraFile)
  ) {
    return false;
  }
  const { program } = options.context;
  const primary = program.getSourceFile(options.filePath);
  return (
    primary !== undefined &&
    program
      .getRootFileNames()
      .every((root) => program.getSourceFile(root) !== primary)
  );
}

interface AstroFileInput {
  context: AstroSemanticContext;
  filePath: string;
  includeRuntimeOnly?: boolean;
  managedOutputLookup?: ManagedOutputDeclarationLookup;
  supportInputBoundary?: WorkspaceSourceBoundary;
}

interface ManagedAstroFile {
  context: AstroSemanticContext;
  filePath: string;
  manager: AstroSemanticContextManager;
  project: AstroSemanticProject;
}

function collectServiceCandidates(options: AstroFileInput) {
  const { context, filePath } = options;
  const services = context.getServiceScriptDescriptors(filePath);
  if (services.length === 0) {
    return createFailure(
      'Astro semantic context did not materialize a primary or extra TypeScript service script.',
      'service-script-materialization',
    );
  }
  const sourceText = getSnapshotText(services[0]!.sourceScript.snapshot);
  const getLineStarts = createLineStartsGetter(sourceText);
  const directSourceRecords: ImportRecord[] = [];
  const unmapped: FrameworkSemanticUnmappedGeneratedDependency[] = [];
  const candidates: AstroSemanticCandidate[] = [];
  const runtimeFacts: PreparedDependencyFact[] = [];
  const collectImports = createGeneratedImportCollector(
    options.includeRuntimeOnly,
  );
  for (const descriptor of services) {
    const sourceFile = context.program.getSourceFile(descriptor.fileName);
    if (sourceFile === undefined) {
      if (isUnregisteredTransitiveExtra(options, descriptor)) continue;
      return createFailure(
        'Astro service script is absent from the Compiler Program.',
        'service-script-materialization',
      );
    }
    const service = { ...descriptor, sourceFile };
    const mapped = mapAstroServiceCandidates({
      collectImports,
      context,
      filePath,
      service,
      sourceText,
      getLineStarts,
      directSourceRecords,
      unmapped,
    });
    if (mapped.kind === 'unsupported') return mapped;
    candidates.push(...mapped.candidates);
    if (!options.includeRuntimeOnly) continue;
    const mapper = context.language.maps.get(
      service.serviceScript.code,
      service.sourceScript,
    );
    const runtime = collectGeneratedRuntimeFacts({
      collectImports,
      framework: 'astro',
      compiler: context.toolchain.tsModule,
      compilerRequests: context.compilerRequests,
      program: context.program,
      source: sourceFile,
      resolve: context.resolveRuntimeModule,
      target: (resolvedModule) =>
        createAstroCheckerResolution({
          project: context.project,
          resolvedModule,
        }),
      projectOccurrence: (dependency) =>
        strictBackprojectVolarDependency({
          dependency,
          mapper,
          sourceFilePath: filePath,
          sourceText,
          getLineStarts,
        }),
    });
    if (runtime.kind === 'unsupported') return runtime;
    runtimeFacts.push(...runtime.facts);
  }
  return {
    candidates,
    directSourceRecords,
    kind: 'supported' as const,
    runtimeFacts,
    unmapped,
  };
}

function resolveCandidate(
  context: AstroSemanticContext,
  candidate: AstroSemanticCandidate,
) {
  const { program, compilerRequests } = context;
  const requests = compilerRequests.matchingLiteral(
    program,
    candidate.containingSourceFile,
    candidate.literal,
  );
  const raw = requests.findLast((request) => request.raw !== undefined)?.raw;
  const result = createResolvedAstroCandidate({
    candidate,
    context,
    resolvedModule: raw?.resolvedModule,
  });
  return {
    candidate,
    compilationObligation:
      candidate.sourceRecord.compilerRequest === undefined
        ? undefined
        : frameworkCompilationObligation(
            {
              program,
              tsModule: context.toolchain.tsModule,
              compilerRequests,
              configPath: context.project.seed.configPath,
              getService: (fileName) =>
                context.getServiceScriptDescriptors(fileName)[0]?.serviceScript,
            },
            requests,
          ),
    resolutionMode: result.mode,
    target: result.resolution,
  };
}

function getStructuralProgram(
  context: AstroSemanticContext,
  resolved: readonly ReturnType<typeof resolveCandidate>[],
): ts.Program | undefined {
  return resolved.some((item) => requiresReferenceStructure(item.target))
    ? context.program
    : undefined;
}

function createSupportedPreparation(
  base: Pick<
    AstroPreparedFileBase,
    'directSourceRecords' | 'entryFacts' | 'unmapped'
  >,
  runtimeFacts: PreparedDependencyFact[],
  support?: ReturnType<typeof supportContributions>,
): FrameworkSemanticDependencyPreparation {
  return {
    directSourceRecords: base.directSourceRecords,
    facts: [...base.entryFacts, ...(support?.facts ?? []), ...runtimeFacts],
    kind: 'supported',
    unmapped: base.unmapped,
    ...(support !== undefined && { declarationClosure: support.closure }),
  };
}

function extractAstroBase(options: AstroFileInput) {
  const mapped = collectServiceCandidates(options);
  if (mapped.kind === 'unsupported') return mapped;
  const direct = mergePreparedDirectSourceRecords(mapped.directSourceRecords);
  if (direct.kind === 'unsupported') return direct;
  const resolved = mapped.candidates.map((candidate) =>
    resolveCandidate(options.context, candidate),
  );
  if (
    resolved.some(
      (item) =>
        item.target === null && item.compilationObligation?.state === 'unknown',
    )
  )
    return createFailure(
      'Astro compiler request has no qualified resolution observation.',
      'toolchain-compatibility',
    );
  const prepared = prepareResolvedFrameworkCandidates({
    checkerName: 'astro',
    framework: 'astro',
    managedOutputLookup: options.managedOutputLookup,
    getProgram: () => getStructuralProgram(options.context, resolved),
    resolved,
    tsModule: options.context.toolchain.tsModule,
  });
  if (prepared.kind === 'unsupported') return prepared;
  return {
    directSourceRecords: direct.records,
    entryFacts: prepared.facts,
    kind: 'supported' as const,
    runtimeFacts: mapped.runtimeFacts,
    unmapped: mapped.unmapped,
  };
}

function extractAstroRuntimeFacts(options: {
  context: AstroSemanticContext;
  filePath: string;
}):
  | PreparationFailure
  | { facts: PreparedDependencyFact[]; kind: 'supported' } {
  const mapped = collectServiceCandidates({
    ...options,
    includeRuntimeOnly: true,
  });
  if (mapped.kind === 'unsupported') return mapped;
  return mapped.runtimeFacts.length === 0
    ? { facts: [], kind: 'supported' }
    : mergePreparedRuntimeFacts('astro', mapped.runtimeFacts);
}

function prepareUnchecked(
  options: AstroFileInput,
): FrameworkSemanticDependencyPreparation {
  const base = extractAstroBase(options);
  if (base.kind === 'unsupported') return base;
  const support = supportContributions(options, base.entryFacts);
  if (base.runtimeFacts.length === 0)
    return createSupportedPreparation(base, base.runtimeFacts, support);
  const runtime = mergePreparedRuntimeFacts('astro', base.runtimeFacts);
  return runtime.kind === 'supported'
    ? createSupportedPreparation(base, runtime.facts, support)
    : runtime;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function preparationCacheKey(options: {
  supportInputBoundary?: WorkspaceSourceBoundary;
  filePath: string;
  includeRuntimeOnly?: boolean;
  managedOutputLookup?: ManagedOutputDeclarationLookup;
}): string | undefined {
  const lookup =
    options.managedOutputLookup === undefined
      ? null
      : managedOutputLookupIdentity(options.managedOutputLookup);
  if (lookup === undefined) return undefined;
  return JSON.stringify([
    normalizeAbsolutePath(options.filePath),
    options.supportInputBoundary?.identity ?? null,
    options.includeRuntimeOnly === true,
    lookup,
  ]);
}

export function prepareAstroSemanticDependencies(
  options: AstroFileInput,
): FrameworkSemanticDependencyPreparation {
  try {
    options.context.assertActive();
    const cacheKey = preparationCacheKey(options);
    if (cacheKey !== undefined) {
      const cached = options.context.getPrepared(cacheKey);
      if (cached !== undefined) {
        cached.reads.publish();
        return cached.preparation;
      }
      const reads = new EpochInputs();
      const preparation = reads.collect(() => prepareUnchecked(options));
      if (preparation.kind === 'supported') {
        options.context.setPrepared(cacheKey, { preparation, reads });
      }
      return preparation;
    }
    return prepareUnchecked(options);
  } catch (error) {
    return createFailure(
      `Astro semantic service-script preparation failed: ${formatError(error)}`,
      'service-script-materialization',
    );
  }
}

function createSupportSnapshotObserver(
  manager: AstroSemanticContextManager,
  projectId: string,
  configPath: string,
): SupportContributionObserver {
  let snapshot = manager.cache.getSupportSnapshot(projectId);
  return {
    onEnvironmentEntries(entries, reads, noResolve) {
      if (snapshot !== undefined) return;
      snapshot = {
        configPath,
        environmentEntries: entries,
        environmentReads: reads,
        files: new Map(),
        noResolve,
      };
      manager.cache.setSupportSnapshot(projectId, snapshot);
    },
    onSupportFile(file, entry) {
      if (snapshot === undefined) return;
      const existing = snapshot.files.get(file);
      if (
        existing === undefined ||
        (existing.facts === undefined && entry.facts !== undefined)
      ) {
        snapshot.files.set(file, entry);
      }
    },
  };
}

function replayPreparationFromCache(options: {
  base: AstroPreparedFileBase;
  includeRuntimeOnly: boolean;
  managedOutputLookup?: ManagedOutputDeclarationLookup;
  snapshot?: AstroProjectSupportSnapshot;
  supportInputBoundary?: WorkspaceSourceBoundary;
}): AstroPreparedEntry | undefined {
  const { base, includeRuntimeOnly, snapshot, supportInputBoundary } = options;
  if (includeRuntimeOnly && base.runtimeFacts === undefined) return undefined;
  let support: ReturnType<typeof replayAstroSupportContributions>;
  if (supportInputBoundary !== undefined) {
    if (snapshot === undefined) return undefined;
    support = replayAstroSupportContributions({
      boundary: supportInputBoundary,
      entryFacts: base.entryFacts,
      managedOutputLookup: options.managedOutputLookup,
      snapshot,
    });
    if (support === undefined) return undefined;
  }
  const reads = new EpochInputs();
  reads.run(() => {
    base.reads.publish();
    if (support !== undefined)
      for (const supportReads of support.reads) supportReads.publish();
    if (includeRuntimeOnly) base.runtimeReads?.publish();
  });
  reads.publish();
  return {
    preparation: createSupportedPreparation(
      base,
      includeRuntimeOnly ? base.runtimeFacts! : [],
      support,
    ),
    reads,
  };
}

function prepareLiveWithManager(
  options: ManagedAstroFile & AstroFileInput,
): FrameworkSemanticDependencyPreparation {
  const projectId = options.project.seed.id;
  const { context } = options;
  let base = options.manager.cache.getBase(projectId, options.filePath);
  if (base === undefined) {
    const baseReads = new EpochInputs();
    const extracted = baseReads.collect(() =>
      extractAstroBase({ context, filePath: options.filePath }),
    );
    if (extracted.kind === 'unsupported') return extracted;
    base = {
      directSourceRecords: extracted.directSourceRecords,
      entryFacts: extracted.entryFacts,
      reads: baseReads,
      unmapped: extracted.unmapped,
    };
    options.manager.cache.setBase(projectId, options.filePath, base);
  } else {
    base.reads.publish();
  }
  let runtimeFacts: PreparedDependencyFact[] = [];
  if (options.includeRuntimeOnly) {
    if (base.runtimeFacts === undefined) {
      const runtimeReads = new EpochInputs();
      const extractedRuntime = runtimeReads.collect(() =>
        extractAstroRuntimeFacts({ context, filePath: options.filePath }),
      );
      if (extractedRuntime.kind === 'unsupported') return extractedRuntime;
      base.runtimeFacts = extractedRuntime.facts;
      base.runtimeReads = runtimeReads;
    } else {
      base.runtimeReads?.publish();
    }
    runtimeFacts = base.runtimeFacts;
  }
  const existingSnapshot = options.manager.cache.getSupportSnapshot(projectId);
  if (
    existingSnapshot !== undefined &&
    options.supportInputBoundary !== undefined
  ) {
    const replayed = replayAstroSupportContributions({
      boundary: options.supportInputBoundary,
      entryFacts: base.entryFacts,
      managedOutputLookup: options.managedOutputLookup,
      snapshot: existingSnapshot,
    });
    if (replayed !== undefined) {
      for (const supportReads of replayed.reads) supportReads.publish();
      return createSupportedPreparation(base, runtimeFacts, replayed);
    }
  }
  const support = supportContributions(
    {
      cachedSnapshot: existingSnapshot,
      context,
      managedOutputLookup: options.managedOutputLookup,
      supportInputBoundary: options.supportInputBoundary,
      supportObserver: createSupportSnapshotObserver(
        options.manager,
        projectId,
        context.project.seed.configPath,
      ),
    },
    base.entryFacts,
  );
  return createSupportedPreparation(base, runtimeFacts, support);
}

export function prepareAstroSemanticDependenciesWithManager(options: {
  supportInputBoundary?: WorkspaceSourceBoundary;
  filePath: string;
  includeRuntimeOnly?: boolean;
  managedOutputLookup?: ManagedOutputDeclarationLookup;
  manager: AstroSemanticContextManager;
  project: AstroSemanticProject;
}): FrameworkSemanticDependencyPreparation {
  const projectId = options.project.seed.id;
  const shouldIncludeRuntimeOnly = options.includeRuntimeOnly === true;
  const cacheKey = preparationCacheKey(options);
  if (cacheKey !== undefined) {
    const cached = options.manager.cache.getPrepared(projectId, cacheKey);
    if (cached !== undefined) {
      cached.reads.publish();
      return cached.preparation;
    }
  }
  options.manager.tryRestore(options.project);
  const base = options.manager.cache.getBase(projectId, options.filePath);
  if (base !== undefined) {
    const replayed = replayPreparationFromCache({
      base,
      includeRuntimeOnly: shouldIncludeRuntimeOnly,
      managedOutputLookup: options.managedOutputLookup,
      snapshot: options.manager.cache.getSupportSnapshot(projectId),
      supportInputBoundary: options.supportInputBoundary,
    });
    if (replayed !== undefined) {
      if (cacheKey !== undefined) {
        options.manager.cache.setPrepared(projectId, cacheKey, replayed);
      }
      return replayed.preparation;
    }
  }
  // Acquire outside the preparation catch so toolchain failures retain their stage.
  const context = options.manager.acquire(options.project);
  try {
    const reads = new EpochInputs();
    const preparation = reads.collect(() =>
      prepareLiveWithManager({
        ...options,
        context,
        includeRuntimeOnly: shouldIncludeRuntimeOnly,
      }),
    );
    if (cacheKey !== undefined && preparation.kind === 'supported') {
      options.manager.cache.setPrepared(projectId, cacheKey, {
        preparation,
        reads,
      });
    }
    return preparation;
  } catch (error) {
    return createFailure(
      `Astro semantic service-script preparation failed: ${formatError(error)}`,
      'service-script-materialization',
    );
  }
}

export function prewarmAstroFileBase(
  options: ManagedAstroFile,
): AstroPreparedFileBase | undefined {
  const projectId = options.project.seed.id;
  const existing = options.manager.cache.getBase(projectId, options.filePath);
  if (existing !== undefined) return existing;
  const baseReads = new EpochInputs();
  const extracted = baseReads.run(() =>
    extractAstroBase({
      context: options.context,
      filePath: options.filePath,
    }),
  );
  if (extracted.kind !== 'supported') return undefined;
  const base: AstroPreparedFileBase = {
    directSourceRecords: extracted.directSourceRecords,
    entryFacts: extracted.entryFacts,
    reads: baseReads,
    unmapped: extracted.unmapped,
  };
  options.manager.cache.setBase(projectId, options.filePath, base);
  return base;
}

export function prewarmAstroFileRuntime(
  options: ManagedAstroFile,
): AstroPreparedFileBase | undefined {
  const base =
    options.manager.cache.getBase(options.project.seed.id, options.filePath) ??
    prewarmAstroFileBase(options);
  if (base === undefined) return undefined;
  if (base.runtimeFacts !== undefined) return base;
  const runtimeReads = new EpochInputs();
  const extracted = runtimeReads.run(() =>
    extractAstroRuntimeFacts({
      context: options.context,
      filePath: options.filePath,
    }),
  );
  if (extracted.kind !== 'supported') return base;
  base.runtimeFacts = extracted.facts;
  base.runtimeReads = runtimeReads;
  return base;
}

export function prewarmAstroFileSupport(options: {
  base: AstroPreparedFileBase;
  context: AstroSemanticContext;
  managedOutputLookup?: ManagedOutputDeclarationLookup;
  manager: AstroSemanticContextManager;
  project: AstroSemanticProject;
  supportInputBoundary: WorkspaceSourceBoundary;
}): void {
  const projectId = options.project.seed.id;
  const existingSnapshot = options.manager.cache.getSupportSnapshot(projectId);
  if (existingSnapshot !== undefined) {
    const replayed = replayAstroSupportContributions({
      boundary: options.supportInputBoundary,
      entryFacts: options.base.entryFacts,
      managedOutputLookup: options.managedOutputLookup,
      snapshot: existingSnapshot,
    });
    if (replayed !== undefined) return;
  }
  const reads = new EpochInputs();
  reads.run(() => {
    supportContributions(
      {
        cachedSnapshot: existingSnapshot,
        context: options.context,
        managedOutputLookup: options.managedOutputLookup,
        supportInputBoundary: options.supportInputBoundary,
        supportObserver: createSupportSnapshotObserver(
          options.manager,
          projectId,
          options.context.project.seed.configPath,
        ),
      },
      options.base.entryFacts,
    );
  });
}

function supportContributions(
  options: {
    cachedSnapshot?: AstroProjectSupportSnapshot;
    context: AstroSemanticContext;
    managedOutputLookup?: ManagedOutputDeclarationLookup;
    supportInputBoundary?: WorkspaceSourceBoundary;
    supportObserver?: SupportContributionObserver;
  },
  entryFacts: PreparedDependencyFact[],
) {
  const boundary = options.supportInputBoundary;
  if (boundary === undefined) return { facts: [], closure: undefined };
  const { cachedSnapshot, context } = options;
  return collectFrameworkSupportContributions({
    cachedEnvironment:
      cachedSnapshot === undefined
        ? undefined
        : {
            entries: cachedSnapshot.environmentEntries,
            reads: cachedSnapshot.environmentReads,
          },
    cachedSupportFile:
      cachedSnapshot === undefined
        ? undefined
        : (file) =>
            cachedSnapshot.files.get(file) ??
            cachedSnapshot.files.get(normalizeAbsolutePath(file)),
    configPath: context.project.seed.configPath,
    entryFacts,
    boundary,
    checkerName: 'astro',
    framework: 'astro',
    identity: context.identity,
    managedOutputLookup: options.managedOutputLookup,
    observer: options.supportObserver,
    program: context.program,
    rootNames: context.project.snapshot.fileNames,
    tsModule: context.toolchain.tsModule,
    resolutionHost: context.languageServiceHost as ts.ModuleResolutionHost,
    resolve: (candidate) =>
      resolveCandidate(context, candidate as AstroSemanticCandidate),
  });
}
