import { isSourceKnipEnabled, type ResolvedLiminaConfig } from '#config/runner';
import {
  collectGeneratedSourceConfigPaths,
  collectGovernedSourceConfigPaths,
  type GeneratedTsconfigGraphResult,
} from '#core/build-graph/runner';
import type { PackageOwner, WorkspacePackage } from '#core/workspace/actions';
import { observeAnalysisRead, readAnalysisInput } from '#utils/analysis-input';
import { compareCodeUnits } from '#utils/collections';
import { configFileStamp, readStampedConfig } from '#utils/config-file-stamp';
import { digestFile } from '#utils/file-digest';
import { preparePhysicalPathBatch } from '#utils/physical-file-identity';
import { existsSync } from 'node:fs';
import path from 'pathe';
import {
  type EpochInputReplay,
  EpochInputs,
} from '../core/analysis-cache/epoch-inputs';
import { prepareSourceProjectEntries } from '../core/facts/source-projects';
import type { WorkspaceDependencyDeclaration } from '../core/packages/authority';
import type { ValidatedWorkspaceContext } from '../core/workspace/validated-context';
import {
  computeWorkspaceDigest,
  hashGovernanceInput,
} from '../governance/digests';
import {
  canUseVerdictCache,
  readVerdictCache,
  type SourceVerdictCacheData,
  verdictCacheRevision,
} from '../governance/verdict-cache';
import type { LiminaPreflightManager } from '../preflight';
import { getSourceOwnerIdentity } from './import-authority-grants';
import { collectKnipConfigClosure } from './knip/routing';
import type { SourceProjectEntry } from './source-types';

interface SourceProjectEvidence {
  readonly mode: 'projects';
  readonly imports: ReadonlyMap<string, string>;
  readonly ownership: ReadonlyMap<string, string>;
  readonly tsconfig: string;
  readonly knip?: string;
}

interface SourceReuseEvidence {
  readonly mode: 'reuse';
  readonly tsconfig: string;
  readonly knip?: string;
  readonly projects: number;
  readonly importChecks: number;
  readonly importFiles: number;
  readonly ownershipChecks: number;
}

export type SourcePlanEvidence = SourceProjectEvidence | SourceReuseEvidence;

interface SourceInputs {
  readonly config: ResolvedLiminaConfig;
  readonly generatedGraph: GeneratedTsconfigGraphResult;
  readonly entries: readonly SourceProjectEntry[];
  readonly workspaceContext: ValidatedWorkspaceContext;
  readonly workspacePackages: readonly WorkspacePackage[];
  readonly packageOwners: readonly PackageOwner[];
  readonly workspaceDependencyDeclarations: readonly WorkspaceDependencyDeclaration[];
  readonly verified?: {
    verifiedContentDigest(file: string, stamp: string): string | undefined;
  };
}

function fileDigest(file: string): string | undefined {
  try {
    return digestFile(file).hash;
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      ['ENOENT', 'ENOTDIR'].includes(String(error.code))
    )
      return undefined;
    throw error;
  }
}

function observeFile(
  file: string,
  verified: SourceInputs['verified'],
): string | undefined {
  const read = () => fileDigest(file);
  const before = configFileStamp(file);
  const known =
    before === undefined
      ? undefined
      : verified?.verifiedContentDigest(file, before);
  const { value, configStamp } =
    known === undefined
      ? readStampedConfig(file, read, before)
      : { value: known, configStamp: before };
  observeAnalysisRead({
    path: file,
    key: JSON.stringify(['source-input', file]),
    configStamp,
    value,
    read,
  });
  return value;
}

function knipDigest(
  inputs: SourceInputs,
  membership: string,
  workspaceDigest: string,
): string {
  const root = inputs.workspaceContext.workspaceRootDir;
  const paths = new Set(
    inputs.entries.flatMap((entry) => [
      entry.project.configPath,
      ...entry.fileNames,
    ]),
  );
  const { generatedFiles, generatedKnipConfigs } = inputs.generatedGraph;
  const configs = collectKnipConfigClosure(
    generatedKnipConfigs.flatMap((config) => config.references),
    generatedFiles,
  );
  for (const file of configs) paths.add(file);
  preparePhysicalPathBatch(paths);
  for (const file of [
    ...inputs.workspaceContext.descriptorCandidates.map((entry) => entry.path),
    ...inputs.workspacePackages.flatMap((owner) => [
      path.join(owner.directory, 'package.json'),
      path.join(owner.directory, '.gitignore'),
    ]),
    ...[
      '.gitignore',
      'pnpm-lock.yaml',
      'package-lock.json',
      'yarn.lock',
      'bun.lock',
      'bun.lockb',
    ].map((file) => path.join(root, file)),
  ])
    paths.add(file);
  return hashGovernanceInput({
    generatedKnipConfigs: inputs.generatedGraph.generatedKnipConfigs,
    generatedKnipDiagnostics: inputs.generatedGraph.generatedKnipDiagnostics,
    knipConfig: inputs.config.source?.knip,
    membership,
    workspaceDigest,
    observedDigests: [...paths]
      .sort(compareCodeUnits)
      .map((file) => [
        file,
        generatedFiles.get(file) ?? observeFile(file, inputs.verified),
      ]),
  });
}

export function sourceConfigPaths(
  graph: GeneratedTsconfigGraphResult,
): string[] {
  return [
    ...new Set([
      ...collectGeneratedSourceConfigPaths(graph),
      ...collectGovernedSourceConfigPaths(graph),
    ]),
  ];
}

export function sourcePlanEvidence(
  inputs: SourceInputs,
): SourceProjectEvidence {
  const { config, entries, generatedGraph } = inputs;
  const workspaceDigest = computeWorkspaceDigest(inputs);
  const membership = hashGovernanceInput({
    checkers: generatedGraph.checkers,
    projects: entries.map(
      ({ project, fileNames, companionFileNames, checkerNames }) => [
        project.configPath,
        project.resolverConfigPath,
        project.configClosure,
        project.fileNames,
        project.ownedFileNames,
        fileNames,
        companionFileNames,
        checkerNames,
      ],
    ),
  });
  const tsconfig = hashGovernanceInput({
    configFiles: sourceConfigPaths(generatedGraph).map((file) => [
      file,
      observeFile(file, inputs.verified),
    ]),
    membership,
    sourceConfig: config.source,
    workspaceDigest,
  });
  // Hash the original patterns. Compiled matcher functions cannot distinguish
  // two grants with different include patterns after serialization.
  const policy = hashGovernanceInput({
    allow: config.source?.importAuthority?.allow,
    forbidCrossPackageRelativeImports:
      config.source?.forbidCrossPackageRelativeImports,
    ownerIdentities: inputs.packageOwners
      .map((owner) => getSourceOwnerIdentity({ config, owner }))
      .sort(compareCodeUnits),
    rootDir: config.rootDir,
    runtimeModules: config.source?.runtimeModules,
    workspaceDigest,
  });
  const imports = new Map<string, string>();
  const ownership = new Map<string, string>();
  for (const {
    project,
    fileNames,
    checkerNames,
    companionFileNames,
  } of entries) {
    const { configPath, resolverConfigPath } = project;
    imports.set(
      configPath,
      hashGovernanceInput({ configPath, checkerNames, policy }),
    );
    ownership.set(
      configPath,
      hashGovernanceInput({
        checkerNames,
        companionExists: readAnalysisInput(
          resolverConfigPath,
          () => existsSync(resolverConfigPath),
          'file',
        ),
        companionFileNames,
        configPath,
        fileNames,
        ownedFileNames: project.ownedFileNames,
        labelDiagnostic: project.labelDiagnostic,
        resolverConfigPath,
        sourceConfig: config.source,
        workspaceDigest,
      }),
    );
  }
  return {
    mode: 'projects',
    imports,
    ownership,
    tsconfig,
    knip: isSourceKnipEnabled(config)
      ? knipDigest(inputs, membership, workspaceDigest)
      : undefined,
  };
}

function compactSourceEvidence(
  evidence: SourceProjectEvidence,
  previous: SourceVerdictCacheData | undefined,
): SourceReuseEvidence | undefined {
  if (
    previous?.tsconfigGovernance?.digest !== evidence.tsconfig ||
    previous.knip?.digest !== evidence.knip
  )
    return undefined;
  let importChecks = 0;
  let importFiles = 0;
  let ownershipChecks = 0;
  for (const [configPath, digest] of evidence.ownership) {
    const ownership = previous.ownership[configPath];
    const imports = previous.importAuthority[configPath];
    if (!imports || ownership?.digest !== digest) return undefined;
    ownershipChecks += ownership.checks;
    importChecks += imports.checks;
    importFiles += Object.keys(imports.files).length;
  }
  return {
    mode: 'reuse',
    knip: evidence.knip,
    tsconfig: evidence.tsconfig,
    projects: evidence.ownership.size,
    importChecks,
    importFiles,
    ownershipChecks,
  };
}

interface SourcePlan {
  readonly entries: readonly SourceProjectEntry[];
  readonly known: ReadonlyMap<string, string>;
  readonly evidence: SourceProjectEvidence;
  readonly compactEvidence?: SourceReuseEvidence;
  readonly revision: string | undefined;
  assertStable(
    replay?: EpochInputReplay,
    outputs?: ReadonlySet<string>,
  ): Promise<void>;
}

export async function prepareSourcePlan(
  preflight: LiminaPreflightManager,
): Promise<SourcePlan> {
  const { config } = preflight;
  const scope = {
    config,
    enabled: canUseVerdictCache({
      config,
      force: preflight.isForcedAnalysis,
      hasCustomMocks: preflight.isUsingCustomProviders,
    }),
    namespace: preflight.artifactNamespace,
  };
  const previous = readVerdictCache<SourceVerdictCacheData>(scope, 'source');
  const generatedGraph = await preflight.ensureGeneratedGraph();
  const verified = preflight.getAnalysisCache()?.cache.inputs;
  const inputs = new EpochInputs(verified);
  const entries = await inputs.run(async () =>
    prepareSourceProjectEntries({
      generatedGraph,
      graphRoute: await preflight.ensureSourceGraphProjectExtensions(),
      pathIndex: await preflight.ensureWorkspacePathIndex(),
      providers: preflight.providers,
      rootDir: config.rootDir,
      workspaceLookup: await preflight.ensureWorkspaceLookupIndex(),
    }),
  );
  const workspaceContext = await preflight.ensureWorkspaceValidated();
  const workspacePackages = await preflight.ensureWorkspacePackages();
  const packageOwners = await preflight.ensurePackageOwners();
  const workspaceDependencyDeclarations =
    await preflight.ensureWorkspaceDependencyDeclarations();
  const evidence = inputs.run(() =>
    sourcePlanEvidence({
      config,
      generatedGraph,
      entries,
      workspaceContext,
      workspacePackages,
      packageOwners,
      workspaceDependencyDeclarations,
      verified,
    }),
  );
  const known = new Map<string, string>();
  for (const [configPath, digest] of evidence.imports) {
    const cached = previous?.importAuthority[configPath];
    if (cached?.digest === digest) known.set(configPath, cached.factsDigest);
  }
  return {
    entries,
    evidence,
    known,
    compactEvidence:
      known.size === entries.length
        ? compactSourceEvidence(evidence, previous)
        : undefined,
    revision: verdictCacheRevision(scope, 'source'),
    assertStable: (replay, outputs) => inputs.assertStable(outputs, replay),
  };
}
