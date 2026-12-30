import path from 'pathe';
import { escapePath } from 'tinyglobby';

import type { ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { analysisHash } from '#utils/analysis-hash';
import { compareCodeUnits } from '#utils/collections';
import {
  isPathInsideDirectory,
  toPosixPath,
  toRelativePath,
} from '#utils/path';
import {
  type ActiveFrameworkFamily,
  collectActiveFrameworkFamiliesFromGraph,
} from '../build-graph/active-framework-families';
import { collectActivatedPackageFileCandidates } from './file-candidates';
import type {
  ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from './validated-context';

export type ActiveFrameworkSourceFamily = ActiveFrameworkFamily;

const typeScriptExtensions = [
  '.ts',
  '.tsx',
  '.d.ts',
  '.mts',
  '.d.mts',
  '.cts',
  '.d.cts',
] as const;

const structuralIgnores = [
  '**/bower_components/**',
  '**/jspm_packages/**',
  '**/.vitepress/cache/**',
  '**/.vitepress/dist/**',
];

export function collectDefaultRequiredSourceExtensions(
  families: ReadonlySet<ActiveFrameworkFamily> = new Set(),
): string[] {
  return [
    ...typeScriptExtensions,
    ...[...families].sort(compareCodeUnits).map((family) => `.${family}`),
  ];
}

// The validated descriptor walk has already decided which hidden configs
// survive entry selection, solution reachability and output-root cuts.
function visibleHiddenDirectories(
  context: ValidatedWorkspaceContext,
): Set<string> {
  const directories = new Set<string>();
  for (const file of context.sourceConfigPaths) {
    for (
      let directory = path.dirname(file);
      directory !== path.dirname(directory);
      directory = path.dirname(directory)
    ) {
      if (path.basename(directory).startsWith('.')) directories.add(directory);
    }
  }
  return directories;
}

const ignoredSourceDirectoryPattern =
  /(?:^|\/)(?:bower_components|jspm_packages|\.vitepress\/(?:cache|dist))\//u;

function isVisible(
  file: string,
  root: string,
  admitted: ReadonlySet<string>,
): boolean {
  const relative = toPosixPath(toRelativePath(root, file));
  if (ignoredSourceDirectoryPattern.test(relative)) return false;
  if (!relative.startsWith('.') && !relative.includes('/.')) return true;
  let directory = root;
  const parents = relative.split('/').slice(0, -1);
  for (const part of parents) {
    directory = path.join(directory, part);
    if (part.startsWith('.') && !admitted.has(directory)) return false;
  }
  return true;
}

export async function collectExpectedSourceFiles(
  config: ResolvedLiminaConfig,
  graph: GeneratedTsconfigGraphResult | undefined,
  context: ValidatedWorkspaceContext,
  options?: {
    activeFrameworkFamilies?: ReadonlySet<ActiveFrameworkFamily>;
    pathIndex?: WorkspaceRegionPathIndex;
  },
): Promise<Set<string>> {
  const families = new Set(
    options?.activeFrameworkFamilies ??
      collectActiveFrameworkFamiliesFromGraph(graph),
  );
  const named = config.regions?.checkers;
  if (named?.['vue-tsc']) families.add('vue');
  if (named?.astro) families.add('astro');
  if (named?.['svelte-check']) families.add('svelte');
  const extensions = collectDefaultRequiredSourceExtensions(families);
  const admitted = visibleHiddenDirectories(context);
  const candidates = await collectActivatedPackageFileCandidates(
    context,
    {
      dot: true,
      ignoreForPackage: (root) => [
        ...structuralIgnores,
        ...context.outputRoots
          .filter((output) => isPathInsideDirectory(output, root))
          .map(
            (output) =>
              `${escapePath(toPosixPath(toRelativePath(root, output)))}/**`,
          ),
      ],
      key: analysisHash([
        'proof',
        extensions,
        [...admitted].sort(compareCodeUnits),
        context.outputRoots,
      ]),
      matches(file, root) {
        // Output roots are already filtered by WorkspaceRegionPathIndex in
        // collectActivatedPackageFileCandidates (both lexically and canonically).
        return (
          extensions.some((extension) => file.endsWith(extension)) &&
          isVisible(file, root, admitted)
        );
      },
    },
    options?.pathIndex,
  );
  return new Set(candidates);
}
