import {
  findTargetProject,
  formatImportRecordLocation,
  type ImportRecord,
  type ProjectInfo,
  shouldResolveThroughGraph,
} from '#core/import-graph/context';
import { toRelativePath } from '#utils/path';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import { isDeclarationFile as isDeclarationFileFamily } from '../core/import-graph/declaration-classifier';
import { isAddBuildArtifactImportProblem } from './artifact-import-findings';
import {
  createGraphImportEvidence,
  createGraphImportFact,
  createGraphImportLocation,
  getProjectCheckerName,
  GRAPH_CHECK_DEFAULT_REASON,
} from './finding-utilities';
import type { GraphTargetUnreachableFinding } from './findings';
import { getPreferredGeneratedTargetProjectPath } from './generated-project-paths';
import { addDeniedReferenceImportProblem } from './import-access-denied';
import type { ImportTargetOptions } from './import-target-types';
import { addUnmappedWorkspaceImportProblem } from './outside-graph-findings';
import type {
  ExpectedReferencesByProjectPath,
  ReferenceExpectation,
} from './reference-types';
import { getDeniedRefRules as getDeniedReferenceRules } from './rules';

function addExpectedReference(options: {
  expectedReferencesByProjectPath: ExpectedReferencesByProjectPath;
  importRecord: ImportRecord;
  project: ProjectInfo;
  targetProjectPath: string;
}): void {
  const expectedReferences =
    options.expectedReferencesByProjectPath.get(options.project.configPath) ??
    new Map<string, ReferenceExpectation>();
  options.expectedReferencesByProjectPath.set(
    options.project.configPath,
    expectedReferences,
  );
  const expectation = expectedReferences.get(options.targetProjectPath) ?? {
    importRecords: [],
    targetProjectPath: options.targetProjectPath,
  };
  expectation.importRecords.push(options.importRecord);
  expectedReferences.set(options.targetProjectPath, expectation);
}

type ReferenceTargetOptions = ImportTargetOptions;

function resolveSourceTargetProjectPath(
  options: ReferenceTargetOptions,
): string | null {
  const targetProjectPath = findTargetProject({
    fileOwnerLookup: options.context.fileOwnerLookup,
    packages: options.context.packages,
    projectPaths: options.context.projectPaths,
    resolvedFilePath: options.resolution.graphResolvedFilePath,
    specifier: options.importRecord.specifier,
  });
  if (!targetProjectPath) {
    addUnmappedWorkspaceImportProblem(options);
    return null;
  }

  return getPreferredGeneratedTargetProjectPath({
    generatedGraph: options.context.generatedGraph,
    importingProjectPath: options.project.configPath,
    targetProjectPath,
  });
}

function resolveNonArtifactTargetProjectPath(
  options: ReferenceTargetOptions,
): string | null {
  return isAddBuildArtifactImportProblem(options)
    ? null
    : resolveSourceTargetProjectPath(options);
}

export function findExpectedReferenceTargetProjectPath(
  options: ReferenceTargetOptions,
): string | null {
  return isDeclarationFileFamily(options.resolution.graphResolvedFilePath)
    ? null
    : findSourceReferenceTargetProjectPath(options);
}

function findSourceReferenceTargetProjectPath(
  options: ReferenceTargetOptions,
): string | null {
  return (
    options.resolution.managedOutputTargetProjectPath ||
    resolveNonArtifactTargetProjectPath(options)
  );
}

interface ExpectedTargetOptions extends ReferenceTargetOptions {
  targetProjectPath: string;
}

function shouldIgnoreExpectedTarget(options: ExpectedTargetOptions): boolean {
  const isConsumesArtifact = Boolean(
    options.resolution.targetPackageForGraph &&
      !shouldResolveThroughGraph(
        options.resolution.importer,
        options.resolution.targetPackageForGraph,
      ),
  );

  return (
    options.targetProjectPath === options.project.configPath ||
    isConsumesArtifact
  );
}

function isAddDeniedTargetIfNeeded(options: ExpectedTargetOptions): boolean {
  const deniedRules = getDeniedReferenceRules(
    options.context.graphRules,
    options.project.resolverConfigPath,
    options.targetProjectPath,
  );
  if (deniedRules.length === 0) {
    return false;
  }

  for (const deniedRule of deniedRules) {
    addDeniedReferenceImportProblem({
      config: options.context.config,
      findings: options.context.findings,
      importRecord: options.importRecord,
      project: options.project,
      projectCheckerNamesByPath: options.context.projectCheckerNamesByPath,
      rule: deniedRule,
      targetProjectPath: options.targetProjectPath,
    });
  }
  return true;
}

function addUnreachableTargetFinding(options: ExpectedTargetOptions): void {
  const detailLines = [
    'Expected graph target is not reachable from any checker entry:',
    `  importing project: ${toRelativePath(options.context.config.rootDir, options.project.configPath)}`,
    `  file: ${formatImportRecordLocation(options.context.config.rootDir, options.importRecord)}`,
    `  imported specifier: ${options.importRecord.specifier}`,
    `  expected graph project: ${toRelativePath(options.context.config.rootDir, options.targetProjectPath)}`,
  ];

  options.context.findings.push({
    checkerName: getProjectCheckerName(
      options.context.projectCheckerNamesByPath,
      options.project.configPath,
    ),
    code: LIMINA_CHECK_ISSUE_CODES.graphTargetUnreachable,
    evidence: [
      createGraphImportEvidence(options.importRecord),
      { label: 'expected graph project', value: options.targetProjectPath },
    ],
    facts: {
      import: createGraphImportFact(options.importRecord),
      importingProjectPath: options.project.configPath,
      targetProjectPath: options.targetProjectPath,
    },
    filePath: options.importRecord.filePath,
    locations: [
      createGraphImportLocation(options.importRecord),
      { filePath: options.project.configPath, label: 'importing project' },
      {
        filePath: options.targetProjectPath,
        label: 'expected graph project',
      },
    ],
    presentation: {
      detailLines,
      reason: GRAPH_CHECK_DEFAULT_REASON,
      title: 'Expected graph target is not reachable from any checker entry',
    },
    task: 'graph:check',
  } satisfies GraphTargetUnreachableFinding);
}

function addReachableExpectedTarget(options: ExpectedTargetOptions): void {
  if (!options.context.projectsByPath.has(options.targetProjectPath)) {
    addUnreachableTargetFinding(options);
    return;
  }

  addExpectedReference({
    expectedReferencesByProjectPath:
      options.context.expectedReferencesByProjectPath,
    importRecord: options.importRecord,
    project: options.project,
    targetProjectPath: options.targetProjectPath,
  });
}

export function addExpectedReferenceForTarget(
  options: ExpectedTargetOptions,
): void {
  if (shouldIgnoreExpectedTarget(options)) {
    return;
  }

  isAddDeniedTargetIfNeeded(options);
  addReachableExpectedTarget(options);
}
