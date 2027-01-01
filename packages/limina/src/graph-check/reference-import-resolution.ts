import type { ImportRecord, ProjectInfo } from '#core/import-graph/context';
import { isDeclarationFile as isDeclarationFileFamily } from '../core/import-graph/declaration-classifier';
import type { ManagedOutputDeclarationProvider } from '../core/import-graph/managed-output-provider';
import type { ProjectDependency } from '../core/project-dependencies/contracts';
import { getResolvedWorkspacePackage } from '../governance/import-resolution';
import type {
  ExpectedReferenceCollectionContext,
  GraphImportResolution,
} from './reference-types';

interface ManagedResolution {
  attribution: ManagedOutputDeclarationProvider | null;
  resolvedFilePath: string;
  targetProjectPath: string | null;
}

interface ManagedOutputOptions {
  context: ExpectedReferenceCollectionContext;
  graphResolvedFilePath: string;
  project: ProjectInfo;
}

function getManagedAttribution(options: ManagedOutputOptions): {
  attribution: ManagedOutputDeclarationProvider;
  importingCheckerName: string;
} | null {
  const importingCheckerName = options.context.projectCheckerNamesByPath.get(
    options.project.configPath,
  );
  if (!importingCheckerName) {
    return null;
  }

  const attribution = options.context.managedOutputLookup.resolve(
    options.graphResolvedFilePath,
    importingCheckerName,
  );
  return attribution ? { attribution, importingCheckerName } : null;
}

function createDeclarationResolution(
  options: ManagedOutputOptions,
): ManagedResolution {
  const managed = getManagedAttribution(options);
  return {
    attribution: managed?.attribution ?? null,
    resolvedFilePath: options.graphResolvedFilePath,
    targetProjectPath: null,
  };
}

function createSourceResolution(
  graphResolvedFilePath: string,
): ManagedResolution {
  return {
    attribution: null,
    resolvedFilePath: graphResolvedFilePath,
    targetProjectPath: null,
  };
}

function resolveManagedOutput(
  options: ManagedOutputOptions,
): ManagedResolution | null {
  return isDeclarationFileFamily(options.graphResolvedFilePath)
    ? createDeclarationResolution(options)
    : createSourceResolution(options.graphResolvedFilePath);
}

interface ImportResolutionOptions {
  context: ExpectedReferenceCollectionContext;
  filePath: string;
  importRecord: ImportRecord;
  project: ProjectInfo;
  projectDependency: ProjectDependency;
}
function createAllowedResolution(options: {
  base: ImportResolutionOptions;
  managed: ManagedResolution;
  targetPackage: ReturnType<
    ExpectedReferenceCollectionContext['workspaceLookup']['findPackageForSpecifier']
  >;
}): GraphImportResolution | null {
  const targetWorkspacePackageForResolved = getResolvedWorkspacePackage(
    options.managed.resolvedFilePath,
    options.base.context.workspaceLookup,
  );

  return {
    graphResolvedFilePath: options.managed.resolvedFilePath,
    importer: options.base.context.workspaceLookup.findImporterForFile(
      options.base.importRecord.filePath,
    ),
    managedOutputAttribution: options.managed.attribution,
    managedOutputTargetProjectPath: options.managed.targetProjectPath,
    resolvedFilePath: options.managed.resolvedFilePath,
    targetPackage: options.targetPackage,
    targetPackageForGraph: targetWorkspacePackageForResolved,
    targetWorkspacePackageForResolved,
  };
}

export function resolveImportForReferenceExpectation(
  options: ImportResolutionOptions,
): GraphImportResolution | null {
  return options.projectDependency.referenceRequirement === null
    ? null
    : resolveImportForGraphGovernance(options);
}

export function resolveImportForGraphGovernance(
  options: ImportResolutionOptions,
): GraphImportResolution | null {
  const targetPackage = options.context.workspaceLookup.findPackageForSpecifier(
    options.importRecord.specifier,
  );
  const graphResolvedFilePath = options.projectDependency.resolvedFilePath;

  const managed = resolveManagedOutput({
    context: options.context,
    graphResolvedFilePath,
    project: options.project,
  });
  if (!managed) {
    return null;
  }

  return createAllowedResolution({
    base: options,
    managed,
    targetPackage,
  });
}
