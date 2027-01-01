import type { ResolvedCheckerModuleName } from '#checkers';
import type {
  CompilationObligationProof,
  ProjectReferenceRedirect,
} from '../dependency-semantics';
import { rangeIdentity } from '../framework-semantic/generated-dependencies';
import type { ImportRecord } from '../import-analysis/records';
import { observeProjectReferenceRedirect } from '../typescript-semantic/reference-redirect';
import { vueCompilationObligation } from './compilation-obligation';
import type { VueSemanticContext } from './context';
import { getVueMappedRangeIdentities } from './dependency';
import { vueDirectiveObligation } from './directive-obligation';

interface ObservationOptions {
  context: VueSemanticContext;
  importRecord: ImportRecord;
  target: ResolvedCheckerModuleName | null;
}

export interface VueDependencyObservation {
  compilationObligation?: CompilationObligationProof;
  coverage: 'complete' | 'unsupported';
  reason?: string;
  redirect?: ProjectReferenceRedirect;
}
export function observeVueGraphDependency(
  options: ObservationOptions,
): VueDependencyObservation {
  return {
    coverage: 'complete',
    compilationObligation: graphObligation(options),
    redirect:
      options.target === null
        ? undefined
        : observeProjectReferenceRedirect(
            options.context.program,
            options.target.resolvedFileName,
            options.context.tsModule,
          ),
  };
}

function graphObligation(
  options: ObservationOptions,
): CompilationObligationProof {
  const { context, importRecord } = options;
  if (['triple-slash-path', 'triple-slash-types'].includes(importRecord.kind))
    return vueDirectiveObligation(context, importRecord);
  const source = context.program.getSourceFile(
    importRecord.compilerRequest?.fileName ?? importRecord.filePath,
  );
  const isMapped = context.identity.profilesByFileName.has(
    importRecord.filePath,
  );
  const ranges =
    isMapped && importRecord.compilerRequest === undefined
      ? getVueMappedRangeIdentities(options)
      : new Set([
          rangeIdentity(
            importRecord.locator.sourceStart,
            importRecord.locator.sourceEnd,
          ),
        ]);
  if (source === undefined || ranges === null)
    return {
      state: 'unknown',
      contextConfig: context.identity.configPath,
      reason: 'compiler-request-source-or-mapping-unavailable',
      requests: [],
    };
  const requests =
    importRecord.compilerRequest === undefined
      ? context.compilerRequests
          .collect(context.program, source)
          .filter((request) => {
            const { sourceStart, sourceEnd } = request.record.locator;
            return (
              request.literal.text === importRecord.specifier &&
              [
                rangeIdentity(sourceStart, sourceEnd),
                rangeIdentity(sourceStart + 1, sourceEnd - 1),
              ].some((range) => ranges.has(range))
            );
          })
      : context.compilerRequests.matching(context.program, importRecord);
  const proof = vueCompilationObligation(context, requests);
  if (importRecord.compilerRequest !== undefined && requests.length !== 1)
    return {
      ...proof,
      state: 'unknown',
      reason: 'compiler-request-inventory-binding-unavailable',
    };
  const target = options.target?.resolvedFileName;
  if (
    target !== undefined &&
    requests.some(
      (request) => request.raw?.resolvedModule?.resolvedFileName !== target,
    )
  )
    return {
      ...proof,
      state: 'unknown',
      reason: 'compiler-request-resolution-target-mismatch',
    };
  return proof;
}
