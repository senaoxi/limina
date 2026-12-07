import { normalizeAbsolutePath } from '#utils/path';
import type ts from 'typescript';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import { frameworkCompilationObligation } from '../framework-semantic/compilation-obligation';
import type {
  FrameworkSemanticDependencyPreparation,
  PreparedDependencyFact,
} from '../framework-semantic/contracts';
import {
  mergePreparedDirectSourceRecords,
  mergePreparedRuntimeFacts,
  prepareResolvedFrameworkCandidates,
} from '../framework-semantic/prepared-dependency';
import { requiresReferenceStructure } from '../framework-semantic/prepared-type-evidence';
import { collectGeneratedRuntimeFacts } from '../framework-semantic/runtime-dependencies';
import { collectFrameworkSupportContributions } from '../framework-semantic/support-contributions';
import { strictBackprojectVolarDependency } from '../framework-semantic/volar-backprojection';
import type { ImportRecord } from '../import-analysis/records';
import {
  type ManagedOutputDeclarationLookup,
  managedOutputLookupIdentity,
} from '../import-graph/managed-output-provider';
import type { WorkspaceSourceBoundary } from '../typescript-semantic';
import type {
  AstroSemanticContext,
  AstroServiceScriptDescriptor,
} from './context';
import type { AstroSemanticCandidate } from './dependency';
import { mapAstroServiceCandidates } from './projection';
import {
  createAstroCheckerResolution,
  createResolvedAstroCandidate,
} from './resolution-candidate';

function createFailure(
  reason: string,
  stage: Extract<
    FrameworkSemanticDependencyPreparation,
    { kind: 'unsupported' }
  >['stage'],
): Extract<FrameworkSemanticDependencyPreparation, { kind: 'unsupported' }> {
  return { kind: 'unsupported', reason, stage };
}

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

function collectServiceCandidates(options: {
  context: AstroSemanticContext;
  directSourceRecords: ImportRecord[];
  filePath: string;
  includeRuntimeOnly?: boolean;
  services: readonly AstroServiceScriptDescriptor[];
  sourceText: string;
  unmapped: Extract<
    FrameworkSemanticDependencyPreparation,
    { kind: 'supported' }
  >['unmapped'];
}):
  | PreparationFailure
  | {
      candidates: AstroSemanticCandidate[];
      kind: 'supported';
      runtimeFacts: PreparedDependencyFact[];
    } {
  const candidates: AstroSemanticCandidate[] = [];
  const runtimeFacts: PreparedDependencyFact[] = [];
  for (const descriptor of options.services) {
    const sourceFile = options.context.program.getSourceFile(
      descriptor.fileName,
    );
    if (sourceFile === undefined) {
      if (isUnregisteredTransitiveExtra(options, descriptor)) continue;
      return createFailure(
        'Astro service script is absent from the Compiler Program.',
        'service-script-materialization',
      );
    }
    const service = { ...descriptor, sourceFile };
    const mapped = mapAstroServiceCandidates({ ...options, service });
    if (mapped.kind === 'unsupported') return mapped;
    candidates.push(...mapped.candidates);
    if (!options.includeRuntimeOnly) continue;
    const { context, filePath, sourceText } = options;
    const mapper = context.language.maps.get(
      service.serviceScript.code,
      service.sourceScript,
    );
    const runtime = collectGeneratedRuntimeFacts({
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
        }),
    });
    if (runtime.kind === 'unsupported') return runtime;
    runtimeFacts.push(...runtime.facts);
  }
  return { candidates, kind: 'supported', runtimeFacts };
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

function createSupportedPreparation(options: {
  directSourceRecords: ImportRecord[];
  facts: Extract<
    ReturnType<typeof prepareResolvedFrameworkCandidates>,
    { kind: 'supported' }
  >['facts'];
  unmapped: Extract<
    FrameworkSemanticDependencyPreparation,
    { kind: 'supported' }
  >['unmapped'];
}): FrameworkSemanticDependencyPreparation {
  return {
    directSourceRecords: options.directSourceRecords,
    facts: options.facts,
    kind: 'supported',
    unmapped: options.unmapped,
  };
}

function prepareMappedServices(options: {
  supportInputBoundary?: WorkspaceSourceBoundary;
  candidates: readonly AstroSemanticCandidate[];
  context: AstroSemanticContext;
  directSourceRecords: ImportRecord[];
  managedOutputLookup?: ManagedOutputDeclarationLookup;
  unmapped: Extract<
    FrameworkSemanticDependencyPreparation,
    { kind: 'supported' }
  >['unmapped'];
}): FrameworkSemanticDependencyPreparation {
  const direct = mergePreparedDirectSourceRecords(options.directSourceRecords);
  if (direct.kind === 'unsupported') return direct;
  const resolved = options.candidates.map((candidate) =>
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
  const support = supportContributions(options, prepared.facts);
  return {
    ...createSupportedPreparation({
      directSourceRecords: direct.records,
      facts: [...prepared.facts, ...support.facts],
      unmapped: options.unmapped,
    }),
    declarationClosure: support.closure,
  } as FrameworkSemanticDependencyPreparation;
}

function prepareUnchecked(options: {
  supportInputBoundary?: WorkspaceSourceBoundary;
  context: AstroSemanticContext;
  filePath: string;
  includeRuntimeOnly?: boolean;
  managedOutputLookup?: ManagedOutputDeclarationLookup;
}): FrameworkSemanticDependencyPreparation {
  const services = options.context.getServiceScriptDescriptors(
    options.filePath,
  );
  if (services.length === 0) {
    return createFailure(
      'Astro semantic context did not materialize a primary or extra TypeScript service script.',
      'service-script-materialization',
    );
  }
  const sourceText = getSnapshotText(services[0]!.sourceScript.snapshot);
  const directSourceRecords: Extract<
    FrameworkSemanticDependencyPreparation,
    { kind: 'supported' }
  >['directSourceRecords'] = [];
  const unmapped: Extract<
    FrameworkSemanticDependencyPreparation,
    { kind: 'supported' }
  >['unmapped'] = [];
  const mapped = collectServiceCandidates({
    ...options,
    directSourceRecords,
    services,
    sourceText,
    unmapped,
  });
  if (mapped.kind === 'unsupported') return mapped;
  const preparation = prepareMappedServices({
    supportInputBoundary: options.supportInputBoundary,
    candidates: mapped.candidates,
    context: options.context,
    directSourceRecords,
    managedOutputLookup: options.managedOutputLookup,
    unmapped,
  });
  if (mapped.runtimeFacts.length === 0 || preparation.kind === 'unsupported')
    return preparation;
  const runtime = mergePreparedRuntimeFacts('astro', mapped.runtimeFacts);
  return runtime.kind === 'supported'
    ? { ...preparation, facts: [...preparation.facts, ...runtime.facts] }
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

export function prepareAstroSemanticDependencies(options: {
  supportInputBoundary?: WorkspaceSourceBoundary;
  context: AstroSemanticContext;
  filePath: string;
  includeRuntimeOnly?: boolean;
  managedOutputLookup?: ManagedOutputDeclarationLookup;
}): FrameworkSemanticDependencyPreparation {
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

function supportContributions(
  options: Parameters<typeof prepareMappedServices>[0],
  entryFacts: PreparedDependencyFact[],
) {
  const boundary = options.supportInputBoundary;
  if (boundary === undefined) return { facts: [], closure: undefined };
  const { context } = options;
  return collectFrameworkSupportContributions({
    configPath: context.project.seed.configPath,
    entryFacts,
    boundary,
    checkerName: 'astro',
    framework: 'astro',
    identity: context.identity,
    managedOutputLookup: options.managedOutputLookup,
    program: context.program,
    rootNames: context.project.snapshot.fileNames,
    tsModule: context.toolchain.tsModule,
    resolutionHost: context.languageServiceHost as ts.ModuleResolutionHost,
    resolve: (candidate) =>
      resolveCandidate(context, candidate as AstroSemanticCandidate),
  });
}
