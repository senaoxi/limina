import { vueCompilerPathPolicy } from '../../checker/vue-semantic-identity';
import { deriveNativeCoverage } from '../../domain/analysis/native-coverage';
import type { CompilationObligationProof } from '../dependency-semantics';
import { frameworkCompilationObligation } from '../framework-semantic/compilation-obligation';
import type { FrameworkCompilerRequest } from '../framework-semantic/compiler-requests';
import { observeNativeFileIdentity } from '../typescript-semantic/native-file-identity';
import type { VueSemanticContext } from './context';
import { getVueServiceScript } from './dependency';

export function vueCompilationObligation(
  context: VueSemanticContext,
  requests: readonly FrameworkCompilerRequest[],
): CompilationObligationProof {
  const fileKey = vueCompilerPathPolicy(context.identity).key;
  const coverage = context.identity.declarationLoading?.coverage;
  return frameworkCompilationObligation(
    {
      program: context.program,
      tsModule: context.tsModule,
      compilerRequests: context.compilerRequests,
      configPath: context.identity.configPath,
      fileKey,
      isGovernedTarget:
        coverage === undefined
          ? undefined
          : (fileName) =>
              deriveNativeCoverage(
                coverage,
                observeNativeFileIdentity(fileName, coverage.inputVersion),
                fileKey,
              ).members.length > 0,
      getService: (fileName) =>
        getVueServiceScript({ context, fileName })?.serviceScript,
    },
    requests,
  );
}
