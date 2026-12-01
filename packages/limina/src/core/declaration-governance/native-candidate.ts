import { normalizeAbsolutePath } from '#utils/path';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import type { DeclarationCandidateRequest } from '../../domain/analysis/declaration-context';
import type {
  NativeRequest,
  NativeResolution,
} from '../../domain/analysis/native-evidence';
import type { NativeCompilationObligation } from '../../domain/analysis/native-obligation';
import { isDeclarationFile } from '../import-graph/declaration-classifier';
import { compilerFileKey } from '../typescript-semantic/compiler-coverage';
import { effectiveCompilerOptions } from '../typescript-semantic/compiler-options';
import { nativeFingerprint } from '../typescript-semantic/native-file-identity';
import { nativeLibraryFileName } from '../typescript-semantic/native-library-api';
import {
  nativeCompilerApi,
  type NativeObservedProgram,
  nativeProgramSource,
} from '../typescript-semantic/native-program-api';
import { createNativeSemanticContext } from '../typescript-semantic/native-semantic-factory';
import { observeNativeReferenceMapping } from '../typescript-semantic/reference-redirect';
import { createWorkspaceSourceBoundary } from '../typescript-semantic/workspace-source-boundary';
import {
  type DeclarationCandidateInput,
  type DeclarationCandidateObservation,
  declarationCandidateRequests,
  DeclarationObservationUnavailable,
} from './candidate';
import { observeNativeImplementationCandidate } from './native-implementation-candidate';

const requireFromLimina = createRequire(import.meta.url);

export function observeNativeDeclarationCandidate(
  input: DeclarationCandidateInput,
): DeclarationCandidateObservation {
  if (input.declarations.length === 0 && input.referenceInputs?.length)
    return observeNativeImplementationCandidate(input);
  const context = createNativeSemanticContext(
    {
      configPath: input.generatedConfig,
      fileNames: input.parsed.fileNames,
      options: input.parsed.options,
      projectReferences: input.parsed.projectReferences,
      virtualFiles: input.files,
      declarationContextValidation: {
        sourceConfig: input.sourceConfig,
        allowedDeclarations: [
          ...input.declarations,
          ...(input.admissibleDeclarations ?? []),
        ],
      },
      workspaceSourceBoundary: createWorkspaceSourceBoundary(
        input.roots,
        undefined,
        input.coverage,
      ),
    },
    undefined,
    input.metrics,
  );
  try {
    const snapshot = context.nativeEvidence!;
    if (snapshot.run !== 'completed' || snapshot.failures.length > 0)
      throw new DeclarationObservationUnavailable(
        snapshot.failures[0]?.detail ??
          'Candidate declaration observation is incomplete.',
      );
    // Query membership with the same Compiler Host key as the observation.
    const declarations = new Set(
      context.program
        .getSourceFiles()
        .filter((source) => isDeclarationFile(source.fileName))
        .map((source) => compilerFileKey(source.fileName)),
    );
    const resolutions = new Map(
      snapshot.resolutions.map((resolution) => [
        resolution.requestId,
        resolution,
      ]),
    );
    const obligations = new Map(
      snapshot.obligations.flatMap((obligation) =>
        obligation.requestIds.map((id) => [id, obligation] as const),
      ),
    );
    const mappingsByFile = new Map<
      string,
      ReturnType<typeof observeNativeReferenceMapping>
    >();
    const lookupMapping = (file: string) => {
      const existing = mappingsByFile.get(file);
      if (existing !== undefined) return existing;
      const mapping = observeNativeReferenceMapping(context.program, file, ts);
      mappingsByFile.set(file, mapping);
      return mapping;
    };
    const requestInventory =
      snapshot.requests.flatMap<DeclarationCandidateRequest>((request) => {
        const file = request.sourceFile?.lexicalPath;
        if (file === undefined || !declarations.has(compilerFileKey(file)))
          return [];
        if (
          snapshot.contexts.length !== 1 ||
          request.consumerContextId !== snapshot.contexts[0]!.id
        )
          throw new DeclarationObservationUnavailable(
            `Unbound declaration request: ${request.specifier}`,
          );
        const resolution = resolutions.get(request.id);
        if (resolution === undefined)
          throw new DeclarationObservationUnavailable(
            `Unavailable declaration request: ${request.specifier}`,
          );
        const program = context.program as NativeObservedProgram;
        const source = program.getSourceFile(file)!;
        const environment = ['library', 'path-directive'].includes(
          request.channel,
        )
          ? context.program.getCompilerOptions()
          : program.getCompilerOptionsForFile(source);
        if (environment === undefined)
          throw new DeclarationObservationUnavailable(
            `Effective declaration environment is unavailable: ${file}`,
          );
        const pathInput = referencedPathInput(lookupMapping, resolution);
        const suppressed =
          (['path-directive', 'type-directive'].includes(request.channel) &&
            program.getCompilerOptions().noResolve) ||
          (request.channel === 'library' && program.getCompilerOptions().noLib);
        if (!suppressed && resolution.state === 'unavailable')
          throw new DeclarationObservationUnavailable(
            `Unavailable declaration request: ${request.specifier}`,
          );
        return [
          {
            file,
            position:
              request.entry.kind === 'source' ? request.entry.position : -1,
            channel: request.channel,
            specifier: request.specifier,
            mode: request.resolutionMode,
            target: resolution.target?.lexicalPath ?? null,
            resolutionState: suppressed ? 'suppressed' : resolution.state,
            ...pathInput,
            redirects: resolution.rawRedirectEvidenceIds,
            environment: effectiveCompilerOptions(environment),
            externalLibrary: resolution.externalLibrary,
            inputEffect: suppressed
              ? 'none'
              : nativeCandidateInputEffect({
                  program,
                  source,
                  request,
                  resolution,
                  target:
                    pathInput.referencedPathInput ??
                    resolution.target?.lexicalPath,
                  obligation: obligations.get(request.id),
                  environment,
                }),
          },
        ];
      });
    const mappingFiles = new Set([
      ...input.declarations,
      ...(input.referenceInputs ?? []),
      ...snapshot.resolutions.flatMap((resolution) =>
        resolution.target === null ? [] : [resolution.target.lexicalPath],
      ),
    ]);
    for (const request of requestInventory) {
      const target = request.referencedPathInput ?? request.target;
      if (target !== null) mappingFiles.add(target);
    }
    return {
      authority: nativeCandidateAuthority(
        input.checker,
        'typescript-declaration-candidate-v1',
      ),
      contextId: snapshot.contexts[0]!.id,
      compilerVersion: ts.version,
      sources: context.program.getSourceFiles().map((source) => ({
        file: normalizeAbsolutePath(source.fileName),
        defaultLibrary: source.hasNoDefaultLib,
      })),
      mappings: [...mappingFiles].map((file) => {
        const mapping = lookupMapping(file);
        return {
          file,
          referenceConfig: mapping.referenceConfig ?? null,
          declarationOutput: mapping.declarationOutput ?? null,
          qualified: mapping.qualified,
        };
      }),
      requests: declarationCandidateRequests(
        input.declarations,
        requestInventory,
        compilerFileKey,
      ),
    };
  } finally {
    context.dispose();
  }
}

function nativeCandidateInputEffect(input: {
  program: NativeObservedProgram;
  source: ts.SourceFile;
  request: NativeRequest;
  resolution: NativeResolution;
  target: string | undefined;
  obligation: NativeCompilationObligation | undefined;
  environment: ts.CompilerOptions;
}): NonNullable<DeclarationCandidateRequest['inputEffect']> {
  const {
    source,
    target,
    environment,
    resolution,
    request,
    obligation,
    program,
  } = input;
  if (target === undefined) return 'none';
  if (request.channel === 'library') {
    const builtInName = nativeLibraryFileName(ts, {
      fileName: request.specifier,
    });
    const builtInDirectory = path.dirname(
      ts.getDefaultLibFilePath(program.getCompilerOptions()),
    );
    if (
      builtInName !== undefined &&
      compilerFileKey(target) ===
        compilerFileKey(path.join(builtInDirectory, builtInName))
    )
      return 'none';
  } else if (request.channel === 'module' || request.channel === 'implicit') {
    if (
      environment.noResolve ||
      nativeProgramSource(source).moduleAugmentations.some(
        (literal) =>
          request.entry.kind === 'source' &&
          literal.pos === request.entry.position,
      )
    )
      return 'none';
    const mode =
      request.resolutionMode === null
        ? undefined
        : (Number(request.resolutionMode) as ts.ResolutionMode);
    const resolved = program.getResolvedModule(
      source,
      request.specifier,
      mode,
    )?.resolvedModule;
    if (resolved === undefined) return 'unavailable';
    if (
      nativeCompilerApi(ts).getResolutionDiagnostic(
        environment,
        resolved,
        source,
      )
    )
      return 'none';
  }
  if (isDeclarationFile(target)) return 'declaration';
  if (/\.json$/iu.test(target))
    return resolution.externalLibrary === true ||
      program.isSourceFileFromExternalLibrary(source)
      ? 'none'
      : 'json-membership';
  if (obligation?.existence.state === 'present')
    return 'implementation-reference';
  return obligation?.existence.state === 'absent' ? 'none' : 'unavailable';
}

/** Qualify this occurrence against the generated Program's own redirect.
 * Preserve the raw lookup in the receipt for output and execution checks. */
function referencedPathInput(
  lookupMapping: (
    file: string,
  ) => ReturnType<typeof observeNativeReferenceMapping>,
  resolution: NativeResolution,
): Pick<DeclarationCandidateRequest, 'referencedPathInput'> {
  const selection = resolution.pathSelection;
  const source = selection?.logicalTarget;
  if (
    !source ||
    isDeclarationFile(source) ||
    resolution.rawRedirectEvidenceIds.length !== 1
  )
    return {};
  const mapping = lookupMapping(source);
  if (
    !mapping.qualified ||
    !mapping.declarationOutput ||
    mapping.referenceConfig !== resolution.rawRedirectEvidenceIds[0]
  )
    return {};
  const output = compilerFileKey(mapping.declarationOutput);
  const candidate = selection.candidates.find(
    (entry) =>
      compilerFileKey(entry.lexicalPath) === compilerFileKey(source) &&
      compilerFileKey(entry.physicalPath) === output,
  );
  if (!candidate) return {};
  const isQualified = candidate.present
    ? selection.state === 'selected' &&
      resolution.state === 'resolved' &&
      resolution.target !== null &&
      compilerFileKey(resolution.target.lexicalPath) === output
    : selection.state === 'missing' &&
      resolution.state === 'unresolved' &&
      resolution.target === null;
  return isQualified ? { referencedPathInput: source } : {};
}

function nativeCandidateAuthority(checker: string, adapter: string) {
  return {
    checker,
    adapter,
    toolchain: nativeFingerprint([
      requireFromLimina.resolve('typescript'),
      ts.version,
    ]),
    executionEntry: requireFromLimina.resolve('typescript/bin/tsc'),
  };
}
