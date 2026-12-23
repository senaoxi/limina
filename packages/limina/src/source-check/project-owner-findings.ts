import type { ResolvedLiminaConfig } from '#config/runner';
import { toRelativePath } from '#utils/path';
import { currentProfile } from '../application/analysis/observability';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { CheckCounter } from '../execution/stats';
import { createSourceDiagnosticFinding } from './finding-utilities';
import type { SourceFinding } from './findings';

export interface ProjectOwnerFacts {
  readonly checks: number;
  readonly configPath: string;
  readonly missingOwnerFiles: string[];
  readonly ownerPaths: string[];
  readonly role: 'declaration leaf' | 'governed source' | 'typecheck companion';
}

interface ProjectOwnerOptions {
  config: ResolvedLiminaConfig;
  configPath: string;
  findings: SourceFinding[];
  role: ProjectOwnerFacts['role'];
}

export function collectProjectOwners(options: {
  configPath: string;
  fileNames: readonly string[];
  role: ProjectOwnerFacts['role'];
  workspaceLookup: WorkspaceLookupIndex;
}): ProjectOwnerFacts {
  const missingOwnerFiles: string[] = [];
  const ownerPaths = new Set<string>();
  for (const fileName of options.fileNames) {
    const owner =
      options.workspaceLookup.findGovernedPackageScopeInfo(fileName);
    if (owner) ownerPaths.add(owner.packageJsonPath);
    else missingOwnerFiles.push(fileName);
  }
  return {
    checks: options.fileNames.length,
    configPath: options.configPath,
    missingOwnerFiles,
    ownerPaths: [...ownerPaths],
    role: options.role,
  };
}

function formatMissingFiles(
  config: ResolvedLiminaConfig,
  fileNames: string[],
): string[] {
  const visibleFiles = fileNames
    .slice(0, 10)
    .map((fileName) => `    - ${toRelativePath(config.rootDir, fileName)}`);
  const overflow = fileNames.length - 10;

  return overflow > 0
    ? [...visibleFiles, `    ...and ${overflow} more`]
    : visibleFiles;
}

function addMissingOwnerFinding(
  options: ProjectOwnerOptions,
  missingOwnerFiles: string[],
): void {
  if (missingOwnerFiles.length === 0) {
    return;
  }

  const title = 'Source file has no source owner';
  const reason =
    'every source file checked by Limina must be governed by a workspace source owner.';
  const lines = [
    `${title}:`,
    `  ${options.role}: ${toRelativePath(options.config.rootDir, options.configPath)}`,
    '  files:',
    ...formatMissingFiles(options.config, missingOwnerFiles),
    `  reason: ${reason}`,
  ];

  options.findings.push(
    createSourceDiagnosticFinding({
      code: LIMINA_CHECK_ISSUE_CODES.sourceOwnerInvalid,
      facts: {
        configPath: options.configPath,
        filePaths: missingOwnerFiles,
        kind: 'missing-owner',
        role: options.role,
      },
      filePath: options.configPath,
      lines,
      reason,
      title,
    }),
  );
}

function addMixedOwnerFinding(
  options: ProjectOwnerOptions,
  ownerManifestPaths: string[],
): void {
  if (ownerManifestPaths.length <= 1) return;

  const title = 'Tsconfig source file set mixes source owners';
  const reason =
    'non-aggregator tsconfig leaves and their companion typecheck configs must stay within one workspace source owner scope.';
  const lines = [
    `${title}:`,
    `  ${options.role}: ${toRelativePath(options.config.rootDir, options.configPath)}`,
    '  source owners:',
    ...ownerManifestPaths.map(
      (packageJsonPath) =>
        `    - ${toRelativePath(options.config.rootDir, packageJsonPath)}`,
    ),
    `  reason: ${reason}`,
  ];

  options.findings.push(
    createSourceDiagnosticFinding({
      code: LIMINA_CHECK_ISSUE_CODES.sourceTsconfigGovernance,
      facts: {
        configPath: options.configPath,
        kind: 'config-mixed-owners',
        packageManifestPaths: ownerManifestPaths,
        role: options.role,
      },
      filePath: options.configPath,
      lines,
      reason,
      title,
    }),
  );
}

export function addProjectOwnerProblems(options: {
  checks: CheckCounter;
  config: ResolvedLiminaConfig;
  findings: SourceFinding[];
  owners: readonly ProjectOwnerFacts[];
}): void {
  currentProfile()?.metric(
    'governance.source.ownership.checked',
    ['invocation'],
    'items',
    1,
  );
  for (const owner of options.owners) {
    options.checks.add(owner.checks);
    const target = {
      config: options.config,
      findings: options.findings,
      configPath: owner.configPath,
      role: owner.role,
    };
    addMissingOwnerFinding(target, owner.missingOwnerFiles);
    addMixedOwnerFinding(target, owner.ownerPaths);
  }
}
