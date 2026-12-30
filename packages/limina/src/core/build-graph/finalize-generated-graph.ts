import type {
  ResolvedCheckerConfig,
  ResolvedLiminaInputs,
} from '#config/runner';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import { shadowComparison, workflowMode } from '#utils/workflow-mode';
import { readFile } from 'node:fs/promises';
import path from 'pathe';
import type { LiminaArtifactNamespace } from '../../domain/artifacts/namespace';
import { createRevisionedArtifactPlan } from '../../domain/artifacts/plan';
import { captureIncumbentManifest } from './artifact-file-bytes';
import {
  createOwnedArtifactLedger,
  removeStaleGeneratedFiles,
} from './artifact-ledger';
import {
  stageGeneratedByteSource,
  writeGeneratedContent,
  writeGeneratedJson,
} from './artifact-writer';
import { compareDependencyEdges } from './dependency-edge-order';
import type { prepareGeneratedKnipPackageConfigs } from './generated-knip';
import { generatedManifestPath } from './generated/paths';
import {
  createDependencyEdgeManifest,
  createManifest,
  createManifestSections,
} from './manifest';
import { mergeManifestEdges } from './manifest-edge-merge';
import {
  declarationBindingRows,
  prepareManifestByteSource,
  projectManifestConsumerBindings,
} from './manifest-stream';
import { generatedGraphManifestVersion } from './manifest-version';
import {
  getMaterializationLedgerRelativePath,
  readMaterializationStateSnapshot,
} from './materialization-state';
import type { GeneratedGraphPreparationState } from './prepare-state';
import { stringifyJson } from './problems';
import { createResult } from './result';
import { planScopedCheckArtifacts } from './scoped-check-artifacts';
import type { SvelteConsumerView } from './svelte-consumer-view';
import type {
  GeneratedDependencyEdge,
  GeneratedTsconfigGraphManifest,
  PreparedTsconfigGraph,
} from './types';

type GeneratedKnipPreparation = ReturnType<
  typeof prepareGeneratedKnipPackageConfigs
>;

function getManifestPath(config: ResolvedLiminaInputs): string {
  return normalizeAbsolutePath(
    path.join(config.rootDir, generatedManifestPath),
  );
}

function projectShadowManifestBytes(options: {
  input: Parameters<typeof createManifestSections>[0] & {
    dependencyEdges: readonly GeneratedDependencyEdge[];
  };
  consumerView?: Readonly<Pick<SvelteConsumerView, 'bindings' | 'receipt'>>;
}): string {
  const { rootDir } = options.input;
  const dependencyEdges = options.input.dependencyEdges
    .map((edge, originalSeq) => ({ edge, originalSeq }))
    .sort(
      (left, right) =>
        compareDependencyEdges(left.edge, right.edge) ||
        left.originalSeq - right.originalSeq,
    )
    .map(({ edge }) => createDependencyEdgeManifest(edge, rootDir));
  const manifest: GeneratedTsconfigGraphManifest = {
    ...createManifestSections(options.input),
    dependencyEdges,
  };
  const view = options.consumerView;
  if (view !== undefined) {
    const { identity: receipt } = view.receipt;
    manifest.declarationBindings = Array.from(
      view.bindings.values(),
      (binding) => ({
        sourceConfig: path.relative(rootDir, binding.sourceConfig),
        sourceFile: path.relative(rootDir, binding.sourceFile),
        outputFile: path.relative(rootDir, binding.outputFile),
        mirrorFile: path.relative(rootDir, binding.mirrorFile),
        contentIdentity: binding.contentIdentity,
        receipt,
      }),
    );
  }
  return stringifyJson(manifest);
}

export async function finalizeGeneratedGraph(options: {
  artifactNamespace: LiminaArtifactNamespace;
  checkers: ResolvedCheckerConfig[];
  config: ResolvedLiminaInputs;
  generatedKnip: GeneratedKnipPreparation;
  state: GeneratedGraphPreparationState;
}): Promise<PreparedTsconfigGraph> {
  const scope = options.state.outputSelection?.scope;
  const materializationLedgerRelativePath =
    getMaterializationLedgerRelativePath(scope);
  const auxiliaryArtifacts = scope
    ? []
    : await planScopedCheckArtifacts(options.state, options.artifactNamespace);
  const manifestPath = scope
    ? normalizeAbsolutePath(
        path.join(
          options.artifactNamespace.rootDir,
          scope.directory,
          'build-manifest.json',
        ),
      )
    : options.state.purpose === 'producer-build'
      ? normalizeAbsolutePath(
          path.join(
            options.artifactNamespace.rootDir,
            'producer-manifest.json',
          ),
        )
      : getManifestPath(options.config);
  const manifestInput = {
    purpose: options.state.purpose,
    checkerEntries: options.state.checkerEntries,
    checkers: options.checkers,
    configToOutputBuildByChecker: options.state.configToOutputBuildByChecker,
    generatedKnipDiagnostics: options.generatedKnip.diagnostics,
    generatedKnipPackageConfigs: options.generatedKnip.configs.map(
      (entry) => entry.config,
    ),
    governedSourcesByChecker: options.state.governedSourcesByChecker,
    ownedArtifacts: createOwnedArtifactLedger({
      artifactNamespace: options.artifactNamespace,
      expectedFiles: options.state.writeContext.expectedFiles,
      manifestPath,
    }),
    ownershipPlan: options.state.checkerOwnershipPlan,
    projectsByChecker: options.state.projectsByChecker,
    dependencyEdges: options.state.dependencyEdges,
    rootDir: options.config.rootDir,
    sourceToBuildByChecker: options.state.sourceToBuildByChecker,
  };
  const isStreamManifest = workflowMode() === 'active';
  if (isStreamManifest) mergeManifestEdges(options.state.dependencyEdges);
  const fields = isStreamManifest
    ? createManifestSections(manifestInput)
    : undefined;
  const { rootDir } = options.config;
  const { dependencyEdges, checkerOwnershipPlan, svelteConsumerView } =
    options.state;
  const manifest: GeneratedTsconfigGraphManifest =
    isStreamManifest && fields !== undefined
      ? {
          ...fields,
          get dependencyEdges() {
            return dependencyEdges.map((edge) =>
              createDependencyEdgeManifest(edge, rootDir),
            );
          },
        }
      : createManifest(manifestInput);
  const consumerView = projectManifestConsumerBindings(svelteConsumerView);
  if (consumerView !== undefined) {
    if (fields === undefined)
      manifest.declarationBindings = [
        ...declarationBindingRows(consumerView, rootDir),
      ];
    else
      Object.defineProperty(manifest, 'declarationBindings', {
        enumerable: true,
        get: () => [...declarationBindingRows(consumerView, rootDir)],
      });
  }
  const baseState = await readMaterializationStateSnapshot(
    options.artifactNamespace,
    scope,
  );
  const previousOwnedPaths = baseState.ownedPaths.map((relativePath) =>
    normalizeAbsolutePath(
      path.join(options.artifactNamespace.rootDir, relativePath),
    ),
  );
  if (scope !== undefined) {
    await writeGeneratedJson({
      context: options.state.writeContext,
      filePath: manifestPath,
      value: {
        version: generatedGraphManifestVersion,
        generatedBy: 'limina',
        target: path.relative(rootDir, scope.sourceConfigPath),
        checker: scope.checkerName,
        configToOutputBuild:
          manifest.checkers[scope.checkerName].configToOutputBuild,
        ownedArtifacts: manifestInput.ownedArtifacts,
      },
    });
  } else if (fields === undefined) {
    await writeGeneratedJson({
      context: options.state.writeContext,
      filePath: manifestPath,
      value: manifest,
    });
  } else {
    const staged = prepareManifestByteSource({
      fields,
      edges: dependencyEdges,
      root: rootDir,
      ownershipPlan: checkerOwnershipPlan,
      consumerView,
      ownedArtifacts: manifestInput.ownedArtifacts,
      view: manifest,
    });
    stageGeneratedByteSource({
      ...staged,
      context: options.state.writeContext,
      filePath: manifestPath,
    });
  }
  if (scope === undefined && workflowMode() === 'shadow') {
    let hasMatchingBytes: boolean;
    try {
      const bytes = projectShadowManifestBytes({
        input: manifestInput,
        consumerView: options.state.svelteConsumerView,
      });
      hasMatchingBytes =
        bytes === options.state.writeContext.files.get(manifestPath);
    } catch {
      hasMatchingBytes = false;
    }
    shadowComparison('manifest', hasMatchingBytes);
  }
  const ledgerPath = normalizeAbsolutePath(
    path.join(
      options.artifactNamespace.rootDir,
      materializationLedgerRelativePath,
    ),
  );
  options.state.writeContext.expectedFiles.add(ledgerPath);
  if (options.state.purpose === 'producer-build') {
    // A partial preparation may update its files, never retire another phase's files.
    for (const file of previousOwnedPaths) {
      if (
        options.state.writeContext.expectedFiles.has(file) ||
        file ===
          path.join(
            options.artifactNamespace.rootDir,
            materializationLedgerRelativePath,
          )
      )
        continue;
      try {
        if (isStreamManifest && file === getManifestPath(options.config)) {
          stageGeneratedByteSource({
            ...captureIncumbentManifest(file),
            context: options.state.writeContext,
            filePath: file,
          });
        } else
          await writeGeneratedContent({
            context: options.state.writeContext,
            filePath: file,
            content: await readFile(file, 'utf8'),
          });
      } catch (error) {
        if (
          !(
            error instanceof Error &&
            'code' in error &&
            error.code === 'ENOENT'
          )
        )
          throw error;
      }
    }
  } else
    await removeStaleGeneratedFiles({
      context: options.state.writeContext,
      previousOwnedPaths,
    });
  // Mutation ownership is independent from publication of a complete graph.
  await writeGeneratedJson({
    context: options.state.writeContext,
    filePath: ledgerPath,
    value: {
      version: generatedGraphManifestVersion,
      generatedBy: 'limina',
      ownedArtifacts: [...options.state.writeContext.expectedFiles]
        .map((file) => path.relative(options.artifactNamespace.rootDir, file))
        .sort(compareCodeUnits),
    },
  });
  const artifactPlan = createRevisionedArtifactPlan(
    options.artifactNamespace,
    options.state.writeContext.changes,
    {
      scope,
      baseOwnedPaths: previousOwnedPaths,
      baseRevision: baseState.revision,
      ownedPaths: [...options.state.writeContext.expectedFiles],
    },
  );
  const result = createResult({
    purpose: options.state.purpose,
    artifactPlan,
    changed: options.state.writeContext.changed,
    checkers: options.checkers,
    generatedFiles: options.state.writeContext.files,
    governedSourcesByChecker: options.state.governedSourcesByChecker,
    manifest,
    ...(isStreamManifest && { dependencyEdges: options.state.dependencyEdges }),
    manifestPath,
    outputDeclarationCopiesByChecker:
      options.state.outputDeclarationCopiesByChecker,
    ownershipPlan: options.state.checkerOwnershipPlan,
    rootDir: options.config.rootDir,
  });
  return {
    ...result,
    auxiliaryArtifacts,
    outputProjections: options.state.projectsByChecker
      .values()
      .flatMap((projects) =>
        projects.flatMap((project) => project.outputProjections ?? []),
      )
      .toArray(),
    typeInputProjections: options.state.projectsByChecker
      .values()
      .flatMap((projects) =>
        projects.flatMap((project) => project.typeInputProjections ?? []),
      )
      .toArray(),
    libraryProjections: options.state.projectsByChecker
      .values()
      .flatMap((projects) =>
        projects.flatMap((project) => project.libraryProjections ?? []),
      )
      .toArray(),
  };
}
