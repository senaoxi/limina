import {
  type CheckerProjectConfigCache,
  type CheckerProjectParseContext,
  isBuildCapablePreset,
  normalizeExtensions,
} from '#checkers';
import { getActiveCheckers, type ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { parseProject } from '#core/import-graph/context';
import { readJsonConfig } from '#core/tsconfig/actions';
import type { PackageOwner } from '#core/workspace/actions';
import { uniqueValues } from '#utils/collections';
import { toRelativePath } from '#utils/path';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import { isDeclarationFile } from '../core/import-graph/declaration-classifier';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { CheckCounter } from '../execution/stats';
import { createSourceDiagnosticFinding } from './finding-utilities';
import type { SourceFinding } from './findings';
import type {
  TsconfigGovernanceCollection,
  TsconfigScopeFacts,
} from './tsconfig-governance-types';
import { isReferenceOnlySolutionConfig } from './tsconfig-ownership-resolution';

interface CollectionOptions {
  config: ResolvedLiminaConfig;
  configPaths: string[];
  generatedGraph: GeneratedTsconfigGraphResult;
  projectConfigCache?: CheckerProjectConfigCache;
  workspaceLookup: WorkspaceLookupIndex;
}

function getSourceGovernanceContext(
  config: ResolvedLiminaConfig,
  generatedGraph: GeneratedTsconfigGraphResult,
): CheckerProjectParseContext {
  const checkers =
    generatedGraph.checkers.length > 0
      ? generatedGraph.checkers
      : getActiveCheckers(config);

  return {
    checkerPresets: uniqueValues(
      checkers.map((checker) =>
        isBuildCapablePreset(checker.name) ? checker.name : 'tsc',
      ),
    ),
    extensions: normalizeExtensions(
      checkers.flatMap((checker) => checker.extensions),
    ),
  };
}

function addMissingConfigOwnerFinding(options: {
  config: ResolvedLiminaConfig;
  configPath: string;
  findings: SourceFinding[];
}): void {
  const title = 'Tsconfig has no source owner';
  const reason =
    'every tsconfig*.json that governs modules must be assigned to its workspace source owner.';
  const lines = [
    `${title}:`,
    `  config: ${toRelativePath(options.config.rootDir, options.configPath)}`,
    `  reason: ${reason}`,
  ];

  options.findings.push(
    createSourceDiagnosticFinding({
      code: LIMINA_CHECK_ISSUE_CODES.sourceTsconfigGovernance,
      facts: { configPath: options.configPath, kind: 'config-missing-owner' },
      filePath: options.configPath,
      lines,
      reason,
      title,
    }),
  );
}

function getConfigOwnerPaths(options: {
  fileOwner: string | null;
  owner: Pick<PackageOwner, 'name' | 'packageJsonPath'>;
}): string[] {
  return options.fileOwner
    ? [options.owner.packageJsonPath, options.fileOwner]
    : [options.owner.packageJsonPath];
}

function getFileOwnerLines(options: {
  config: ResolvedLiminaConfig;
  fileOwner: string | null;
}): string[] {
  return options.fileOwner
    ? [
        `  file source owner: ${toRelativePath(options.config.rootDir, options.fileOwner)}`,
      ]
    : [];
}

function addConfigOwnerScopeFinding(options: {
  config: ResolvedLiminaConfig;
  configPath: string;
  fileName: string;
  fileOwner: string | null;
  findings: SourceFinding[];
  owner: Pick<PackageOwner, 'name' | 'packageJsonPath'>;
}): void {
  const title = 'Tsconfig source file set crosses source owner scope';
  const reason =
    'every source-owner tsconfig*.json must govern only modules owned by the same nearest package.json scope.';
  const ownerPaths = getConfigOwnerPaths(options);
  const lines = [
    `${title}:`,
    `  config: ${toRelativePath(options.config.rootDir, options.configPath)}`,
    `  source owner: ${toRelativePath(options.config.rootDir, options.owner.packageJsonPath)}`,
    `  file: ${toRelativePath(options.config.rootDir, options.fileName)}`,
    ...getFileOwnerLines(options),
    `  reason: ${reason}`,
  ];

  options.findings.push(
    createSourceDiagnosticFinding({
      code: LIMINA_CHECK_ISSUE_CODES.sourceTsconfigGovernance,
      facts: {
        configPath: options.configPath,
        filePaths: [options.fileName],
        kind: 'config-owner-scope',
        packageManifestPaths: ownerPaths,
      },
      filePath: options.fileName,
      lines,
      ownerName: options.owner.name ?? undefined,
      packageJsonPath: options.owner.packageJsonPath,
      reason,
      title,
    }),
  );
}

export function addTsconfigScopeFindings(options: {
  checks: CheckCounter;
  config: ResolvedLiminaConfig;
  findings: SourceFinding[];
  scope: TsconfigScopeFacts;
}): void {
  const { owner, configPath, files } = options.scope;
  if (owner === undefined) return;
  if (owner === null) {
    addMissingConfigOwnerFinding({ ...options, configPath });
    return;
  }
  options.checks.add(1 + files.length);
  for (const [fileName, fileOwner] of files) {
    if (fileOwner !== owner.packageJsonPath) {
      addConfigOwnerScopeFinding({
        ...options,
        configPath,
        fileName,
        fileOwner,
        owner,
      });
    }
  }
}

export function collectTsconfigGovernance(
  options: CollectionOptions,
): TsconfigGovernanceCollection {
  const context = getSourceGovernanceContext(
    options.config,
    options.generatedGraph,
  );
  const collection: TsconfigGovernanceCollection = {
    context,
    governanceUnitsByFile: new Map(),
    projectFileSetsByConfigPath: new Map(),
    scopes: [],
  };
  const { workspaceLookup } = options;
  for (const configPath of options.configPaths) {
    const configObject = readJsonConfig(options.config, configPath);
    if (isReferenceOnlySolutionConfig(configObject)) {
      collection.scopes.push({ configPath, files: [] });
      continue;
    }
    const owner = workspaceLookup.findGovernedPackageScopeInfo(configPath);
    if (!owner) {
      collection.scopes.push({ configPath, owner: null, files: [] });
      continue;
    }
    const governed = options.generatedGraph.governedSources
      .values()
      .map((units) => units.get(configPath))
      .find((unit) => unit !== undefined);
    const fileNames =
      governed?.ownedFileNames ??
      parseProject(
        options.config,
        configPath,
        context,
        undefined,
        options.projectConfigCache,
      ).ownedFileNames;
    const files: [string, string | null][] = [];
    collection.projectFileSetsByConfigPath.set(configPath, new Set(fileNames));
    for (const fileName of fileNames) {
      const fileOwner = workspaceLookup.findGovernedPackageScopeInfo(fileName);
      files.push([fileName, fileOwner?.packageJsonPath ?? null]);
      if (isDeclarationFile(fileName)) continue;
      const units = collection.governanceUnitsByFile.get(fileName) ?? {
        configPaths: [],
        packageManifestPaths: [],
        ownerRootDir: owner.directory,
      };
      units.configPaths.push(configPath);
      units.packageManifestPaths.push(owner.packageJsonPath);
      collection.governanceUnitsByFile.set(fileName, units);
    }
    collection.scopes.push({
      configPath,
      owner: { name: owner.name, packageJsonPath: owner.packageJsonPath },
      files,
    });
  }
  return collection;
}
