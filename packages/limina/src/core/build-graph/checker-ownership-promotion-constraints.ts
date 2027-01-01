import { isBuildCapablePreset } from '#checkers';
import type { ResolvedLiminaInputs } from '#config/runner';
import { toRelativePath } from '#utils/path';
import {
  type BuildOutputDiagnostics,
  collectOutputDeclaration,
  recordBuildOutputProblems,
} from './build-output-diagnostics';
import type { CheckerOwnershipDiscovery } from './checker-ownership-discovery';
import {
  declarationDependencyTarget,
  nativeDependencyTarget,
} from './checker-ownership-fact-qualification';
import { createActualMembershipIndex } from './checker-ownership-membership';
import { lockedOwnershipFacts } from './checker-ownership-pages';
import type { TypeConfigOwnershipState } from './checker-ownership-types';
import { readImplicitReferences } from './generated/config-readers';

interface PromotionConstraints {
  buildOutputDiagnostics?: BuildOutputDiagnostics;
  config: ResolvedLiminaInputs;
  discovery: CheckerOwnershipDiscovery;
  nonBuild: ReadonlySet<string>;
}

function isBuildOwner(state: TypeConfigOwnershipState | undefined): boolean {
  return (
    state !== undefined &&
    (state.localOwner.kind === 'pending' ||
      isBuildCapablePreset(state.localOwner.checker))
  );
}

function formatRejectedReference(
  config: ResolvedLiminaInputs,
  reference: { from: string; to: string; origin: string },
): string {
  return [
    'Build checker cannot reference a project promoted to a non-build checker:',
    `  consumer: ${toRelativePath(config.rootDir, reference.from)}`,
    `  provider: ${toRelativePath(config.rootDir, reference.to)}`,
    `  obligation: ${reference.origin}`,
    '  reason: the selected provider has no build declaration projection.',
  ].join('\n');
}

function compilerReferenceProblems(options: PromotionConstraints): string[] {
  const { config, discovery, nonBuild } = options;
  const membership = createActualMembershipIndex(discovery.projectByConfigPath);
  const { typeConfigs } = discovery.plan;
  const dependencyFacts = lockedOwnershipFacts(discovery.plan);
  return dependencyFacts.flatMap((fact) => {
    const from = fact.consumerConfigPath;
    if (!isBuildOwner(typeConfigs.get(from))) return [];
    const native = nativeDependencyTarget(fact);
    const to =
      native === undefined
        ? declarationDependencyTarget(fact, membership)
        : native;
    if (to === null || to === from || !nonBuild.has(to)) return [];
    const file = toRelativePath(config.rootDir, fact.importRecord.filePath);
    const origin = `${file}:${fact.importRecord.line} imports ${fact.importRecord.specifier}`;
    return [formatRejectedReference(config, { from, to, origin })];
  });
}

function contextReferenceProblems(options: PromotionConstraints): string[] {
  const { config, discovery, nonBuild } = options;
  const { declarationContexts, typeConfigs } = discovery.plan;
  return (declarationContexts ?? []).flatMap((decision) => {
    if (decision.selection.state !== 'selected') return [];
    const from = decision.consumerConfig;
    const to = decision.selection.config;
    const file = toRelativePath(config.rootDir, decision.file.lexicalPath);
    if (nonBuild.has(from))
      return [
        `Promoted framework checker cannot retain a declaration context reference: ${toRelativePath(config.rootDir, from)} delegates ${file} to ${toRelativePath(config.rootDir, to)}.`,
      ];
    return nonBuild.has(to) && isBuildOwner(typeConfigs.get(from))
      ? [
          formatRejectedReference(config, {
            from,
            to,
            origin: `selected declaration context for ${file}`,
          }),
        ]
      : [];
  });
}

function configuredReferenceProblems(options: PromotionConstraints): string[] {
  const { config, discovery, nonBuild } = options;
  const { typeConfigs, solutions } = discovery.plan;
  const problems: string[] = [];
  for (const [from, state] of typeConfigs) {
    if (!isBuildOwner(state) && !nonBuild.has(from)) continue;
    const { implicitRefs, problems: invalid } = readImplicitReferences(
      config,
      from,
    );
    if (nonBuild.has(from)) {
      problems.push(...invalid);
      for (const reference of implicitRefs)
        problems.push(
          `Promoted framework checker cannot retain liminaOptions.implicitRefs: ${toRelativePath(config.rootDir, from)} -> ${reference.path}.`,
        );
      const output = {
        buildOutputDiagnostics: options.buildOutputDiagnostics,
        config,
        problems,
        sourceConfigPath: from,
      };
      if (collectOutputDeclaration(output).outputs !== null)
        recordBuildOutputProblems(output, [
          `Promoted framework checker cannot retain liminaOptions.outputs: ${toRelativePath(config.rootDir, from)}.`,
        ]);
      continue;
    }
    for (const { targetConfigPath, path } of implicitRefs) {
      const targets = solutions.get(targetConfigPath)?.sourceConfigPaths ?? [
        targetConfigPath,
      ];
      for (const to of targets)
        if (nonBuild.has(to))
          problems.push(
            formatRejectedReference(config, {
              from,
              to,
              origin: `liminaOptions.implicitRefs ${path}`,
            }),
          );
    }
  }
  return problems;
}

function solutionReferenceProblems(options: PromotionConstraints): string[] {
  const { config, discovery, nonBuild } = options;
  return discovery.plan.solutions
    .values()
    .filter(
      (solution) =>
        solution.declaredConstraint !== undefined &&
        isBuildCapablePreset(solution.declaredConstraint),
    )
    .flatMap((solution) =>
      solution.sourceConfigPaths
        .filter((target) => nonBuild.has(target))
        .map((to) =>
          formatRejectedReference(config, {
            from: solution.configPath,
            to,
            origin: 'solution reference',
          }),
        ),
    )
    .toArray();
}

export function validateFrameworkPromotionReferences(
  options: Omit<PromotionConstraints, 'nonBuild'>,
): string[] {
  const states = options.discovery.plan.typeConfigs.values();
  const nonBuild = new Set(
    states
      .filter(
        (state) =>
          state.frameworkPromotion !== undefined &&
          !isBuildCapablePreset(state.frameworkPromotion.checker),
      )
      .map((state) => state.configPath),
  );
  if (nonBuild.size === 0) return [];
  const projected = { ...options, nonBuild };
  return [
    ...compilerReferenceProblems(projected),
    ...contextReferenceProblems(projected),
    ...configuredReferenceProblems(projected),
    ...solutionReferenceProblems(projected),
  ];
}
