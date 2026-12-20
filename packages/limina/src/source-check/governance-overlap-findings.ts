import type {
  CheckerProjectConfigCache,
  CheckerProjectParseContext,
} from '#checkers';
import type { ResolvedLiminaConfig } from '#config/runner';
import { parseProject } from '#core/import-graph/context';
import { compareCodeUnits, uniqueValues } from '#utils/collections';
import { normalizeAbsolutePath, toRelativePath } from '#utils/path';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { CheckCounter } from '../execution/stats';
import { createSourceDiagnosticFinding } from './finding-utilities';
import type { SourceFinding } from './findings';
import type {
  TsconfigGovernanceCollection,
  TsconfigOverlapFacts,
} from './tsconfig-governance-types';
import { addNearestTsconfigOwnershipProblem } from './tsconfig-ownership-finding';
import { createTsconfigOwnershipResolver } from './tsconfig-ownership-resolution';

function createProjectFileSetReader(options: {
  cache: Map<string, Set<string>>;
  config: ResolvedLiminaConfig;
  context: CheckerProjectParseContext;
  projectConfigCache?: CheckerProjectConfigCache;
}): (configPath: string) => Set<string> {
  return (configPath) => {
    const normalizedPath = normalizeAbsolutePath(configPath);
    const cached = options.cache.get(normalizedPath);
    if (cached) {
      return cached;
    }

    const fileSet = new Set(
      parseProject(
        options.config,
        normalizedPath,
        options.context,
        undefined,
        options.projectConfigCache,
      ).fileNames,
    );
    options.cache.set(normalizedPath, fileSet);
    return fileSet;
  };
}

function getOwnershipFailureReason(
  status: 'missing' | 'multiple' | 'unmatched',
): string {
  const reasons = {
    missing:
      'no tsconfig.json was found between the module directory and its activated package-island root.',
    multiple:
      'the first matching tsconfig.json reaches multiple ordinary typecheck configs that include the module.',
    unmatched:
      'no tsconfig.json between the module directory and its activated package-island root includes the module or reaches one ordinary typecheck config that includes it.',
  } as const;

  return reasons[status];
}

interface OverlapOptions {
  config: ResolvedLiminaConfig;
  findings: SourceFinding[];
  facts: TsconfigOverlapFacts;
}

function addOwnershipResolutionFinding({
  config,
  findings,
  facts,
}: OverlapOptions): void {
  const { fileName, resolution } = facts;
  if (!resolution || resolution.status === 'matched') return;
  addNearestTsconfigOwnershipProblem({
    config,
    fileName,
    findings,
    matchedOwnerConfigPaths: resolution.matchedOwnerConfigPaths,
    reason: getOwnershipFailureReason(resolution.status),
    searchedTsconfigPaths: resolution.searchedTsconfigPaths,
    status: resolution.status,
    tsconfigPath: resolution.tsconfigPath,
  });
}

function addGovernanceUnitFinding(options: OverlapOptions): void {
  if (options.facts.configPaths.length <= 1) return;
  const configPaths = [...options.facts.configPaths].sort((left, right) =>
    compareCodeUnits(
      toRelativePath(options.config.rootDir, left),
      toRelativePath(options.config.rootDir, right),
    ),
  );
  const title = 'Source module belongs to multiple tsconfig governance units';
  const reason =
    'a module may belong to only one ordinary typecheck tsconfig*.json governance unit.';
  const lines = [
    `${title}:`,
    `  file: ${toRelativePath(options.config.rootDir, options.facts.fileName)}`,
    '  configs:',
    ...configPaths.map(
      (configPath) =>
        `    - ${toRelativePath(options.config.rootDir, configPath)}`,
    ),
    `  reason: ${reason}`,
  ];

  options.findings.push(
    createSourceDiagnosticFinding({
      code: LIMINA_CHECK_ISSUE_CODES.sourceTsconfigGovernance,
      facts: {
        configPaths,
        filePath: options.facts.fileName,
        kind: 'multiple-governance-units',
      },
      filePath: options.facts.fileName,
      lines,
      reason,
      title,
    }),
  );
}

function addMultipleOwnerFinding(options: OverlapOptions): void {
  const uniqueOwners = uniqueValues(options.facts.packageManifestPaths);
  if (uniqueOwners.length <= 1) {
    return;
  }

  const sortedOwners = uniqueOwners.sort((left, right) =>
    compareCodeUnits(
      toRelativePath(options.config.rootDir, left),
      toRelativePath(options.config.rootDir, right),
    ),
  );
  const title = 'Source module belongs to multiple source owners';
  const reason =
    'source ownership prohibits overlap between module sets governed by different workspace source owners.';
  const lines = [
    `${title}:`,
    `  file: ${toRelativePath(options.config.rootDir, options.facts.fileName)}`,
    '  source owners:',
    ...sortedOwners.map(
      (packageJsonPath) =>
        `    - ${toRelativePath(options.config.rootDir, packageJsonPath)}`,
    ),
    `  reason: ${reason}`,
  ];

  options.findings.push(
    createSourceDiagnosticFinding({
      code: LIMINA_CHECK_ISSUE_CODES.sourceOwnerInvalid,
      facts: {
        filePath: options.facts.fileName,
        kind: 'multiple-owners',
        packageManifestPaths: sortedOwners,
      },
      filePath: options.facts.fileName,
      lines,
      reason,
      title,
    }),
  );
}

export function addGovernanceOverlapFindings(options: {
  checks: CheckCounter;
  config: ResolvedLiminaConfig;
  findings: SourceFinding[];
  overlap: readonly TsconfigOverlapFacts[];
}): void {
  options.checks.add(options.overlap.length);
  for (const facts of options.overlap) {
    const entry = { config: options.config, findings: options.findings, facts };
    addOwnershipResolutionFinding(entry);
    addGovernanceUnitFinding(entry);
    addMultipleOwnerFinding(entry);
  }
}

export function collectTsconfigOverlap(
  options: TsconfigGovernanceCollection & {
    config: ResolvedLiminaConfig;
    projectConfigCache?: CheckerProjectConfigCache;
    workspaceLookup: WorkspaceLookupIndex;
  },
): TsconfigOverlapFacts[] {
  const getProjectFileSet = createProjectFileSetReader({
    cache: options.projectFileSetsByConfigPath,
    config: options.config,
    context: options.context,
    projectConfigCache: options.projectConfigCache,
  });
  const resolveOwnership = createTsconfigOwnershipResolver({
    config: options.config,
    getProjectFileSet,
    workspaceLookup: options.workspaceLookup,
  });
  const entries = [...options.governanceUnitsByFile].sort(([left], [right]) =>
    compareCodeUnits(
      toRelativePath(options.config.rootDir, left),
      toRelativePath(options.config.rootDir, right),
    ),
  );

  return entries.map(
    ([fileName, { configPaths, ownerRootDir, packageManifestPaths }]) => {
      const resolution = resolveOwnership({ fileName, ownerRootDir });
      return {
        fileName,
        configPaths,
        packageManifestPaths,
        ...(resolution.status !== 'matched' && { resolution }),
      };
    },
  );
}
