import type { ResolvedLiminaConfig } from '#config/runner';
import {
  collectGeneratedSourceConfigPaths,
  collectGovernedSourceConfigPaths,
  type GeneratedTsconfigGraphResult,
} from '#core/build-graph/runner';
import { compareCodeUnits } from '#utils/collections';
import { effectiveConfigVersion } from '../config/analysis-version';
import type { SourceProjectEntry } from '../core/facts/source-entries';
import { effectiveCompilerOptions } from '../core/typescript-semantic/compiler-options';
import { hashGovernanceInput } from './digests';

export function createGeneratedGraphPathAliases(
  generatedGraph: GeneratedTsconfigGraphResult,
): Map<string, string> {
  return new Map(
    generatedGraph.sourceToDts
      .values()
      .flatMap((sourceToDts) => [...sourceToDts]),
  );
}

export function sourceConfigPaths(
  graph: GeneratedTsconfigGraphResult,
): string[] {
  return [
    ...new Set([
      ...collectGeneratedSourceConfigPaths(graph),
      ...collectGovernedSourceConfigPaths(graph),
    ]),
  ];
}

export function computeSourceImportPolicyDigests(options: {
  readonly config: ResolvedLiminaConfig;
  readonly entries: readonly SourceProjectEntry[];
  readonly pathAliases: ReadonlyMap<string, string>;
  readonly solutionConfigPaths: Iterable<string>;
  readonly sourceConfigPaths: Iterable<string>;
  readonly workspaceDigest: string;
}): {
  imports: Map<string, string>;
  contexts: Map<string, string>;
  policy: string;
} {
  const { config, entries, workspaceDigest } = options;
  // The transferred config carries the same effective version as the client.
  // Fall back to raw policy data for local invocations without a stable version.
  const policy = hashGovernanceInput({
    configVersion: effectiveConfigVersion(config) ?? config.source,
    pathAliases: options.pathAliases,
    projectPaths: entries
      .map(({ project }) => project.configPath)
      .sort(compareCodeUnits),
    rootDir: config.rootDir,
    solutionConfigPaths: [...options.solutionConfigPaths].sort(
      compareCodeUnits,
    ),
    sourceConfigPaths: [...options.sourceConfigPaths].sort(compareCodeUnits),
    // This already covers package owner names and directories.
    workspaceDigest,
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
