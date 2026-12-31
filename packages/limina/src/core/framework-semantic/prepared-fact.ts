import type { ResolvedCheckerModuleName } from '#checkers';
import type ts from 'typescript';
import type { CompilationObligationProof } from '../dependency-semantics';
import { isDeclarationFile } from '../import-graph/declaration-classifier';
import { observeProjectReferenceRedirect } from '../typescript-semantic/reference-redirect';
import { requestEligibility } from '../typescript-semantic/request-eligibility';
import type {
  FrameworkSemanticCandidate,
  PreparedDependencyFact,
} from './contracts';

export interface ResolvedFrameworkCandidate {
  compilationObligation?: CompilationObligationProof;
  candidate: FrameworkSemanticCandidate<
    ts.SourceFile,
    ts.StringLiteralLike,
    unknown
  >;
  resolutionMode: string;
  target: ResolvedCheckerModuleName | null;
}

interface PreparedFactOptions {
  program: ts.Program | undefined;
  resolved: ResolvedFrameworkCandidate;
  tsModule: typeof ts;
}
export function requiresReferenceStructure(
  target: ResolvedCheckerModuleName | null,
): boolean {
  return target !== null && !isDeclarationFile(target.resolvedFileName);
}
export function createPreparedFact(
  options: PreparedFactOptions,
): PreparedDependencyFact {
  const { candidate, target } = options.resolved;
  const redirect = preparedRedirect(options);
  return {
    compilationObligation: options.resolved.compilationObligation,
    eligibility: requestEligibility(
      candidate.containingSourceFile,
      candidate.sourceRecord,
      options.tsModule,
    ),
    redirect,
    framework: candidate.framework,
    importRecord: {
      ...candidate.sourceRecord,
      compilerRequest:
        candidate.sourceRecord.compilerRequest === undefined
          ? undefined
          : { ...candidate.sourceRecord.compilerRequest },
      locator: { ...candidate.sourceRecord.locator },
      specifier: candidate.semanticSpecifier,
    },
    provenance: candidate.provenance,
    resolutionMode: options.resolved.resolutionMode,
    semanticSpecifier: candidate.semanticSpecifier,
    target: target === null ? null : structuredClone(target),
  };
}

function preparedRedirect(
  options: PreparedFactOptions,
): ReturnType<typeof observeProjectReferenceRedirect> {
  return options.resolved.target === null
    ? undefined
    : redirectWithProgram(options, options.resolved.target.resolvedFileName);
}
function redirectWithProgram(
  options: PreparedFactOptions,
  target: string,
): ReturnType<typeof observeProjectReferenceRedirect> {
  return options.program === undefined
    ? undefined
    : observeProjectReferenceRedirect(
        options.program,
        target,
        options.tsModule,
      );
}
