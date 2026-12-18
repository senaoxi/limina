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
import { digestFile, verifiedCheckFileDigest } from '#utils/file-digest';
import { preparePhysicalPathBatch } from '#utils/physical-file-identity';
import { existsSync } from 'node:fs';
import path from 'pathe';
import type { WorkspaceDependencyDeclaration } from '../core/packages/authority';
import type { ValidatedWorkspaceContext } from '../core/workspace/validated-context';
import {
  computeWorkspaceDigest,
  hashGovernanceInput,
} from '../governance/digests';
import type { SourceVerdictCacheData } from '../governance/verdict-cache';
import { getSourceOwnerIdentity } from './import-authority-grants';
import {
  getRootKnipConfigPath,
  observeRootKnipConfigFile,
} from './knip/root-config';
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
      : (verified?.verifiedContentDigest(file, before) ??
        verifiedCheckFileDigest(file, before));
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
    ...inputs.workspacePackages.map((owner) =>
      path.join(owner.directory, 'package.json'),
    ),
    ...[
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
    rootKnipConfigDigest: observeRootKnipConfigFile(
      getRootKnipConfigPath(inputs.config),
      inputs.verified,
    ),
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

export function computeSourceImportPolicyDigests(options: {
  readonly config: ResolvedLiminaConfig;
  readonly entries: readonly {
    readonly checkerNames: readonly string[];
    readonly configPath: string;
    readonly resolverConfigPath: string;
  }[];
  readonly packageOwners: readonly PackageOwner[];
  readonly solutionConfigPaths: Iterable<string>;
  readonly sourceConfigPaths: Iterable<string>;
  readonly workspaceDigest: string;
}): Map<string, string> {
  const { config, entries, packageOwners, workspaceDigest } = options;
  // Hash the original patterns. Compiled matcher functions cannot distinguish
  // two grants with different include patterns after serialization.
  const policy = hashGovernanceInput({
    allow: config.source?.importAuthority?.allow,
    forbidCrossPackageRelativeImports:
      config.source?.forbidCrossPackageRelativeImports,
    ownerIdentities: packageOwners
      .map((owner) => getSourceOwnerIdentity({ config, owner }))
      .sort(compareCodeUnits),
    rootDir: config.rootDir,
    rules: config.source?.rules,
    runtimeModules: config.source?.runtimeModules,
    solutionConfigPaths: [...options.solutionConfigPaths].sort(
      compareCodeUnits,
    ),
    sourceConfigPaths: [...options.sourceConfigPaths].sort(compareCodeUnits),
    workspaceDigest,
  });
  const imports = new Map<string, string>();
  for (const { configPath, resolverConfigPath, checkerNames } of entries) {
    imports.set(
      configPath,
      hashGovernanceInput({
        configPath,
        resolverConfigPath,
        checkerNames,
        policy,
      }),
    );
  }
  return imports;
}

function sourcePlanEvidence(inputs: SourceInputs): SourceProjectEvidence {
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
  const imports = computeSourceImportPolicyDigests({
    config,
    entries: entries.map(({ project, checkerNames }) => ({
      checkerNames,
      configPath: project.configPath,
      resolverConfigPath: project.resolverConfigPath,
    })),
    packageOwners: inputs.packageOwners,
    solutionConfigPaths: generatedGraph.ownershipPlan.solutions.keys(),
    sourceConfigPaths: generatedGraph.ownershipPlan.typeConfigs.keys(),
    workspaceDigest,
  });
  const ownership = new Map<string, string>();
  for (const {
    project,
    fileNames,
    checkerNames,
    companionFileNames,
  } of entries) {
    const { configPath, resolverConfigPath } = project;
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

export function prepareSourcePlan(
  inputs: SourceInputs,
  previous: SourceVerdictCacheData | undefined,
): {
  evidence: SourceProjectEvidence;
  known: ReadonlyMap<string, string>;
  compactEvidence: SourceReuseEvidence | undefined;
} {
  const evidence = sourcePlanEvidence(inputs);
  const known = new Map<string, string>();
  for (const [configPath, digest] of evidence.imports) {
    const cached = previous?.importAuthority[configPath];
    if (cached?.digest === digest) known.set(configPath, cached.factsDigest);
  }
  return {
    evidence,
    known,
    compactEvidence:
      known.size === inputs.entries.length
        ? compactSourceEvidence(evidence, previous)
        : undefined,
  };
}
