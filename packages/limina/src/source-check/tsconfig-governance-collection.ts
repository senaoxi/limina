import type { ResolvedLiminaConfig } from '#config/runner';
import type { SourceCheckGraph } from '#core/build-graph/runner';
import type { PackageOwner } from '#core/workspace/actions';
import { toRelativePath } from '#utils/path';
import { currentProfile } from '../application/analysis/observability';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { CheckCounter } from '../execution/stats';
import { createSourceDiagnosticFinding } from './finding-utilities';
import type { SourceFinding } from './findings';
import type {
  TsconfigGovernanceCollection,
  TsconfigScopeFacts,
} from './tsconfig-governance-types';

interface CollectionOptions {
  config: ResolvedLiminaConfig;
  configPaths: string[];
  generatedGraph: SourceCheckGraph;
  workspaceLookup: WorkspaceLookupIndex;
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
  currentProfile()?.metric(
    'governance.source.scope.checked',
    ['invocation'],
    'items',
    1,
  );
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
  const { workspaceLookup, generatedGraph } = options;
  const scopes: TsconfigScopeFacts[] = [];
  const units = new Map(
    generatedGraph.governedSources
      .values()
      .flatMap((projects) => projects.entries()),
  );
  for (const configPath of options.configPaths) {
    const governed = units.get(configPath);
    if (!governed) throw new Error(`Missing direct members for ${configPath}`);
    const owner = workspaceLookup.findGovernedPackageScopeInfo(configPath);
    scopes.push({
      configPath,
      owner: owner
        ? { name: owner.name, packageJsonPath: owner.packageJsonPath }
        : null,
      files: governed.ownedFileNames.map((file) => [
        file,
        workspaceLookup.findGovernedPackageScopeInfo(file)?.packageJsonPath ??
          null,
      ]),
    });
  }
  return { scopes };
}
