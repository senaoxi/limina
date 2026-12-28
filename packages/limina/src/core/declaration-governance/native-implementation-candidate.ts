import { normalizeAbsolutePath } from '#utils/path';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { currentProfile } from '../../application/analysis/observability';
import { observeWork, profileContextScope } from '../analysis-profile';
import { traceProgramCreation } from '../incremental-program';
import { nativeFingerprint } from '../typescript-semantic/native-file-identity';
import { observedConfigSystem } from '../typescript-semantic/observed-resolution-host';
import { reserveProgram } from '../typescript-semantic/program-budget';
import { observeNativeReferenceMapping } from '../typescript-semantic/reference-redirect';
import type {
  DeclarationCandidateInput,
  DeclarationCandidateObservation,
} from './candidate';
import { DeclarationObservationUnavailable } from './candidate';

const require = createRequire(import.meta.url);

/** The compiler constructs its Reference Map from configuration metadata.
 * Keep the candidate roots/options intact, but grant no source/output reads:
 * output existence and type diagnostics do not prove a reference mapping. */
export function observeNativeImplementationCandidate(
  input: DeclarationCandidateInput,
): DeclarationCandidateObservation {
  const observer = currentProfile();
  const system = observedConfigSystem(ts, input.generatedConfig);
  const host = ts.createCompilerHost(input.parsed.options);
  host.readFile = (file) =>
    input.files.get(normalizeAbsolutePath(file)) ?? system.readFile(file);
  host.fileExists = (file) =>
    input.files.has(normalizeAbsolutePath(file)) || system.fileExists(file);
  host.getParsedCommandLine = (file) => {
    const parsed = ts.getParsedCommandLineOfConfigFile(
      file,
      {},
      {
        ...system,
        readFile: host.readFile,
        fileExists: host.fileExists,
        onUnRecoverableConfigFileDiagnostic: () => {
          throw new DeclarationObservationUnavailable(
            `Cannot read reference configuration: ${file}`,
          );
        },
      },
    );
    if (parsed === undefined || parsed.errors.length > 0)
      throw new DeclarationObservationUnavailable(
        `Cannot parse reference configuration: ${file}`,
      );
    return parsed;
  };
  host.getSourceFile = (): undefined => {
    // Only configuration parsing may read file content in this observer.
  };
  const start = performance.now();
  const scope = profileContextScope(observer, {
    instance: input,
    configPath: input.sourceConfig,
    checker: input.checker,
    provider: 'typescript',
    role: 'implementation-reference',
  });
  const budget = reserveProgram(input.parsed.fileNames, undefined, true);
  try {
    const program = observeWork(
      observer,
      'native-program-create',
      () =>
        traceProgramCreation(
          () => ({
            category: 'implementation-reference',
            config: input.sourceConfig,
            role: 'implementation-reference',
            roots: input.parsed.fileNames,
            pass: 1,
          }),
          () =>
            ts.createProgram({
              rootNames: input.parsed.fileNames,
              options: input.parsed.options,
              projectReferences: input.parsed.projectReferences,
              host,
            }),
        ),
      scope,
      1,
    );
    input.metrics?.record({
      name: 'bounded-program-create',
      kind: 'implementation-reference',
      count: 1,
      durationMs: performance.now() - start,
    });
    return observation(
      input,
      (input.referenceInputs ?? []).map((file) => {
        const mapping = observeNativeReferenceMapping(program, file, ts);
        return {
          file,
          referenceConfig: mapping.referenceConfig ?? null,
          declarationOutput: mapping.declarationOutput ?? null,
          qualified: mapping.qualified,
        };
      }),
    );
  } finally {
    budget?.release();
  }
}

function observation(
  input: DeclarationCandidateInput,
  mappings: DeclarationCandidateObservation['mappings'],
): DeclarationCandidateObservation {
  return {
    authority: {
      checker: input.checker,
      adapter: 'typescript-reference-candidate-v1',
      toolchain: nativeFingerprint([require.resolve('typescript'), ts.version]),
      executionEntry: require.resolve('typescript/bin/tsc'),
    },
    contextId: nativeFingerprint([
      input.generatedConfig,
      input.parsed.fileNames,
      input.parsed.projectReferences,
    ]),
    compilerVersion: ts.version,
    sources: [],
    requests: [],
    mappings,
  };
}
