import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import {
  resolvePhysicalPath,
  withPhysicalRootBatch,
} from '#utils/physical-file-identity';
import { createHash } from 'node:crypto';
import type { SourceConfigCoverageIndex } from '../../domain/analysis/native-coverage';
import { FileOwnerLookup } from '../build-graph/file-owner-lookup';
import { regionsForCoverage } from '../declaration-governance/regions';
import type { WorkspaceRegionPathIndex } from '../workspace/validated-context';
import { nativeFingerprint } from './native-file-identity';

function getRealPath(fileName: string): string {
  try {
    return resolvePhysicalPath(fileName);
  } catch {
    return normalizeAbsolutePath(fileName);
  }
}

function getPathIdentities(fileName: string): string[] {
  return [...new Set([normalizeAbsolutePath(fileName), getRealPath(fileName)])];
}

export interface WorkspaceSourceBoundary {
  readonly sourceConfigCoverage?: SourceConfigCoverageIndex;
  readonly identity: string;
  readonly governance?: {
    membership: FileOwnerLookup;
    isWorkspaceFile(fileName: string): boolean;
  };
  has(fileName: string): boolean;
}

export function createWorkspaceSourceBoundary(
  fileNames: Iterable<string>,
  governance?: WorkspaceSourceBoundary['governance'],
  sourceConfigCoverage?: SourceConfigCoverageIndex,
): WorkspaceSourceBoundary {
  const pathIdentitiesByFileName = new Map<string, readonly string[]>();
  const getCachedPathIdentities = (fileName: string): readonly string[] => {
    const normalized = normalizeAbsolutePath(fileName);
    const cached = pathIdentitiesByFileName.get(normalized);
    if (cached !== undefined) return cached;
    const resolved = getPathIdentities(normalized);
    pathIdentitiesByFileName.set(normalized, resolved);
    return resolved;
  };
  const identities = new Set<string>();
  withPhysicalRootBatch(fileNames, () => {
    for (const fileName of fileNames) {
      for (const identity of getCachedPathIdentities(fileName)) {
        identities.add(identity);
      }
    }
  });
  const sortedIdentities = [...identities].sort(compareCodeUnits);
  return {
    sourceConfigCoverage,
    governance,
    identity: computeBoundaryIdentity(
      sortedIdentities,
      governance,
      sourceConfigCoverage,
    ),
    has(fileName: string): boolean {
      return getCachedPathIdentities(fileName).some((identity) =>
        identities.has(identity),
      );
    },
  };
}

function computeBoundaryIdentity(
  sortedIdentities: readonly string[],
  governance: WorkspaceSourceBoundary['governance'],
  sourceConfigCoverage: SourceConfigCoverageIndex | undefined,
): string {
  const hash = createHash('sha256');
  hash.update('workspace-source-boundary-v3\0');
  const coverage = coverageIdentity(sourceConfigCoverage);
  hash.update(coverage === null ? '\0' : `1:${coverage}\0`);
  for (const file of sortedIdentities) {
    hash.update(`${file.length}:${file}\0`);
    const owners = governance?.membership.get(file);
    if (owners !== undefined && owners.length > 0) {
      hash.update(`${owners.length}:`);
      for (const owner of owners) {
        hash.update(`${owner.length}:${owner},`);
      }
    } else {
      hash.update('0:');
    }
    hash.update('\n');
  }
  return `workspace-source-boundary-v3:${hash.digest('hex')}`;
}

function coverageIdentity(index: SourceConfigCoverageIndex | undefined) {
  return index === undefined ? null : nativeFingerprint(index);
}

export function createWorkspaceSourceBoundaryFromProjects(
  projects: Iterable<{
    fileNames: readonly string[];
    ownedFileNames?: readonly string[];
    configPath?: string;
    packageRootDir?: string;
  }>,
  options: {
    membership?: FileOwnerLookup;
    regions?: Pick<WorkspaceRegionPathIndex, 'isInsideActivatedRegion'>;
    sourceConfigCoverage?: SourceConfigCoverageIndex;
  } = {},
): WorkspaceSourceBoundary {
  const inputs = [...projects];
  const { sourceConfigCoverage } = options;
  const regions = options.regions ?? regionsForCoverage(sourceConfigCoverage);
  const membership =
    options.membership ??
    new FileOwnerLookup(
      inputs.flatMap((project) =>
        project.configPath === undefined
          ? []
          : [
              {
                configPath: project.configPath,
                fileNames: project.ownedFileNames ?? project.fileNames,
              },
            ],
      ),
    );
  return createWorkspaceSourceBoundary(
    inputs.flatMap((project) => project.ownedFileNames ?? project.fileNames),
    {
      membership,
      isWorkspaceFile: (file) =>
        regions?.isInsideActivatedRegion(file) ?? false,
    },
    sourceConfigCoverage,
  );
}
