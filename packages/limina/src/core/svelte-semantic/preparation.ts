import { normalizeAbsolutePath } from '#utils/path';
import type ts from 'typescript';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import { frameworkCompilationObligation } from '../framework-semantic/compilation-obligation';
import type {
  FrameworkSemanticDependencyPreparation,
  PreparedDependencyFact,
} from '../framework-semantic/contracts';
import { enumerateGeneratedSemanticDependencies } from '../framework-semantic/generated-dependencies';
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
import { buildLineStarts } from '../import-analysis/records';
import type { ManagedOutputDeclarationLookup } from '../import-graph/managed-output-provider';
import type { WorkspaceSourceBoundary } from '../typescript-semantic';
import type { DeclarationEntry } from '../typescript-semantic/declaration-closure';
import {
  createBoundedProgram,
  createGeneratedSemanticScript,
  type GeneratedSemanticScript,
  type SvelteBoundedProgram,
  type SvelteSharedResolution,
} from './generated-script';
import {
  createSvelteModuleTarget,
  resolveSvelteModuleOccurrence,
} from './module-resolution';
import { svelteVirtualFilesIdentity } from './project';
import {
  collectSvelteMappedCandidates,
  createSvelteMappedSourceRecord,
} from './projection';
import { mapGeneratedRange } from './source-mapping';
import type { SvelteSemanticToolchain } from './toolchain';
import {
  type SvelteTransformCache,
  transformSvelteComponent,
} from './transform';
import type { SvelteSemanticProject } from './types';

function createIdentity(options: {
  project: SvelteSemanticProject;
  toolchain: SvelteSemanticToolchain;
}): string {
  return JSON.stringify({
    adapterVersion: options.project.adapterVersion,
    compilerPath: options.toolchain.compilerPath,
    compilerVersion: options.toolchain.compilerVersion,
    configPath: options.project.configPath,
    configClosure: options.project.configClosure,
    packageIdentity: options.project.packageIdentity,
    compilerOptions: options.project.options,
    executionConfig: options.project.resolverConfigPath,
    executionFiles: svelteVirtualFilesIdentity(options.project.virtualFiles),
    references: options.project.references,
    svelteOptions: options.project.svelteOptions,
    generation: options.project.generation,
    transformPath: options.toolchain.transformPath,
    transformVersion: options.toolchain.transformVersion,
    typeScriptPath: options.toolchain.typeScriptPath,
    typeScriptVersion: options.toolchain.typeScriptVersion,
  });
}

function getStructuralProgram(options: {
  bounded: SvelteBoundedProgram;
  supportInputBoundary?: WorkspaceSourceBoundary;
  resolved: Extract<
    ReturnType<typeof collectSvelteMappedCandidates>,
    { kind: 'supported' }
  >['resolved'];
}): ts.Program | undefined {
  return options.supportInputBoundary !== undefined ||
    options.resolved.some((item) => requiresReferenceStructure(item.target))
    ? options.bounded.program
    : undefined;
}

function prepareProjectedCandidates(options: {
  bounded: SvelteBoundedProgram;
  supportInputBoundary?: WorkspaceSourceBoundary;
  directSourceRecords: Extract<
    FrameworkSemanticDependencyPreparation,
    { kind: 'supported' }
  >['directSourceRecords'];
  generated: GeneratedSemanticScript;
  managedOutputLookup?: ManagedOutputDeclarationLookup;
  project: SvelteSemanticProject;
  identity: string;
  resolved: Extract<
    ReturnType<typeof collectSvelteMappedCandidates>,
    { kind: 'supported' }
  >['resolved'];
  supportSnapshot?: SvelteSupportSnapshot;
  toolchain: SvelteSemanticToolchain;
  unmapped: Extract<
    FrameworkSemanticDependencyPreparation,
    { kind: 'supported' }
  >['unmapped'];
}): FrameworkSemanticDependencyPreparation {
  const direct = mergePreparedDirectSourceRecords(options.directSourceRecords);
  if (direct.kind === 'unsupported') return direct;
  let program: ts.Program | undefined;
  const getProgram = () => (program ??= getStructuralProgram(options));
  if (
    options.resolved.some(
      (item) =>
        item.target === null && item.compilationObligation?.state === 'unknown',
    )
  )
    return createFailure(
      'Svelte compiler request has no qualified resolution observation.',
      'toolchain-compatibility',
    );
  const prepared = prepareResolvedFrameworkCandidates({
    checkerName: 'svelte-check',
    framework: 'svelte',
    managedOutputLookup: options.managedOutputLookup,
    getProgram,
    resolved: options.resolved,
    tsModule: options.toolchain.tsModule,
  });
  if (prepared.kind === 'unsupported') return prepared;
  const support = supportContributions(options, getProgram, prepared.facts);
  return {
    declarationClosure: support.closure,
    directSourceRecords: direct.records,
    facts: [...prepared.facts, ...support.facts],
    kind: 'supported',
    unmapped: options.unmapped,
  };
}

export interface SvelteSupportFileCacheEntry {
  readonly existsInProgram: boolean;
  readonly facts?: PreparedDependencyFact[];
  readonly isNonRootPhysicalTs: boolean;
  readonly reads: EpochInputs;
}

export interface SvelteSupportSnapshot {
  environmentEntries?: readonly DeclarationEntry[];
  environmentReads?: EpochInputs;
  readonly files: Map<string, SvelteSupportFileCacheEntry>;
}

export interface SvelteComponentProjection {
  readonly sourceText: string;
  readonly reads: EpochInputs;
  readonly identity: string;
  readonly directSourceRecords: Extract<
    FrameworkSemanticDependencyPreparation,
    { kind: 'supported' }
  >['directSourceRecords'];
  readonly unmapped: Extract<
    FrameworkSemanticDependencyPreparation,
    { kind: 'supported' }
  >['unmapped'];
  readonly projected: ReturnType<typeof collectSvelteMappedCandidates>;
}

export interface SvelteComponentBasePreparation
  extends SvelteComponentProjection {
  readonly filePath: string;
  readonly generated: GeneratedSemanticScript;
  readonly bounded: SvelteBoundedProgram;
}

export interface SveltePreparedComponentInput {
  readonly bounded: SvelteBoundedProgram;
  readonly generated: GeneratedSemanticScript;
  readonly projectionCache?: Map<string, SvelteComponentProjection>;
  readonly reads: readonly EpochInputs[];
  readonly supportSnapshot?: SvelteSupportSnapshot;
}

export interface SvelteSingleBaseSlot {
  current?: SvelteComponentBasePreparation;
}

interface SveltePreparationOptions {
  supportInputBoundary?: WorkspaceSourceBoundary;
  filePath: string;
  includeRuntimeOnly?: boolean;
  managedOutputLookup?: ManagedOutputDeclarationLookup;
  preparedComponent?: SveltePreparedComponentInput;
  project: SvelteSemanticProject;
  resolution?: SvelteSharedResolution;
  singleBase?: SvelteSingleBaseSlot;
  sourceText: string;
  toolchain: SvelteSemanticToolchain;
  transforms?: SvelteTransformCache;
}

function projectGeneratedComponent(options: {
  bounded: SvelteBoundedProgram;
  filePath: string;
  generated: GeneratedSemanticScript;
  project: SvelteSemanticProject;
  sourceText: string;
  toolchain: SvelteSemanticToolchain;
}): Omit<SvelteComponentProjection, 'reads' | 'sourceText'> {
  const requests = options.bounded.compilerRequests.collect(
    options.bounded.program,
    options.generated.sourceFile,
  );
  const dependencies = [
    ...requests,
    ...enumerateGeneratedSemanticDependencies({
      generatedFilePath: options.generated.filePath,
      sourceFile: options.generated.sourceFile,
      tsModule: options.toolchain.tsModule,
    }).filter((dependency) => dependency.literal === null),
  ];
  const directSourceRecords: Extract<
    FrameworkSemanticDependencyPreparation,
    { kind: 'supported' }
  >['directSourceRecords'] = [];
  const unmapped: Extract<
    FrameworkSemanticDependencyPreparation,
    { kind: 'supported' }
  >['unmapped'] = [];
  const identity = createIdentity(options);
  const projected = collectSvelteMappedCandidates({
    dependencies,
    directSourceRecords,
    generated: options.generated,
    identity,
    project: options.project,
    sourceFilePath: options.filePath,
    sourceText: options.sourceText,
    toolchain: options.toolchain,
    unmapped,
  });
  return { directSourceRecords, identity, projected, unmapped };
}

function getOrCreateSharedBase(
  filePath: string,
  options: SveltePreparationOptions,
  prepared: SveltePreparedComponentInput,
): {
  base: SvelteComponentProjection;
  bounded: SvelteBoundedProgram;
  generated: GeneratedSemanticScript;
  shouldDispose: boolean;
} {
  for (const reads of prepared.reads) reads.publish();
  const cached = prepared.projectionCache?.get(filePath);
  if (cached?.sourceText === options.sourceText) {
    cached.reads.publish();
    return {
      base: cached,
      bounded: prepared.bounded,
      generated: prepared.generated,
      shouldDispose: false,
    };
  }
  const reads = new EpochInputs();
  const projected = reads.collect(() =>
    projectGeneratedComponent({
      bounded: prepared.bounded,
      filePath,
      generated: prepared.generated,
      project: options.project,
      sourceText: options.sourceText,
      toolchain: options.toolchain,
    }),
  );
  const base: SvelteComponentProjection = {
    ...projected,
    reads,
    sourceText: options.sourceText,
  };
  prepared.projectionCache?.set(filePath, base);
  return {
    base,
    bounded: prepared.bounded,
    generated: prepared.generated,
    shouldDispose: false,
  };
}

function getOrCreateSingleBase(
  filePath: string,
  options: SveltePreparationOptions,
): {
  base: SvelteComponentProjection;
  bounded: SvelteBoundedProgram;
  generated: GeneratedSemanticScript;
  shouldDispose: boolean;
} {
  const cached = options.singleBase?.current;
  if (
    cached !== undefined &&
    cached.filePath === filePath &&
    cached.sourceText === options.sourceText
  ) {
    cached.reads.publish();
    return {
      base: cached,
      bounded: cached.bounded,
      generated: cached.generated,
      shouldDispose: false,
    };
  }
  if (cached !== undefined) {
    cached.bounded.compilerRequests.dispose();
    options.singleBase!.current = undefined;
  }
  const reads = new EpochInputs();
  const created = reads.collect(() => {
    const generatedOutput = transformSvelteComponent(
      filePath,
      options.sourceText,
      options.project.svelteOptions?.namespace,
      options.toolchain,
      options.transforms,
    );
    const generated = createGeneratedSemanticScript({
      filePath,
      generated: generatedOutput,
      project: options.project,
      resolution: options.resolution,
      toolchain: options.toolchain,
    });
    const bounded = createBoundedProgram({ ...options, generated });
    const projected = projectGeneratedComponent({
      bounded,
      filePath,
      generated,
      project: options.project,
      sourceText: options.sourceText,
      toolchain: options.toolchain,
    });
    return {
      ...projected,
      bounded,
      filePath,
      generated,
      reads,
      sourceText: options.sourceText,
    };
  });
  if (options.singleBase !== undefined) {
    options.singleBase.current = created;
  }
  return {
    base: created,
    bounded: created.bounded,
    generated: created.generated,
    shouldDispose: options.singleBase === undefined,
  };
}

function prepareUnchecked(
  options: SveltePreparationOptions,
): FrameworkSemanticDependencyPreparation {
  const filePath = normalizeAbsolutePath(options.filePath);
  const resolvedBase =
    options.preparedComponent === undefined
      ? getOrCreateSingleBase(filePath, options)
      : getOrCreateSharedBase(filePath, options, options.preparedComponent);
  const { base, bounded, generated, shouldDispose } = resolvedBase;
  try {
    const { identity, directSourceRecords, unmapped, projected } = base;
    const { program } = bounded;
    if (projected.kind === 'unsupported') return projected;
    if (
      !options.project.options.noResolve &&
      projected.resolved.some(
        (item) =>
          item.candidate.sourceRecord.compilerRequest?.role === 'import' &&
          item.target?.resolvedBy === 'checker-source' &&
          item.candidate.provenance === 'compiler-request',
      )
    )
      return createFailure(
        'Svelte generated component consumption has no qualified source association.',
        'toolchain-compatibility',
      );
    const preparation = prepareProjectedCandidates({
      bounded,
      supportInputBoundary: options.supportInputBoundary,
      directSourceRecords,
      generated,
      identity,
      managedOutputLookup: options.managedOutputLookup,
      project: options.project,
      resolved: projected.resolved.map((item) => {
        // Component schedules retain the adapter's source-consumption contract;
        // a TypeScript declaration surrogate is not a native implementation input.
        if (
          !options.project.options.noResolve &&
          item.candidate.sourceRecord.compilerRequest?.role === 'import' &&
          item.target?.resolvedBy === 'checker-source' &&
          item.candidate.provenance === 'strict-source-map'
        )
          return { ...item, compilationObligation: undefined };
        const bindings = bounded.compilerRequests.matchingLiteral(
          program,
          item.candidate.containingSourceFile,
          item.candidate.literal,
        );
        const [request] = bindings;
        return {
          ...item,
          target: createSvelteModuleTarget(
            request?.raw?.resolvedModule,
            options.toolchain.tsModule,
          ),
          resolutionMode: String(request?.mode),
          compilationObligation: frameworkCompilationObligation(
            {
              program,
              tsModule: options.toolchain.tsModule,
              compilerRequests: bounded.compilerRequests,
              configPath: options.project.configPath,
            },
            bindings,
          ),
        };
      }),
      supportSnapshot: options.preparedComponent?.supportSnapshot,
      toolchain: options.toolchain,
      unmapped,
    });
    if (!options.includeRuntimeOnly || preparation.kind === 'unsupported')
      return preparation;
    const sourceLineStarts = buildLineStarts(options.sourceText);
    const runtime = collectGeneratedRuntimeFacts({
      framework: 'svelte',
      compiler: options.toolchain.tsModule,
      compilerRequests: bounded.compilerRequests,
      program,
      resolve: bounded.resolveRuntimeModule,
      source: generated.sourceFile,
      target: (resolved) =>
        createSvelteModuleTarget(resolved, options.toolchain.tsModule)!,
      projectOccurrence: (dependency) => {
        const mapped = mapGeneratedRange({
          generatedLineStarts: generated.lineStarts,
          generatedRecord: dependency.record,
          sourceFilePath: filePath,
          sourceLineStarts,
          trace: generated.trace,
        });
        return mapped.kind === 'mapped'
          ? {
              kind: 'mapped',
              sourceRecord: createSvelteMappedSourceRecord({
                generatedRecord: dependency.record,
                range: mapped.range,
                sourceFilePath: filePath,
                sourceText: options.sourceText,
              }),
            }
          : mapped;
      },
    });
    if (runtime.kind === 'unsupported') return runtime;
    const merged = mergePreparedRuntimeFacts('svelte', runtime.facts);
    return merged.kind === 'supported'
      ? { ...preparation, facts: [...preparation.facts, ...merged.facts] }
      : merged;
  } finally {
    if (shouldDispose) bounded.compilerRequests.dispose();
  }
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function prepareSvelteSemanticDependencies(
  options: SveltePreparationOptions,
): FrameworkSemanticDependencyPreparation {
  try {
    return prepareUnchecked(options);
  } catch (error) {
    return createFailure(
      `Svelte semantic service-script materialization failed: ${formatError(error)}`,
      'service-script-materialization',
    );
  }
}

function createSupportObserver(
  snapshot: SvelteSupportSnapshot | undefined,
): SupportContributionObserver | undefined {
  if (snapshot === undefined) return undefined;
  return {
    onEnvironmentEntries(entries, reads) {
      if (snapshot.environmentEntries !== undefined) return;
      snapshot.environmentEntries = entries;
      snapshot.environmentReads = reads;
    },
    onSupportFile(file, entry) {
      const normalized = normalizeAbsolutePath(file);
      const existing = snapshot.files.get(normalized);
      if (
        existing === undefined ||
        (existing.facts === undefined && entry.facts !== undefined)
      ) {
        snapshot.files.set(normalized, entry);
      }
    },
  };
}

function supportContributions(
  options: Parameters<typeof prepareProjectedCandidates>[0],
  getProgram: () => ts.Program | undefined,
  entryFacts: PreparedDependencyFact[],
) {
  const boundary = options.supportInputBoundary;
  if (boundary === undefined) return { facts: [], closure: undefined };
  const snapshot = options.supportSnapshot;
  return collectFrameworkSupportContributions({
    cachedEnvironment:
      snapshot?.environmentEntries !== undefined &&
      snapshot.environmentReads !== undefined
        ? {
            entries: snapshot.environmentEntries,
            reads: snapshot.environmentReads,
          }
        : undefined,
    cachedSupportFile:
      snapshot === undefined
        ? undefined
        : (file) => snapshot.files.get(normalizeAbsolutePath(file)),
    configPath: options.project.configPath,
    entryFacts,
    boundary,
    checkerName: 'svelte-check',
    framework: 'svelte',
    identity: options.identity,
    managedOutputLookup: options.managedOutputLookup,
    observer: createSupportObserver(snapshot),
    program: getProgram()!,
    rootNames: [...options.project.fileNames, options.generated.filePath],
    tsModule: options.toolchain.tsModule,
    resolutionHost: options.generated.resolutionHost,
    resolve: (candidate) =>
      resolveSvelteModuleOccurrence({
        literal: candidate.literal,
        sourceFile: candidate.containingSourceFile,
        host: options.generated.resolutionHost,
        cache: options.generated.resolutionCache,
        project: options.project,
        tsModule: options.toolchain.tsModule,
      }),
  });
}
