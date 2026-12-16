import type { ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { compareCodeUnits } from '#utils/collections';
import { toPosixPath, toRelativePath } from '#utils/path';
import { collectActiveFrameworkFamiliesFromGraph } from '../core/build-graph/active-framework-families';
import {
  hasDotSegment,
  skippedDiscoveryDirectories,
} from '../core/discovery-patterns';
import {
  collectDefaultRequiredSourceExtensions,
  createSourceBoundaryExclusionMatcher,
  isUsingDefaultSourceInclude,
} from '../core/workspace/expected-source-files';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { ValidatedWorkspaceContext } from '../core/workspace/validated-context';

const DEFAULT_ON_DEMAND_SOURCE_EXTENSIONS = [
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
] as const;

function normalizeExtension(extension: string): string {
  const trimmed = extension.trim().toLowerCase();
  if (trimmed.length === 0) return '';
  return trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
}

export function collectProofOnDemandExtensions(
  config: ResolvedLiminaConfig,
  generatedGraph: GeneratedTsconfigGraphResult | undefined,
): string[] {
  if (!isUsingDefaultSourceInclude(config)) {
    return [];
  }

  const activeFrameworkFamilies =
    collectActiveFrameworkFamiliesFromGraph(generatedGraph);
  const requiredExtensions = new Set(
    collectDefaultRequiredSourceExtensions(activeFrameworkFamilies).map(
      (extension) => extension.toLowerCase(),
    ),
  );
  const extensions = new Set<string>(DEFAULT_ON_DEMAND_SOURCE_EXTENSIONS);

  if (generatedGraph?.governedSources instanceof Map) {
    for (const units of generatedGraph.governedSources.values()) {
      for (const unit of units.values()) {
        if (unit.semanticAuthority.family !== 'vue') continue;
        for (const rawExtension of unit.context.extensions) {
          const extension = normalizeExtension(rawExtension);
          if (
            extension.length === 0 ||
            requiredExtensions.has(extension) ||
            (activeFrameworkFamilies.has('vue') && extension.endsWith('.vue'))
          ) {
            continue;
          }
          extensions.add(extension);
        }
      }
    }
  }

  return [...extensions].sort(compareCodeUnits);
}

export function createProofOnDemandCoverageMatcher(options: {
  config: ResolvedLiminaConfig;
  generatedGraph: GeneratedTsconfigGraphResult;
  workspaceContext: Pick<ValidatedWorkspaceContext, 'outputRoots'>;
  workspaceLookup: WorkspaceLookupIndex;
}): {
  readonly extensions: readonly string[];
  readonly isAllowed: (filePath: string) => boolean;
} {
  const extensions = collectProofOnDemandExtensions(
    options.config,
    options.generatedGraph,
  );
  if (extensions.length === 0) {
    return { extensions, isAllowed: () => false };
  }

  const hiddenExtensions = collectDefaultRequiredSourceExtensions(
    collectActiveFrameworkFamiliesFromGraph(options.generatedGraph),
  );
  const isExcluded = createSourceBoundaryExclusionMatcher(
    options.config,
    options.workspaceContext,
  );

  return {
    extensions,
    isAllowed: (filePath) => {
      const normalized = filePath.toLowerCase();
      if (
        !options.workspaceLookup.isInsideActivatedRegion(filePath) ||
        isExcluded(filePath)
      )
        return false;
      const owner = options.workspaceLookup.findPackageForFile(filePath);
      if (owner === null) return false;
      const local = toPosixPath(toRelativePath(owner.directory, filePath));
      const isIgnored = local
        .split('/')
        .some((part) => skippedDiscoveryDirectories.has(part));
      return (
        !isIgnored &&
        (extensions.some((extension) => normalized.endsWith(extension)) ||
          (hasDotSegment(local) &&
            hiddenExtensions.some((extension) =>
              normalized.endsWith(extension),
            )))
      );
    },
  };
}
