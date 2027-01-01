import type {
  AnalyzedTsconfigGraph,
  PreparedTsconfigGraph,
} from '#core/build-graph/runner';
import type { PackageOwner, WorkspacePackage } from '#core/workspace/actions';
import { compareCodeUnits } from '#utils/collections';
import { createHash } from 'node:crypto';
import { isDeclarationFile } from '../core/import-graph/declaration-classifier';
import type { WorkspaceDependencyDeclaration } from '../core/packages/authority';
import type { ValidatedWorkspaceContext } from '../core/workspace/validated-context';
import { observeFile } from './observed-content';

function stableDigest(value: unknown): string {
  const hash = createHash('sha256');
  const visit = (item: unknown): void => {
    if (item === null || item === undefined) {
      hash.update(String(item));
      return;
    }
    if (typeof item === 'string') {
      hash.update('s:');
      hash.update(JSON.stringify(item));
      return;
    }
    if (typeof item === 'number' || typeof item === 'boolean') {
      hash.update(`${typeof item}:${String(item)}\0`);
      return;
    }
    if (item instanceof Uint8Array) {
      hash.update('b:');
      hash.update(item);
      hash.update('\0');
      return;
    }
    if (Array.isArray(item)) {
      hash.update('[');
      for (const element of item) visit(element);
      hash.update(']');
      return;
    }
    if (item instanceof Set) {
      hash.update('S[');
      const values = [...item].sort((a, b) =>
        compareCodeUnits(String(a), String(b)),
      );
      for (const element of values) visit(element);
      hash.update(']');
      return;
    }
    if (item instanceof Map) {
      hash.update('M{');
      const keys = item
        .keys()
        .toArray()
        .sort((a, b) => compareCodeUnits(String(a), String(b)));
      for (const key of keys) {
        visit(key);
        hash.update('=');
        visit(item.get(key));
      }
      hash.update('}');
      return;
    }
    if (typeof item !== 'object') {
      return;
    }
    hash.update('{');
    const keys = Object.keys(item).sort(compareCodeUnits);
    for (const key of keys) {
      const value_ = (item as Record<string, unknown>)[key];
      if (typeof value_ === 'function' || typeof value_ === 'symbol') continue;
      visit(key);
      hash.update(':');
      visit(value_);
    }
    hash.update('}');
  };
  visit(value);
  return hash.digest('hex');
}

export function hashGovernanceInput(value: unknown): string {
  return stableDigest(value);
}

interface GraphTopologyInputs
  extends Pick<
    AnalyzedTsconfigGraph,
    | 'checkers'
    | 'checkerEntries'
    | 'dtsToSource'
    | 'purpose'
    | 'sourceToBuild'
    | 'sourceToDts'
    | 'typeInputProjections'
  > {
  governedSummary: [string, string, unknown][];
  virtualInputs: Map<string, string | null>;
  ownership: AnalyzedTsconfigGraph['manifest']['ownership']['configs'];
}

export function graphTopologyInputs(
  graph: AnalyzedTsconfigGraph,
): GraphTopologyInputs {
  const governedSummary: [string, string, unknown][] = [];
  for (const [checkerName, units] of graph.governedSources) {
    for (const [configPath, unit] of units) {
      governedSummary.push([
        checkerName,
        configPath,
        {
          buildProjection: unit.buildProjection,
          checkConfigPath: unit.checkConfigPath,
          checkReferences: unit.checkReferences,
          declarationFileNames: unit.declarationFileNames,
          declarationReferences: unit.declarationReferences,
          frameworkCapabilities: unit.frameworkCapabilities,
          frameworkPromotion: unit.frameworkPromotion,
          ownedFileNames: unit.ownedFileNames,
          packageRootDir: unit.packageRootDir,
          primaryCheckerName: unit.primaryCheckerName,
          semanticAuthority: unit.semanticAuthority.family,
          vue: unit.context.vueSemanticIdentity && {
            configClosure: unit.context.vueSemanticIdentity.configClosure,
            extensions: unit.context.vueSemanticIdentity.extensions,
            fileNames: unit.context.vueSemanticIdentity.fileNames,
            options: unit.context.vueSemanticIdentity.options,
            references: unit.context.vueSemanticIdentity.projectReferences,
            paths: unit.context.vueSemanticIdentity.toolchain.paths,
            versions: unit.context.vueSemanticIdentity.toolchain.versions,
          },
        },
      ]);
    }
  }
  // Coverage parses config text and observes which declaration mirrors
  // exist. Neither the declaration bodies nor publication ledgers are configs.
  const virtualInputs = new Map<string, string | null>();
  for (const file of graph.generatedFiles.keys()) {
    if (
      file === graph.manifestPath ||
      file.endsWith('/generated-artifacts/manifest.json')
    )
      continue;
    virtualInputs.set(
      file,
      isDeclarationFile(file) ? null : (graph.generatedFiles.get(file) ?? null),
    );
  }
  return {
    checkers: graph.checkers,
    checkerEntries: graph.checkerEntries,
    dtsToSource: graph.dtsToSource,
    virtualInputs,
    governedSummary,
    // Preserve the final role and owner without internal resolution traces,
    // candidate evidence or Knip metadata.
    ownership: graph.manifest.ownership.configs,
    purpose: graph.purpose,
    sourceToBuild: graph.sourceToBuild,
    sourceToDts: graph.sourceToDts,
    typeInputProjections: graph.typeInputProjections,
  };
}

export function computeGraphTopologyDigest(
  graph: PreparedTsconfigGraph,
): string {
  return stableDigest(graphTopologyInputs(graph));
}

// Scope changes depend on placement and identity, not package metadata.
export function packageScopeVersion(
  context: ValidatedWorkspaceContext,
): string {
  return stableDigest({
    packages: context.packageIdentities.map(
      ({ canonicalDirectory, displayDirectory, package: owner }) => [
        canonicalDirectory,
        displayDirectory,
        owner.name,
      ],
    ),
    boundaries: context.boundaries,
    extended: context.extendedPackageScopes,
    outputs: context.outputRoots,
    root: context.workspaceRootDir,
  });
}

export function computeWorkspaceDigest(options: {
  packageOwners: readonly PackageOwner[];
  workspaceContext: ValidatedWorkspaceContext;
  workspaceDependencyDeclarations: readonly WorkspaceDependencyDeclaration[];
  workspacePackages: readonly WorkspacePackage[];
}): string {
  return stableDigest({
    descriptorCandidates: options.workspaceContext.descriptorCandidates,
    extended: options.workspaceContext.extendedPackageScopes.map(
      ({ packageJsonPath }) => [packageJsonPath, observeFile(packageJsonPath)],
    ),
    outputRoots: options.workspaceContext.outputRoots,
    packageIdentities: options.workspaceContext.packageIdentities,
    packageOwners: options.packageOwners,
    sourceConfigPaths: options.workspaceContext.sourceConfigPaths,
    workspaceDependencyDeclarations: options.workspaceDependencyDeclarations,
    workspacePackages: options.workspacePackages,
    workspaceRootDir: options.workspaceContext.workspaceRootDir,
  });
}
