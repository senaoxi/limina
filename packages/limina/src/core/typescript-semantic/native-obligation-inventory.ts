import ts from 'typescript';
import type { NativeEvidenceContext } from '../../domain/analysis/native-context';
import type { NativeCompilationObligation } from '../../domain/analysis/native-obligation';
import { effectiveCompilerOptions } from './compiler-options';
import {
  capturePathPremises,
  memoizeCompilerOptions,
  type NativeInventoryPremises,
  type NativePathPremises,
  observeModulePremises,
} from './native-context-inventory';
import { unqualifiedNativeLoads } from './native-load-qualification';
import { createNativePathObligation } from './native-path-obligations';
import type { NativePathReceipt } from './native-path-selection';
import type { NativeObservedProgram } from './native-program-api';
import type { NativeProgramFrontier } from './native-program-frontier';
import { createNativeModuleObligation } from './native-program-obligations';
import type {
  NativeModuleObservation,
  NativeProgramRequests,
} from './native-program-requests';
import type { NativeReferenceObservation } from './reference-redirect';

interface Inventory {
  compiler: typeof ts;
  context: NativeEvidenceContext;
  program: NativeObservedProgram;
  frontier: NativeProgramFrontier;
  requests: NativeProgramRequests;
  paths: ReadonlyMap<string, NativePathReceipt>;
  modules: readonly NativeModuleObservation[];
  references: ReadonlyMap<string, NativeReferenceObservation>;
}

export function collectNativeObligations(input: Inventory): {
  obligations: NativeCompilationObligation[];
  premises?: NativeInventoryPremises;
} {
  const unqualified = unqualifiedNativeLoads(
    input.program,
    input.requests.entries,
    input.frontier.fileKey,
  );
  const obligations: NativeCompilationObligation[] = [];
  const paths = new Map<string, NativePathPremises>();
  for (const [requestId, receipt] of input.paths) {
    const source = input.requests.get(requestId)?.request.sourceFile;
    const path = capturePathPremises(
      requestId,
      source == null
        ? undefined
        : input.program.getSourceFile(source.lexicalPath),
      input.program,
      unqualified,
    );
    paths.set(requestId, path);
    obligations.push(
      createNativePathObligation({
        ...input,
        receipt,
        ...path,
        options: input.program.getCompilerOptions(),
      }),
    );
  }

  // With preserveSymlinks, getCompilerOptionsForFile can probe realpath
  // when selecting the redirect for a declaration under node_modules.
  const modules: ReturnType<typeof observeModulePremises>[] | undefined =
    input.compiler === ts &&
    !input.program.getCompilerOptions().preserveSymlinks
      ? []
      : undefined;
  const captureOptions = memoizeCompilerOptions(effectiveCompilerOptions);
  for (const observation of input.modules) {
    let premises;
    if (modules !== undefined) {
      premises = observeModulePremises(
        observation,
        input.program,
        input.compiler,
        captureOptions,
      );
      modules.push(premises);
    }
    obligations.push(
      createNativeModuleObligation({
        ...input,
        observation,
        premises,
        sourceLoadGap: unqualified.has(observation.source.fileName)
          ? 'path-fallback-source-classification-unavailable'
          : undefined,
      }),
    );
  }
  return {
    obligations,
    premises:
      input.compiler === ts ? { unqualified, paths, modules } : undefined,
  };
}
