import { stampedDigestFile } from '#utils/file-digest';
import path from 'pathe';
import ts from 'typescript';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import {
  collectLibrarySelections,
  type LibrarySelection,
} from '../typescript-semantic/library-selection';
import { createRelativePath } from './generated/paths';
import { stringifyJson } from './problems';
import type { PreparedTsconfigGraph, SourceProject } from './types';

export interface LibraryProjectionReceipt {
  scope: 'library-selection';
  version: 1;
  compilerVersion: string;
  checkerName: string;
  sourceConfig: string;
  generatedConfig: string;
  libReplacement?: boolean;
  selections: (LibrarySelection & { digest?: string })[];
  families: string[];
}

// A replacement can be an execution input even when the graph stops before
// its SourceFile. Bind the forwarded bytes without parsing its dependencies.
function bindReplacement(entry: LibrarySelection) {
  return entry.replacement
    ? { ...entry, digest: stampedDigestFile(entry.target).hash }
    : entry;
}

function family(entry: LibrarySelection): string {
  return entry.libraryName.split('/').slice(0, 2).join('/');
}

/**
Forward library resolution to the original file; never copy its declarations.
*/
export function libraryProjectionFiles(
  receipt: LibraryProjectionReceipt,
): Map<string, string> {
  return new Map(
    receipt.selections
      .filter((entry) => receipt.families.includes(family(entry)))
      .map((entry) => {
        const file = path.join(
          path.dirname(receipt.generatedConfig),
          'node_modules',
          entry.libraryName,
          'package.json',
        );
        return [
          file,
          stringifyJson({ types: createRelativePath(file, entry.target) }),
        ];
      }),
  );
}

function hasSameTargets(left: LibrarySelection[], right: LibrarySelection[]) {
  return (
    left.length === right.length &&
    left.every(
      (entry, index) =>
        entry.fileName === right[index]?.fileName &&
        entry.libraryName === right[index]?.libraryName &&
        entry.target === right[index]?.target,
    )
  );
}

export function projectLibraryInputs(input: {
  project: SourceProject;
  generatedConfigPath: string;
  cache?: NativeAnalysisCache;
}): ReadonlyMap<string, string> {
  const { project, generatedConfigPath, cache } = input;
  const compiler =
    project.context.vueSemanticIdentity?.toolchain.tsModule ?? ts;
  const base = {
    compiler,
    libReplacement: project.options.libReplacement,
    preparationCatalog: true as const,
    profile: {
      sourceConfigPath: project.configPath,
      checker: project.checkerName,
    },
  };
  const selections = collectLibrarySelections({
    kind: 'source',
    ...base,
    configPath: project.configPath,
    cache,
  });
  const generated = collectLibrarySelections({
    kind: 'projection',
    ...base,
    configPath: generatedConfigPath,
  });
  // Include an existing forwarded family even when it currently matches: removing
  // it on regeneration would expose the original drifting lookup again.
  const families = [
    ...new Set(
      [...selections, ...generated]
        .filter((entry) => entry.replacement)
        .map(family),
    ),
  ];
  const receipt: LibraryProjectionReceipt = {
    scope: 'library-selection',
    version: 1,
    compilerVersion: compiler.version,
    checkerName: project.checkerName,
    sourceConfig: project.configPath,
    generatedConfig: generatedConfigPath,
    libReplacement: project.options.libReplacement,
    selections: selections.map(bindReplacement),
    families,
  };
  const files = libraryProjectionFiles(receipt);
  const projected =
    files.size === 0
      ? generated
      : collectLibrarySelections({
          kind: 'projection',
          ...base,
          configPath: generatedConfigPath,
          files,
        });
  if (!hasSameTargets(selections, projected))
    throw new Error(
      `Library selection projection failed: ${generatedConfigPath}`,
    );
  (project.libraryProjections ??= []).push(receipt);
  return files;
}

function isValidLibraryProjection(input: {
  receipt: LibraryProjectionReceipt;
  compiler: typeof ts;
  absentRoots: { source: Set<string>; projection: Set<string> };
}): boolean {
  const { receipt, compiler } = input;
  if (receipt.compilerVersion !== compiler.version) return false;
  const base = {
    compiler,
    libReplacement: receipt.libReplacement,
    preparationCatalog: true as const,
    profile: {
      sourceConfigPath: receipt.sourceConfig,
      checker: receipt.checkerName,
    },
  };
  const source = collectLibrarySelections({
    kind: 'source',
    ...base,
    configPath: receipt.sourceConfig,
    absentRoots: input.absentRoots.source,
  });
  if (
    JSON.stringify(source.map(bindReplacement)) !==
    JSON.stringify(receipt.selections)
  )
    return false;
  return hasSameTargets(
    source,
    collectLibrarySelections({
      kind: 'projection',
      ...base,
      configPath: receipt.generatedConfig,
      absentRoots: input.absentRoots.projection,
    }),
  );
}

export function assertExecutionLibraryProjections(
  graph: PreparedTsconfigGraph,
  inputs: ReadonlySet<string>,
): void {
  // Keep observed source reads separate from generated lookups. Neither
  // proof survives this admission, including a later check on the same graph.
  const absentRoots = {
    source: new Set<string>(),
    projection: new Set<string>(),
  };
  const receipts = graph.libraryProjections ?? [];
  for (const receipt of receipts) {
    if (!inputs.has(receipt.generatedConfig)) continue;
    const compiler =
      graph.governedSources.get(receipt.checkerName)?.get(receipt.sourceConfig)
        ?.context.vueSemanticIdentity?.toolchain.tsModule ?? ts;
    if (!isValidLibraryProjection({ receipt, compiler, absentRoots }))
      throw new Error(
        `Compiler library selections changed: ${receipt.sourceConfig}`,
      );
  }
}
