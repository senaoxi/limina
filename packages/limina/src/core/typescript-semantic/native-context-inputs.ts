import { isNativeTypeScriptProjectInput } from '#checkers';
import { readAnalysisInput } from '#utils/analysis-input';
import { configFileStamp } from '#utils/config-file-stamp';
import { digestFile } from '#utils/file-digest';
import {
  type ResidentAnalysis,
  residentAnalysis,
} from '#utils/resident-analysis';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import ts from 'typescript';
import type { NativeEvidenceContext } from '../../domain/analysis/native-context';
import type { SourceConfigCoverageIndex } from '../../domain/analysis/native-coverage';
import { preparePhysicalTypeScriptContentObservation } from '../analysis-cache/epoch-inputs';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import { BoundedResolutionQueries } from './bounded-resolution-queries';
import type { TypeScriptSemanticProject } from './contracts';
import { nativeFingerprint } from './native-file-identity';
import type { NativeProgramObservationOptions } from './native-observation-adapter';
import { createNativeObservationContext } from './native-observation-context';
import { NativeObservationError } from './native-observation-failure';

const require = createRequire(import.meta.url);

interface CompilerImplementationRecord {
  path: string;
  stamp: string;
  fingerprint: string;
  observe(): void;
}

const compilerImplementations = new WeakMap<
  NativeAnalysisCache,
  CompilerImplementationRecord
>();
// A new selected epoch may borrow the last live physical read. It must
// check the current stamp and register the read (including path bindings)
// in its own scope. The session itself does not retain the compiler text.
const residentImplementations = new WeakMap<
  ResidentAnalysis,
  WeakRef<CompilerImplementationRecord>
>();
const uncachedCompilerImplementation: {
  current?: CompilerImplementationRecord;
} = {};

/**
Actual loaded baseline and input identity, independent of final Checker startup.
*/
export function nativeContextInputs(
  input: TypeScriptSemanticProject,
  cache?: NativeAnalysisCache,
): NativeProgramObservationOptions & { captureStagedOutput: boolean } {
  const project = {
    ...input,
    fileNames: input.fileNames.filter(isNativeTypeScriptProjectInput),
  };
  const coverage =
    project.workspaceSourceBoundary.sourceConfigCoverage ??
    unavailableCoverage(project);
  const typescriptImplementation = compilerImplementation(cache);
  const sourceVersion = nativeFingerprint(
    project.fileNames.map((file) => [file, rootVersion(file, project, cache)]),
  );
  const authority = nativeAuthority(project);
  const canReuse = cache !== undefined && cache.supports(project, ts);
  const isStagedOutput = project.stagedOutputIdentity !== undefined;
  return {
    project,
    coverage,
    captureStagedOutput: canReuse && isStagedOutput,
    // The output context retains its actual Host reads. Source queries use
    // the independent physical resolver cache and its per-request traces.
    queries:
      canReuse && !isStagedOutput
        ? new BoundedResolutionQueries(cache, project)
        : undefined,
    context: createNativeObservationContext({
      project,
      coverage,
      sourceVersion,
      authority,
      epoch: coverage.inputVersion,
      collectionId: randomUUID(),
      typescriptVersion: ts.version,
      typescriptImplementation,
      toolchain: nativeFingerprint([process.execPath, process.versions]),
    }),
  };
}

function compilerImplementation(cache?: NativeAnalysisCache): string {
  const path = require.resolve('typescript');
  const stamp = configFileStamp(path);
  const resident = cache?.allowResidentReuse ? residentAnalysis() : undefined;
  const prior =
    cache === undefined
      ? uncachedCompilerImplementation.current
      : (compilerImplementations.get(cache) ??
        (resident && residentImplementations.get(resident)?.deref()));
  if (stamp !== undefined && prior?.path === path && prior.stamp === stamp) {
    prior.observe();
    if (cache) compilerImplementations.set(cache, prior);
    return prior.fingerprint;
  }
  const input = preparePhysicalTypeScriptContentObservation(path, stamp);
  input.observe();
  const fingerprint = implementationFingerprint(path, input.value);
  if (input.configStamp !== undefined) {
    const record: CompilerImplementationRecord = {
      path,
      stamp: input.configStamp,
      fingerprint,
      observe: input.observe,
    };
    if (cache === undefined) uncachedCompilerImplementation.current = record;
    else compilerImplementations.set(cache, record);
    if (resident) residentImplementations.set(resident, new WeakRef(record));
  }
  return fingerprint;
}

function implementationFingerprint(
  path: string,
  content: string | undefined,
): string {
  if (content === undefined)
    throw new NativeObservationError(
      'file-read',
      `Cannot read the loaded TypeScript implementation: ${path}`,
    );
  return nativeFingerprint([path, content]);
}

function rootVersion(
  file: string,
  project: TypeScriptSemanticProject,
  cache: NativeAnalysisCache | undefined,
): string | null {
  const virtual = project.virtualFiles?.get(file);
  if (virtual !== undefined) return nativeFingerprint(virtual);
  return readAnalysisInput(file, () => ts.sys.fileExists(file), 'file')
    ? readAnalysisInput(
        file,
        () => cache?.inputs.sourceDigest(file) ?? digestFile(file).hash,
        'source-digest',
      )
    : null;
}

function nativeAuthority(
  project: TypeScriptSemanticProject,
): NativeEvidenceContext['authority'] {
  if (project.analysisBinding?.phase === 'locked')
    return {
      phase: 'locked',
      family: 'typescript',
      selectionEvidenceIds: [
        nativeFingerprint(['native-baseline', project.analysisBinding]),
      ],
    };
  return { phase: 'pending', baseline: 'typescript' };
}

function unavailableCoverage(
  project: TypeScriptSemanticProject,
): SourceConfigCoverageIndex {
  const id = nativeFingerprint(['unavailable-universe', project.configPath]);
  return {
    inputVersion: 'unavailable',
    configurations: [],
    universe: {
      id,
      revision: id,
      scopeFingerprint: id,
      inputVersion: 'unavailable',
      selectionEvidenceId: 'source-config-universe-not-provided',
      sourceConfigIds: [],
      discovery: 'open',
    },
  };
}
