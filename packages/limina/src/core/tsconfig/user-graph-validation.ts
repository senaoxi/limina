import type { ResolvedLiminaInputs } from '#config/runner';
import { compareCodeUnits } from '#utils/collections';
import { toRelativePath } from '#utils/path';
import { collectStronglyConnectedComponents } from '#utils/strongly-connected-components';
import { LIMINA_CHECK_ISSUE_CODES } from '../../check-reporting/codes';
import { LiminaStructuredError } from '../../check-reporting/errors';
import {
  createTaskFailureIssue,
  type LiminaCheckIssue,
} from '../../check-reporting/snapshot';
import type { UserTsconfigGraph } from './user-graph';

export type UserTsconfigViolation =
  | {
      readonly configPath: string;
      readonly edges: readonly { readonly from: string; readonly to: string }[];
      readonly kind: 'cycle';
      readonly members: readonly string[];
    }
  | {
      readonly configPath: string;
      readonly kind: 'source-has-references';
    }
  | {
      readonly configPath: string;
      readonly kind: 'invalid-references-field';
      readonly problems: readonly string[];
    }
  | {
      readonly configPath: string;
      readonly isLiminaArtifact: boolean;
      readonly kind: 'invalid-reference-target';
      readonly rawPath: string;
      readonly targetPath: string;
    }
  | {
      readonly configPath: string;
      readonly kind: 'outside-region-reference';
      readonly rawPath: string;
      readonly targetPath: string;
    };

export interface UserTsconfigValidationResult {
  readonly issues: LiminaCheckIssue[];
  readonly nodeCount: number;
  readonly passed: boolean;
  readonly solutionCount: number;
  readonly sourceCount: number;
  readonly violations: UserTsconfigViolation[];
}

function collectCycles(graph: UserTsconfigGraph): {
  edges: { from: string; to: string }[];
  members: string[];
}[] {
  const solutionPaths = new Set<string>(
    graph.nodes
      .filter((node) => node.role === 'solution')
      .map((node) => node.configPath),
  );
  const adjacency = new Map<string, Set<string>>();
  for (const node of graph.nodes) {
    if (node.role !== 'solution') continue;
    const targets = new Set<string>();
    for (const edge of node.references) {
      if (
        edge.exists &&
        edge.isOrdinaryTsconfig &&
        !edge.isLiminaArtifact &&
        edge.isInActivatedRegion &&
        solutionPaths.has(edge.resolvedPath)
      ) {
        targets.add(edge.resolvedPath);
      }
    }
    adjacency.set(node.configPath, targets);
  }
  const nodes = adjacency.keys().toArray().sort(compareCodeUnits);
  return collectStronglyConnectedComponents(
    nodes,
    (node) => adjacency.get(node) ?? [],
  )
    .filter(
      (members) =>
        members.length > 1 || adjacency.get(members[0]!)?.has(members[0]!),
    )
    .map((members) => {
      const memberSet = new Set(members);
      return {
        members,
        edges: members.flatMap((from) =>
          [...(adjacency.get(from) ?? [])]
            .filter((to) => memberSet.has(to))
            .sort(compareCodeUnits)
            .map((to) => ({ from, to })),
        ),
      };
    });
}

function violationToIssue(
  config: ResolvedLiminaInputs,
  violation: UserTsconfigViolation,
): LiminaCheckIssue {
  const relative = (filePath: string) =>
    toRelativePath(config.rootDir, filePath);
  switch (violation.kind) {
    case 'cycle': {
      const detailLines = [
        'Circular solution references:',
        `  config: ${relative(violation.configPath)}`,
        ...violation.members.map((member) => `  solution: ${relative(member)}`),
        '  references in cycle:',
        ...violation.edges.map(
          (edge) =>
            `  reference: ${relative(edge.from)} -> ${relative(edge.to)}`,
        ),
        '  reason: TypeScript solution tsconfig references must be acyclic (including self-references).',
        '  fix: remove the cyclic reference from the solution tsconfig.json.',
      ];
      return createTaskFailureIssue({
        code: LIMINA_CHECK_ISSUE_CODES.graphReferenceCycle,
        detailLines,
        filePath: violation.configPath,
        fix: 'Remove the cyclic reference from the solution tsconfig.json.',
        reason:
          'TypeScript solution tsconfig references must be acyclic (including self-references).',
        rootDir: config.rootDir,
        task: 'graph:check',
        title: 'Circular solution references',
        verifyCommands: ['limina graph check'],
      });
    }
    case 'source-has-references': {
      const detailLines = [
        'Source typecheck config declares project references:',
        `  config: ${relative(violation.configPath)}`,
        '  field: references',
        '  reason: source typecheck configs must not hand-maintain project references; Limina infers static source edges and liminaOptions.implicitRefs documents dynamic or virtual edges.',
        '  fix: remove obsolete tsc -b references from source configs, move IDE aggregation references to a files: [] solution tsconfig.json, or replace dynamic source edges with liminaOptions.implicitRefs.',
      ];
      return createTaskFailureIssue({
        code: LIMINA_CHECK_ISSUE_CODES.graphPrepareFailed,
        detailLines,
        filePath: violation.configPath,
        fix: 'Remove references from source configs, or move aggregation references to a files: [] solution tsconfig.json.',
        reason:
          'Source typecheck configs must not hand-maintain project references.',
        rootDir: config.rootDir,
        task: 'graph:prepare',
        title: 'Source typecheck config declares project references',
        verifyCommands: ['limina graph prepare'],
      });
    }
    case 'invalid-references-field': {
      return createTaskFailureIssue({
        code: LIMINA_CHECK_ISSUE_CODES.graphPrepareFailed,
        detailLines: violation.problems,
        filePath: violation.configPath,
        fix: 'Update references to an array of objects with non-empty string path fields.',
        reason:
          'references must be an array of objects with a non-empty string path.',
        rootDir: config.rootDir,
        task: 'graph:prepare',
        title: 'Invalid tsconfig references field',
        verifyCommands: ['limina graph prepare'],
      });
    }
    case 'invalid-reference-target': {
      const reason = violation.isLiminaArtifact
        ? 'Solution membership target must not point into Limina-managed .limina artifacts'
        : 'Solution membership target is missing or is not an ordinary config';
      const title = `Invalid solution membership target ${relative(violation.targetPath)}`;
      return createTaskFailureIssue({
        code: LIMINA_CHECK_ISSUE_CODES.graphPrepareFailed,
        detailLines: [
          title,
          `  config: ${relative(violation.configPath)}`,
          '  field: references',
          `  reference: ${violation.rawPath}`,
          `  reason: ${reason}.`,
        ],
        filePath: violation.configPath,
        fix: 'Point each solution reference to an existing ordinary tsconfig*.json inside activated regions.',
        reason: `${reason}.`,
        rootDir: config.rootDir,
        task: 'graph:prepare',
        title,
        verifyCommands: ['limina graph prepare'],
      });
    }
    case 'outside-region-reference': {
      const title =
        'Referenced checker source config is outside activated workspace package regions';
      return createTaskFailureIssue({
        code: LIMINA_CHECK_ISSUE_CODES.graphPrepareFailed,
        detailLines: [
          `${title}:`,
          `  from config: ${relative(violation.configPath)}`,
          `  referenced config: ${relative(violation.targetPath)}`,
          '  reason: the referenced config is outside the current activated workspace package region.',
        ],
        filePath: violation.configPath,
        fix: 'Include the referenced package in activated workspace regions or remove the reference.',
        reason:
          'The referenced config is outside the current activated workspace package region.',
        rootDir: config.rootDir,
        task: 'graph:prepare',
        title,
        verifyCommands: ['limina graph prepare'],
      });
    }
    default: {
      throw new Error(
        `Unexpected user tsconfig violation: ${JSON.stringify(violation)}`,
      );
    }
  }
}

/**
Validate the user-maintained TypeScript reference graph (B-2 hard boundary).
Shared by the daemon and the local non-daemon fallback so both enforce the exact
same rules before any graph artifact is delivered or built.
*/
export function validateUserTsconfigGraph(
  config: ResolvedLiminaInputs,
  graph: UserTsconfigGraph,
): UserTsconfigValidationResult {
  const violations: UserTsconfigViolation[] = [];
  let solutionCount = 0;
  let sourceCount = 0;

  for (const node of graph.nodes) {
    if (node.role === 'solution') {
      solutionCount++;
      if (node.referencesInvalid) {
        violations.push({
          configPath: node.configPath,
          kind: 'invalid-references-field',
          problems: node.referenceProblems,
        });
      }
      for (const edge of node.references) {
        if (!edge.exists || !edge.isOrdinaryTsconfig || edge.isLiminaArtifact) {
          violations.push({
            configPath: node.configPath,
            isLiminaArtifact: edge.isLiminaArtifact,
            kind: 'invalid-reference-target',
            rawPath: edge.rawPath,
            targetPath: edge.resolvedPath,
          });
        } else if (!edge.isInActivatedRegion) {
          violations.push({
            configPath: node.configPath,
            kind: 'outside-region-reference',
            rawPath: edge.rawPath,
            targetPath: edge.resolvedPath,
          });
        }
      }
    } else {
      sourceCount++;
      if (node.hasReferences) {
        violations.push({
          configPath: node.configPath,
          kind: 'source-has-references',
        });
      }
    }
  }

  for (const cycle of collectCycles(graph)) {
    violations.push({
      configPath: cycle.members[0]!,
      edges: cycle.edges,
      kind: 'cycle',
      members: cycle.members,
    });
  }

  const issues = violations.map((violation) =>
    violationToIssue(config, violation),
  );
  return {
    issues,
    nodeCount: graph.nodes.length,
    passed: violations.length === 0,
    solutionCount,
    sourceCount,
    violations,
  };
}

export function assertUserTsconfigGraphValid(
  config: ResolvedLiminaInputs,
  graph: UserTsconfigGraph,
): UserTsconfigValidationResult {
  const validation = validateUserTsconfigGraph(config, graph);
  if (!validation.passed) {
    throw new LiminaStructuredError(
      'User tsconfig reference graph validation failed.',
      validation.issues,
    );
  }
  return validation;
}
