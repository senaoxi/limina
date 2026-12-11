import { readAnalysisInput } from '#utils/analysis-input';
import { isInsideNodeModules, isPathInsideDirectory } from '#utils/path';
import { readPhysicalFileBinding } from '#utils/physical-file-identity';
import { readSourceConfigText } from '#utils/source-config-text';
import { createHash } from 'node:crypto';
import path from 'pathe';
import ts from 'typescript';
import { AnalysisInputDriftError } from '../analysis-cache/contracts';
import {
  EpochInputReplay,
  type EpochInputs,
} from '../analysis-cache/epoch-inputs';
import { compilerFileKey } from '../typescript-semantic/compiler-coverage';
import { effectiveCompilerOptions } from '../typescript-semantic/compiler-options';
import { nativeHostContract } from '../typescript-semantic/compiler-path-key';
import type { TypeScriptSemanticProject } from '../typescript-semantic/contracts';
import { nativeFingerprint } from '../typescript-semantic/native-file-identity';
import {
  type ModuleProjectionCache,
  validateModuleProjection,
} from './module-projection';
import {
  nativeAnalysisContexts,
  nativeAnalysisInputReceipt,
  nativeQueries,
} from './native-analysis-payload';
import type { GeneratedGraphPreparationState } from './prepare-state';
import { withProjectionEvidence } from './projection-evidence';
import type { SourceProject } from './types';

interface EquivalenceInput {
  project: SourceProject;
  output: TypeScriptSemanticProject;
  owners: ReadonlyMap<string, SourceProject>;
  state: GeneratedGraphPreparationState;
  outputInputs: EpochInputs;
  moduleProjectionCache?: ModuleProjectionCache;
}

function hasPlainCompilerOptions(
  source: ts.CompilerOptions,
  output: ts.CompilerOptions,
): boolean {
  const qualified = nativeFingerprint({
    composite: true,
    incremental: true,
    declaration: true,
    strict: true,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ES2020,
    rootDir: source.rootDir,
    lib: ['lib.es2020.d.ts'],
    libReplacement: false,
    types: [],
    typeRoots: [],
    noEmit: false,
    emitDeclarationOnly: false,
  });
  return [source, output].every(
    (options) =>
      // These output paths do not affect relative requests within the closed roots.
      nativeFingerprint({
        ...effectiveCompilerOptions(options),
        configFilePath: undefined,
        tsBuildInfoFile: undefined,
        declarationMap: undefined,
        outDir: undefined,
        declarationDir: undefined,
        noEmit: options.noEmit ?? false,
        emitDeclarationOnly: options.emitDeclarationOnly ?? false,
      }) === qualified,
  );
}

function hasPhysicalRoots(
  { project, owners }: EquivalenceInput,
  roots: ReadonlySet<string>,
): boolean {
  const rootDirectory = project.options.rootDir;
  const config = project.configClosure[0];
  if (
    rootDirectory === undefined ||
    project.configClosure.length !== 1 ||
    config?.filePath !== project.configPath ||
    roots.size === 0 ||
    roots.size !== project.ownedFileNames.length ||
    !path.isAbsolute(rootDirectory) ||
    project.ownedFileNames.some((file) => !roots.has(file)) ||
    new Set(project.fileNames.map(compilerFileKey)).size !==
      project.fileNames.length
  )
    return false;

  const text = readSourceConfigText(project.configPath);
  return (
    text !== undefined &&
    createHash('sha256').update(text).digest('hex') === config.contentHash &&
    isCanonicalInput(project.configPath) &&
    project.fileNames.every(
      (file) =>
        /(?<!\.d)\.ts$/u.test(file) &&
        isPathInsideDirectory(file, rootDirectory) &&
        !isInsideNodeModules(file) &&
        owners.get(compilerFileKey(file)) === project &&
        isCanonicalInput(file),
    )
  );
}

function isCanonicalInput(file: string): boolean {
  const binding = readAnalysisInput(
    file,
    () => readPhysicalFileBinding(file),
    'file-binding',
  );
  return binding.state === 'verified' && binding.canonicalPath === file;
}

export async function proveNativeOutputEquivalence(
  input: EquivalenceInput,
): Promise<
  | {
      sourceContextId: string;
      sourceInputs: EpochInputs;
      stagedFiles: readonly string[];
    }
  | undefined
> {
  const { project, output, state, outputInputs } = input;
  const coverage = state.sourceConfigCoverage;
  const overlay = output.virtualFiles ?? new Map<string, string>();
  if (
    coverage === undefined ||
    ts.version !== '6.0.3' ||
    project.checkerName !== 'tsc' ||
    project.virtualFiles?.size ||
    project.references.size > 0 ||
    project.outputReferences.size > 0 ||
    project.sourceConfigReferences.length > 0 ||
    output.projectReferences?.length ||
    !hasPlainCompilerOptions(project.options, output.options)
  )
    return undefined;

  const rootIdentity = nativeFingerprint(project.fileNames);
  const rootDirectory = project.options.rootDir;
  if (
    rootDirectory === undefined ||
    rootIdentity !== nativeFingerprint(output.fileNames) ||
    overlay.has(project.configPath) ||
    overlay.keys().some((file) => isPathInsideDirectory(file, rootDirectory))
  )
    return undefined;
  const roots = new Set(project.fileNames);
  if (!outputInputs.collect(() => hasPhysicalRoots(input, roots)))
    return undefined;

  const optionIdentity = nativeFingerprint(
    effectiveCompilerOptions(project.options),
  );
  const coverageIdentity = nativeFingerprint(coverage);
  const hostContract = nativeHostContract();
  const noReferences = nativeFingerprint([]);
  const source = state.dependencyAnalysis.nativeEvidence
    ?.values()
    .flatMap((entry) =>
      nativeAnalysisContexts(entry).map((context) => ({ entry, context })),
    )
    .find(
      ({ context }) =>
        context.authority.phase === 'locked' &&
        context.authority.family === 'typescript' &&
        context.inputs.config === project.configPath &&
        context.inputs.sourceConfig === project.configPath &&
        context.inputs.hostContract === hostContract &&
        context.inputs.typescriptVersion === ts.version &&
        context.inputs.coverage === coverageIdentity &&
        context.inputs.roots === rootIdentity &&
        context.inputs.options === optionIdentity &&
        context.inputs.rawReferences === noReferences,
    );
  if (
    source === undefined ||
    source.entry.collection.execution !== 'completed' ||
    source.entry.collection.traversal !== 'complete-within-boundary' ||
    source.entry.collection.compilationRelations !== 'determined'
  )
    return undefined;

  const receipt = nativeAnalysisInputReceipt(source.entry);
  if (
    receipt?.configPath !== project.configPath ||
    receipt.inputs.hasAffectedOutput(new Set(overlay.keys()))
  )
    return undefined;
  let projection:
    | { sourceContextId: string; stagedFiles: readonly string[] }
    | undefined;
  const status = await withProjectionEvidence(
    state.dependencyAnalysis,
    [source],
    () => {
      const selection = nativeQueries.plainModules(
        source.entry,
        roots,
        project.options,
        new Set(state.dependencyAnalysis.inactiveDeclarationRequests),
      );
      if (selection === undefined) return;
      try {
        const validated = outputInputs.collect(() =>
          validateModuleProjection({
            sourceConfig: project.configPath,
            generatedConfig: output.configPath,
            parsed: {
              options: output.options,
              fileNames: [...output.fileNames],
              errors: [],
            },
            files: state.writeContext.files,
            requests: selection.requests,
            cache: input.moduleProjectionCache,
          }),
        );
        projection = {
          sourceContextId: selection.sourceContextId,
          stagedFiles: validated?.stagedFiles ?? [],
        };
      } catch (error) {
        if (error instanceof AnalysisInputDriftError) throw error;
      }
    },
  );
  if (status === 'unavailable' || projection === undefined) return undefined;

  const replay = new EpochInputReplay({ strictConfigContents: true });
  await receipt.inputs.assertStable(undefined, replay);
  await outputInputs.assertStable(undefined, replay);
  return {
    ...projection,
    sourceInputs: receipt.inputs,
  };
}
