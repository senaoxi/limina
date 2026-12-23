import { isSourceKnipEnabled, type ResolvedLiminaConfig } from '#config/runner';
import {
  collectGovernedSourceConfigPaths,
  type SourceCheckGraph,
} from '#core/build-graph/runner';
import { compareCodeUnits } from '#utils/collections';
import type { SourceProjectEntry } from '../core/facts/source-entries';
import { effectiveCompilerOptions } from '../core/typescript-semantic/compiler-options';
import { hashGovernanceInput } from './digests';

export function createGeneratedGraphPathAliases(
  generatedGraph: SourceCheckGraph,
): Map<string, string> {
  return new Map(
    generatedGraph.sourceToDts
      .values()
      .flatMap((sourceToDts) => [...sourceToDts]),
  );
}

export function sourceConfigPaths(graph: SourceCheckGraph): string[] {
  return collectGovernedSourceConfigPaths(graph);
}

export function sourcePolicyVersion(
  config: ResolvedLiminaConfig,
  rules: unknown = config.source?.rules,
): string {
  const source = config.source;
  return hashGovernanceInput([
    process.versions.node,
    source?.runtimeModules,
    rules,
    source?.importAuthority,
    source?.forbidCrossPackageRelativeImports ?? isSourceKnipEnabled(config),
  ]);
}

export function computeSourceImportPolicyDigests(options: {
  readonly config: ResolvedLiminaConfig;
  readonly entries: readonly SourceProjectEntry[];
  readonly pathAliases: ReadonlyMap<string, string>;
  readonly solutionConfigPaths: Iterable<string>;
  readonly sourceConfigPaths: Iterable<string>;
  readonly scopeVersion: string;
}): {
  imports: Map<string, string>;
  contexts: Map<string, string>;
  policy: string;
} {
  const { config, entries } = options;
  const policy = hashGovernanceInput({
    pathAliases: options.pathAliases,
    projectPaths: entries
      .map(({ project }) => project.configPath)
      .sort(compareCodeUnits),
    rootDir: config.rootDir,
    solutionConfigPaths: [...options.solutionConfigPaths].sort(
      compareCodeUnits,
    ),
    sourceConfigPaths: [...options.sourceConfigPaths].sort(compareCodeUnits),
    scopes: options.scopeVersion,
  });
  const imports = new Map<string, string>();
  const contexts = new Map<string, string>();
  for (const { project, checkerNames } of entries) {
    const context = hashGovernanceInput([
      project.configPath,
      project.resolverConfigPath,
      checkerNames,
      project.checkerPresets,
      project.extensions,
      project.configClosure,
      effectiveCompilerOptions(project.options),
      project.semanticAuthority,
      project.references,
      project.resolverProjectReferences,
    ]);
    contexts.set(project.configPath, context);
    imports.set(project.configPath, hashGovernanceInput([policy, context]));
  }
  return { imports, contexts, policy };
}
