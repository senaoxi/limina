import type { CheckerProjectConfigCache } from '#checkers';
import type { ResolvedLiminaConfig } from '#config/runner';
import {
  type GeneratedTsconfigGraphResult,
  hasGovernedSources,
} from '#core/build-graph/runner';
import {
  type CheckerGraphProjectRoute,
  isDtsConfigPath,
} from '#core/tsconfig/actions';
import {
  compareCodeUnits,
  uniqueCodeUnitSortedStrings as uniqueSortedStrings,
  uniqueValues,
} from '#utils/collections';
import {
  isPathInsideDirectory,
  normalizeAbsolutePath,
  toRelativePath,
} from '#utils/path';
import { existsSync } from 'node:fs';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import {
  createCheckerProjectContext,
  parseProjectCoverage,
} from './checker-context';
import {
  createProofDiagnosticFinding,
  getProofPackageIdentity,
} from './finding-utilities';
import type { ProofFinding } from './findings';
import {
  isCheckerGraphDeclarationOwnerCandidate,
  isDeclarationInputFile,
} from './ownership-candidates';
import type { ConfigFileOwner, ConfigFileOwners } from './runner-types';

interface OwnerEntry {
  filePath: string;
  owner: ConfigFileOwner;
}

function isProjectConfigExists(
  configPath: string,
  virtualFiles: ReadonlyMap<string, string>,
): boolean {
  return (
    existsSync(configPath) ||
    virtualFiles.has(normalizeAbsolutePath(configPath))
  );
}

function createProjectOwnerEntries(options: {
  config: ResolvedLiminaConfig;
  configPath: string;
  isAllowedOnDemandCoverage?: (filePath: string) => boolean;
  route: CheckerGraphProjectRoute;
  projectConfigCache?: CheckerProjectConfigCache;
  sourceFiles: Set<string>;
  virtualFiles: ReadonlyMap<string, string>;
}): OwnerEntry[] {
  if (!isProjectConfigExists(options.configPath, options.virtualFiles)) {
    return [];
  }

  const projectContext = createCheckerProjectContext({
    config: options.config,
    configPath: options.configPath,
    extensions: options.route.extensions,
    preset: options.route.checkerPreset,
    virtualFiles: options.virtualFiles,
  });
  const projectCoverage = parseProjectCoverage({
    config: options.config,
    configPath: options.configPath,
    context: projectContext,
    projectConfigCache: options.projectConfigCache,
    virtualFiles: options.virtualFiles,
  });
  const owner: ConfigFileOwner = {
    checkerEntryPath: options.route.rootConfigPath,
    checkerName: options.route.checkerName,
    checkerPreset: options.route.checkerPreset,
    configPath: options.configPath,
  };

  return projectCoverage.fileNames
    .filter((filePath) =>
      isPathInsideDirectory(filePath, projectCoverage.ownerRootDir),
    )
    .filter(
      (filePath) =>
        options.sourceFiles.has(filePath) ||
        options.isAllowedOnDemandCoverage?.(filePath) === true,
    )
    .filter((filePath) =>
      isCheckerGraphDeclarationOwnerCandidate(
        filePath,
        projectContext.extensions,
      ),
    )
    .map((filePath) => ({ filePath, owner }));
}

function collectOwnerEntries(options: {
  config: ResolvedLiminaConfig;
  graphRoutes: CheckerGraphProjectRoute[];
  isAllowedOnDemandCoverage?: (filePath: string) => boolean;
  projectConfigCache?: CheckerProjectConfigCache;
  sourceFiles: Set<string>;
  virtualFiles: ReadonlyMap<string, string>;
}): OwnerEntry[] {
  return options.graphRoutes.flatMap((route) =>
    route.projectPaths
      .filter((configPath) =>
        isDtsConfigPath(configPath, options.config.rootDir),
      )
      .flatMap((configPath) =>
        createProjectOwnerEntries({
          config: options.config,
          configPath,
          isAllowedOnDemandCoverage: options.isAllowedOnDemandCoverage,
          route,
          sourceFiles: options.sourceFiles,
          virtualFiles: options.virtualFiles,
        }),
      ),
  );
}

function collectGovernedOwnerEntries(options: {
  generatedGraph: GeneratedTsconfigGraphResult;
  isAllowedOnDemandCoverage?: (filePath: string) => boolean;
  sourceFiles: Set<string>;
}): OwnerEntry[] {
  return [...options.generatedGraph.governedSources].flatMap(
    ([checkerName, governedSources]) =>
      governedSources
        .values()
        .flatMap((unit) => {
          const owner: ConfigFileOwner = {
            checkerEntryPath:
              options.generatedGraph.checkerEntries.get(checkerName) ??
              unit.configPath,
            checkerName,
            checkerPreset: unit.primaryCheckerName,
            configPath:
              'dtsConfigPath' in unit.buildProjection
                ? unit.buildProjection.dtsConfigPath
                : unit.configPath,
          };
          return unit.ownedFileNames
            .filter(
              (filePath) =>
                options.sourceFiles.has(filePath) ||
                options.isAllowedOnDemandCoverage?.(filePath) === true,
            )
            .filter((filePath) => !isDeclarationInputFile(filePath))
            .map((filePath) => ({ filePath, owner }));
        })
        .toArray(),
  );
}

export function collectConfigFileOwners(options: {
  config: ResolvedLiminaConfig;
  graphRoutes: CheckerGraphProjectRoute[];
  generatedGraph?: GeneratedTsconfigGraphResult;
  isAllowedOnDemandCoverage?: (filePath: string) => boolean;
  projectConfigCache?: CheckerProjectConfigCache;
  sourceFiles: Set<string>;
  virtualFiles: ReadonlyMap<string, string>;
}): ConfigFileOwners {
  const ownersByFile: ConfigFileOwners = new Map();
  for (const entry of resolveOwnerEntries(options)) {
    const owners = ownersByFile.get(entry.filePath) ?? [];
    owners.push(entry.owner);
    ownersByFile.set(entry.filePath, owners);
  }
  return ownersByFile;
}

function resolveOwnerEntries(
  options: Parameters<typeof collectConfigFileOwners>[0],
): OwnerEntry[] {
  return hasGovernedSources(options.generatedGraph)
    ? collectGovernedOwnerEntries({
        generatedGraph: options.generatedGraph,
        isAllowedOnDemandCoverage: options.isAllowedOnDemandCoverage,
        sourceFiles: options.sourceFiles,
      })
    : collectOwnerEntries(options);
}

function groupOwnersByPreset(
  owners: ConfigFileOwner[],
): Map<string, ConfigFileOwner[]> {
  return Map.groupBy(owners, (owner) => owner.checkerPreset);
}

function addDuplicateOwnerGroupFinding(options: {
  config: ResolvedLiminaConfig;
  filePath: string;
  findings: ProofFinding[];
  owners: ConfigFileOwner[];
  workspaceLookup: WorkspaceLookupIndex;
}): void {
  const uniqueOwners = uniqueValues(
    options.owners.map((owner) => owner.configPath),
  );

  if (uniqueOwners.length <= 1) {
    return;
  }

  const sortedOwners = uniqueOwners.sort((left, right) =>
    compareCodeUnits(
      toRelativePath(options.config.rootDir, left),
      toRelativePath(options.config.rootDir, right),
    ),
  );
  const checkerNames = uniqueSortedStrings(
    options.owners.map((owner) => owner.checkerName),
  );
  const graphEntryPaths = uniqueSortedStrings(
    options.owners.map((owner) => owner.checkerEntryPath),
  );
  const reason =
    'a declaration-emitting source file must have a single generated dts owner; move the file to one dts leaf or narrow include/exclude patterns.';
  const detailLines = [
    'Duplicate checker graph coverage:',
    `  file: ${toRelativePath(options.config.rootDir, options.filePath)}`,
    '  covered by:',
    ...sortedOwners.map(
      (configPath) =>
        `    - ${toRelativePath(options.config.rootDir, configPath)}`,
    ),
    `  reason: ${reason}`,
  ];

  options.findings.push(
    createProofDiagnosticFinding({
      code: LIMINA_CHECK_ISSUE_CODES.proofDuplicateGraphCoverage,
      detailLines,
      evidence: [
        { label: 'diagnostic', lines: [...detailLines] },
        ...sortedOwners.map((projectPath) => ({
          label: 'declaration project',
          value: projectPath,
        })),
      ],
      facts: {
        checkerNames,
        checkerPreset: options.owners[0]!.checkerPreset,
        declarationProjectPaths: sortedOwners,
        graphEntryPaths,
        kind: 'multiple-declaration-projects',
        sourcePath: options.filePath,
      },
      filePath: options.filePath,
      locations: [
        { filePath: options.filePath, label: 'source' },
        ...sortedOwners.map((projectPath) => ({
          filePath: projectPath,
          label: 'declaration project',
        })),
      ],
      packageIdentity: getProofPackageIdentity(
        options.workspaceLookup,
        options.filePath,
      ),
      reason,
      title: 'Duplicate checker graph coverage',
    }),
  );
}

export function addDuplicateGraphCoverageFindings(options: {
  config: ResolvedLiminaConfig;
  findings: ProofFinding[];
  ownersByFile: ConfigFileOwners;
  workspaceLookup: WorkspaceLookupIndex;
}): void {
  const entries = [...options.ownersByFile].sort(([left], [right]) =>
    compareCodeUnits(
      toRelativePath(options.config.rootDir, left),
      toRelativePath(options.config.rootDir, right),
    ),
  );

  for (const [filePath, owners] of entries) {
    for (const presetOwners of groupOwnersByPreset(owners).values()) {
      addDuplicateOwnerGroupFinding({
        config: options.config,
        filePath,
        findings: options.findings,
        owners: presetOwners,
        workspaceLookup: options.workspaceLookup,
      });
    }
  }
}
