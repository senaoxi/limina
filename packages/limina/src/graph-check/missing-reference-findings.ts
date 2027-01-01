import type { ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import {
  formatImportRecordLocation,
  type ImportRecord,
  type ProjectInfo,
} from '#core/import-graph/context';
import { formatReferences } from '#core/tsconfig/actions';
import { toRelativePath } from '#utils/path';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import type { CheckCounter } from '../execution/stats';
import {
  createGraphImportFact,
  getProjectCheckerName,
} from './finding-utilities';
import type {
  GraphFinding,
  GraphImportFact,
  GraphReferenceMissingFinding,
} from './findings';
import {
  getGeneratedCheckerNamespace,
  getGeneratedSourceConfigPath,
} from './generated-project-paths';
import type { ReferenceExpectation } from './reference-types';

function formatImportRecordLines(
  config: ResolvedLiminaConfig,
  importRecords: ImportRecord[],
): string[] {
  const lines = importRecords
    .slice(0, 5)
    .map(
      (importRecord) =>
        `    - ${formatImportRecordLocation(config.rootDir, importRecord)} imports ${importRecord.specifier}`,
    );

  return importRecords.length > 5
    ? [...lines, `    ...and ${importRecords.length - 5} more`]
    : lines;
}

interface DependencyEdgeIdentity {
  readonly fromChecker: string;
  readonly fromConfigPath: string;
  readonly toChecker: string;
  readonly toConfigPath: string;
}

function createDeclarationEdgeKey(
  fromChecker: string,
  fromConfigPath: string,
  toChecker: string,
  toConfigPath: string,
): string {
  return `${fromChecker}\0${fromConfigPath}\0${toChecker}\0${toConfigPath}`;
}

export function createDeclarationDependencyEdgeIndex(
  generatedGraph: GeneratedTsconfigGraphResult,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const edge of generatedGraph.dependencyEdges) {
    if (edge.kind !== 'declaration-provider') {
      continue;
    }
    keys.add(
      createDeclarationEdgeKey(
        edge.fromChecker,
        edge.fromConfigPath,
        edge.toChecker,
        edge.toConfigPath,
      ),
    );
  }
  return keys;
}

function createDependencyEdgeIdentity(options: {
  expectation: ReferenceExpectation;
  fromProjectPath: string;
  generatedGraph: GeneratedTsconfigGraphResult;
}): DependencyEdgeIdentity | null {
  const fromChecker = getGeneratedCheckerNamespace(options.fromProjectPath);
  if (!fromChecker) return null;
  const fromConfigPath = getGeneratedSourceConfigPath(
    options.generatedGraph,
    options.fromProjectPath,
  );
  if (!fromConfigPath) return null;
  const toChecker = getGeneratedCheckerNamespace(
    options.expectation.targetProjectPath,
  );
  if (!toChecker) return null;
  const toConfigPath = getGeneratedSourceConfigPath(
    options.generatedGraph,
    options.expectation.targetProjectPath,
  );
  if (!toConfigPath) return null;
  return {
    fromChecker,
    fromConfigPath,
    toChecker,
    toConfigPath,
  };
}

function isMatchesDependencyEdge(
  edge: GeneratedTsconfigGraphResult['dependencyEdges'][number],
  identity: DependencyEdgeIdentity,
): boolean {
  return (
    edge.kind === 'declaration-provider' &&
    edge.fromChecker === identity.fromChecker &&
    edge.fromConfigPath === identity.fromConfigPath &&
    edge.toChecker === identity.toChecker &&
    edge.toConfigPath === identity.toConfigPath
  );
}

function isExpectedReferenceSatisfied(options: {
  declarationEdgeKeys: ReadonlySet<string> | undefined;
  expectation: ReferenceExpectation;
  generatedGraph: GeneratedTsconfigGraphResult;
  project: ProjectInfo;
}): boolean {
  if (options.project.references.has(options.expectation.targetProjectPath)) {
    return true;
  }

  const identity = createDependencyEdgeIdentity({
    expectation: options.expectation,
    fromProjectPath: options.project.configPath,
    generatedGraph: options.generatedGraph,
  });
  if (identity === null) {
    return false;
  }
  return options.declarationEdgeKeys === undefined
    ? options.generatedGraph.dependencyEdges.some((edge) =>
        isMatchesDependencyEdge(edge, identity),
      )
    : options.declarationEdgeKeys.has(
        createDeclarationEdgeKey(
          identity.fromChecker,
          identity.fromConfigPath,
          identity.toChecker,
          identity.toConfigPath,
        ),
      );
}

function createMissingReferenceFinding(options: {
  config: ResolvedLiminaConfig;
  expectation: ReferenceExpectation;
  project: ProjectInfo;
  projectCheckerNamesByPath: ReadonlyMap<string, string>;
}): GraphReferenceMissingFinding {
  const importFacts = options.expectation.importRecords.map(
    createGraphImportFact,
  );
  const detailLines = [
    'Missing project reference for workspace import:',
    `  importing project: ${toRelativePath(options.config.rootDir, options.project.configPath)}`,
    `  expected reference: ${toRelativePath(options.config.rootDir, options.expectation.targetProjectPath)}`,
    `  current references: ${formatReferences(options.config.rootDir, options.project.references)}`,
    '  imports:',
    ...formatImportRecordLines(
      options.config,
      options.expectation.importRecords,
    ),
    '  fix: ensure both source tsconfig files are selected by checker.include, then run `limina graph prepare`.',
  ];

  return {
    checkerName: getProjectCheckerName(
      options.projectCheckerNamesByPath,
      options.project.configPath,
    ),
    code: LIMINA_CHECK_ISSUE_CODES.graphReferenceMissing,
    evidence: [
      {
        label: 'expected reference',
        value: options.expectation.targetProjectPath,
      },
      {
        label: 'imports',
        lines: importFacts.map(
          (fact) =>
            `${fact.filePath}:${fact.line} (${fact.kind}) imports ${fact.specifier}`,
        ),
      },
    ],
    facts: {
      expectedReferencePath: options.expectation.targetProjectPath,
      imports: importFacts,
      projectPath: options.project.configPath,
    },
    filePath: options.project.configPath,
    locations: [
      { filePath: options.project.configPath, label: 'importing project' },
      {
        filePath: options.expectation.targetProjectPath,
        label: 'expected reference',
      },
      ...importFacts.map((fact: GraphImportFact) => ({
        filePath: fact.filePath,
        label: 'import',
        line: fact.line,
      })),
    ],
    presentation: {
      detailLines,
      fix: 'Ensure both source tsconfig files are selected by checker.include, then run `limina graph prepare`.',
      reason:
        'A static workspace import reaches a declaration project that is not listed in the source declaration references.',
      title: 'Missing project reference for workspace import',
    },
    task: 'graph:check',
  };
}

function checkMissingExpectation(options: {
  config: ResolvedLiminaConfig;
  declarationEdgeKeys: ReadonlySet<string> | undefined;
  expectation: ReferenceExpectation;
  findings: GraphFinding[];
  generatedGraph: GeneratedTsconfigGraphResult;
  project: ProjectInfo;
  projectCheckerNamesByPath: ReadonlyMap<string, string>;
}): void {
  if (isExpectedReferenceSatisfied(options)) {
    return;
  }

  options.findings.push(createMissingReferenceFinding(options));
}

export function addMissingReferencesForProject(options: {
  checks: CheckCounter;
  config: ResolvedLiminaConfig;
  declarationEdgeKeys?: ReadonlySet<string>;
  expectedReferences: Map<string, ReferenceExpectation>;
  findings: GraphFinding[];
  generatedGraph: GeneratedTsconfigGraphResult;
  project: ProjectInfo;
  projectCheckerNamesByPath: ReadonlyMap<string, string>;
}): void {
  const expectations = options.expectedReferences
    .values()
    .toArray()
    .sort((left, right) =>
      left.targetProjectPath.localeCompare(right.targetProjectPath),
    );
  if (expectations.length === 0) {
    return;
  }
  const declarationEdgeKeys =
    options.declarationEdgeKeys ??
    (expectations.length >= 16 &&
    options.generatedGraph.dependencyEdges.length >= 64
      ? createDeclarationDependencyEdgeIndex(options.generatedGraph)
      : undefined);

  for (const expectation of expectations) {
    options.checks.add();
    checkMissingExpectation({ ...options, declarationEdgeKeys, expectation });
  }
}
