import type { ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import type { WorkspacePackage } from '#core/workspace/actions';
import { uniqueCodeUnitSortedStrings as uniqueSortedStrings } from '#utils/collections';
import { toRelativePath } from '#utils/path';
import type { WorkspaceDependencyDeclaration } from '../../core/packages/authority';
import {
  getPackageOwnerIdentity,
  type PackageOwnerIdentity,
} from '../../core/workspace/owner-identity';
import type { ValidatedWorkspaceContext } from '../../core/workspace/validated-context';
import type { SourceFinding } from '../findings';
import type { KnipOwnerProject, KnipSourceAnalysisGroup } from '../knip';
import { collectUnusedDependencyIgnore } from './dependency-ignore';
import { collectGeneratedArtifactSourceEntryPatterns } from './generated-entries';
import {
  hasDefinedProperty,
  type KnipConfiguredFields,
  type LoadedRootKnipConfig,
  resolveRootKnipWorkspaceConfig,
} from './root-config';
import {
  createKnipSourceAnalysisGroups,
  type SourceKnipWorkspaceConfigRecord,
} from './routing';
import {
  collectManifestSourceEntryPatterns,
  createOwnerSourceFileKey,
  type OwnerSourceModuleSet,
} from './unused';
import { collectUnusedModuleConfig } from './unused/config';

export interface KnipAnalysisPlan {
  analysisGroups: KnipSourceAnalysisGroup[];
  configuredFieldsByOwner: Map<PackageOwnerIdentity, KnipConfiguredFields>;
  ignoredDependencies: Set<string>;
  ignoredModuleKeys: Set<string>;
  includeFiles: boolean;
  knipFileReportingOwners: Set<PackageOwnerIdentity>;
  needsDependencyAnalysis: boolean;
  ownerProjects: KnipOwnerProject[];
}

function collectConfiguredFieldsByOwner(
  knipWorkspaceConfigs: Map<
    PackageOwnerIdentity,
    SourceKnipWorkspaceConfigRecord
  >,
): Map<PackageOwnerIdentity, KnipConfiguredFields> {
  const configured = new Map<PackageOwnerIdentity, KnipConfiguredFields>();
  for (const [ownerIdentity, workspaceConfig] of knipWorkspaceConfigs) {
    configured.set(ownerIdentity, {
      hasEntry: hasDefinedProperty(workspaceConfig, 'entry'),
      hasIgnoreDependencies: hasDefinedProperty(
        workspaceConfig,
        'ignoreDependencies',
      ),
      hasIgnoreFiles: hasDefinedProperty(workspaceConfig, 'ignoreFiles'),
    });
  }
  return configured;
}

function collectRootKnipOwnerOverrides(options: {
  configuredFieldsByOwner: ReadonlyMap<
    PackageOwnerIdentity,
    KnipConfiguredFields
  >;
  rootDir: string;
  rootKnipConfig: LoadedRootKnipConfig | null | undefined;
  workspaceContext: ValidatedWorkspaceContext;
  workspacePackages: readonly WorkspacePackage[];
}): {
  customEntryOwners: Set<PackageOwnerIdentity>;
  customProjectOwners: Set<PackageOwnerIdentity>;
  fileReportingOwners: Set<PackageOwnerIdentity>;
} {
  const customEntryOwners = new Set<PackageOwnerIdentity>();
  const customProjectOwners = new Set<PackageOwnerIdentity>();
  const fileReportingOwners = new Set<PackageOwnerIdentity>();
  if (options.rootKnipConfig === null || options.rootKnipConfig === undefined) {
    return { customEntryOwners, customProjectOwners, fileReportingOwners };
  }
  const isSingleWorkspace = options.workspacePackages.length <= 1;
  for (const workspacePackage of options.workspacePackages) {
    const ownerIdentity = getPackageOwnerIdentity(
      options.workspaceContext,
      workspacePackage.directory,
    );
    const workspaceKey = toRelativePath(
      options.rootDir,
      workspacePackage.directory,
    );
    const matched = resolveRootKnipWorkspaceConfig(
      options.rootKnipConfig,
      workspaceKey,
      { isSingleWorkspace },
    );
    const configured = options.configuredFieldsByOwner.get(ownerIdentity);
    const hasCustomEntry =
      !(configured?.hasEntry ?? false) && hasDefinedProperty(matched, 'entry');
    const hasCustomProject = hasDefinedProperty(matched, 'project');
    if (hasCustomEntry) {
      customEntryOwners.add(ownerIdentity);
    }
    if (hasCustomProject) {
      customProjectOwners.add(ownerIdentity);
    }
    if (hasCustomEntry || hasCustomProject) {
      fileReportingOwners.add(ownerIdentity);
    }
  }
  return { customEntryOwners, customProjectOwners, fileReportingOwners };
}

function collectRequiredOwnerIdentities(options: {
  customProjectOwners: ReadonlySet<PackageOwnerIdentity>;
  declarations: WorkspaceDependencyDeclaration[];
  knipWorkspaceConfigs: Map<
    PackageOwnerIdentity,
    SourceKnipWorkspaceConfigRecord
  >;
  ownerModuleSets: OwnerSourceModuleSet[];
}): Set<PackageOwnerIdentity> {
  return new Set([
    ...options.declarations.map((declaration) => declaration.importerIdentity),
    ...options.ownerModuleSets.map((moduleSet) => moduleSet.ownerIdentity),
    ...options.knipWorkspaceConfigs.keys(),
    ...options.customProjectOwners,
  ]);
}

function createEntryPatternsByOwnerIdentity(options: {
  generatedGraph: GeneratedTsconfigGraphResult;
  ownerModuleSets: OwnerSourceModuleSet[];
  configuredPatterns: Map<PackageOwnerIdentity, string[]>;
  workspaceContext: ValidatedWorkspaceContext;
}): Map<PackageOwnerIdentity, string[]> {
  return new Map(
    options.ownerModuleSets.flatMap((moduleSet) => {
      const ownerIdentity = moduleSet.ownerIdentity;

      return [
        [
          ownerIdentity,
          uniqueSortedStrings([
            ...(options.configuredPatterns.get(ownerIdentity) ?? []),
            ...collectGeneratedArtifactSourceEntryPatterns({
              generatedGraph: options.generatedGraph,
              workspaceContext: options.workspaceContext,
              moduleSet,
            }),
          ]),
        ] as const,
      ];
    }),
  );
}

function getOwnerEntryPatterns(options: {
  entryPatternsByOwnerIdentity: Map<PackageOwnerIdentity, string[]>;
  moduleSet: OwnerSourceModuleSet;
}): string[] {
  const ownerIdentity = options.moduleSet.ownerIdentity;

  return uniqueSortedStrings([
    ...(options.entryPatternsByOwnerIdentity.get(ownerIdentity) ?? []),
    ...collectManifestSourceEntryPatterns(options.moduleSet),
  ]);
}

function getIgnoredProjectFiles(options: {
  ignoredModuleKeys: Set<string>;
  moduleSet: OwnerSourceModuleSet;
}): string[] {
  const ownerIdentity = options.moduleSet.ownerIdentity;

  return options.moduleSet.files
    .filter((filePath) =>
      options.ignoredModuleKeys.has(
        createOwnerSourceFileKey(ownerIdentity, filePath),
      ),
    )
    .map((filePath) =>
      toRelativePath(options.moduleSet.owner.directory, filePath),
    )
    .sort((left, right) => Number(left > right) - Number(left < right));
}

function getProjectFiles(options: {
  includeFiles: boolean;
  moduleSet: OwnerSourceModuleSet;
}): string[] {
  return options.includeFiles
    ? options.moduleSet.files
        .map((filePath) =>
          toRelativePath(options.moduleSet.owner.directory, filePath),
        )
        .sort((left, right) => Number(left > right) - Number(left < right))
    : [];
}

function getVirtualEntryFiles(options: {
  customEntryOwners: ReadonlySet<PackageOwnerIdentity>;
  moduleSet: OwnerSourceModuleSet;
}): string[] {
  return options.moduleSet.checkUnusedFiles ||
    options.customEntryOwners.has(options.moduleSet.ownerIdentity)
    ? []
    : options.moduleSet.files;
}

function createKnipOwnerProjects(options: {
  customEntryOwners: ReadonlySet<PackageOwnerIdentity>;
  entryPatternsByOwnerIdentity: Map<PackageOwnerIdentity, string[]>;
  ignoredModuleKeys: Set<string>;
  includeFiles: boolean;
  ownerModuleSets: OwnerSourceModuleSet[];
}): KnipOwnerProject[] {
  return options.ownerModuleSets.map((moduleSet) => ({
    directory: moduleSet.owner.directory,
    entryFiles: getOwnerEntryPatterns({ ...options, moduleSet }),
    ignoreFiles: getIgnoredProjectFiles({ ...options, moduleSet }),
    projectFiles: getProjectFiles({ ...options, moduleSet }),
    virtualEntrySourceFiles: getVirtualEntryFiles({
      customEntryOwners: options.customEntryOwners,
      moduleSet,
    }),
  }));
}

export function createKnipAnalysisPlan(options: {
  config: ResolvedLiminaConfig;
  declarations: WorkspaceDependencyDeclaration[];
  findings: SourceFinding[];
  generatedGraph: GeneratedTsconfigGraphResult;
  knipWorkspaceConfigs: Map<
    PackageOwnerIdentity,
    SourceKnipWorkspaceConfigRecord
  >;
  ownerModuleSets: OwnerSourceModuleSet[];
  rootKnipConfig?: LoadedRootKnipConfig | null;
  workspacePackages: WorkspacePackage[];
  workspaceContext: ValidatedWorkspaceContext;
}): KnipAnalysisPlan {
  const configuredFieldsByOwner = collectConfiguredFieldsByOwner(
    options.knipWorkspaceConfigs,
  );
  const rootKnipOverrides = collectRootKnipOwnerOverrides({
    configuredFieldsByOwner,
    rootDir: options.config.rootDir,
    rootKnipConfig: options.rootKnipConfig,
    workspaceContext: options.workspaceContext,
    workspacePackages: options.workspacePackages,
  });
  const ignoredDependencies = collectUnusedDependencyIgnore({
    declarations: options.declarations,
    findings: options.findings,
    knipWorkspaceConfigs: options.knipWorkspaceConfigs,
    workspacePackages: options.workspacePackages,
  });
  const unusedModuleConfig = collectUnusedModuleConfig({
    config: options.config,
    findings: options.findings,
    knipWorkspaceConfigs: options.knipWorkspaceConfigs,
    ownerModuleSets: options.ownerModuleSets,
  });
  const isIncludeFiles =
    options.ownerModuleSets.length > 0 ||
    rootKnipOverrides.customProjectOwners.size > 0;
  const isNeedsDependencyAnalysis =
    options.workspacePackages.length > 0 && options.declarations.length > 0;
  const ownerProjects = createKnipOwnerProjects({
    customEntryOwners: rootKnipOverrides.customEntryOwners,
    entryPatternsByOwnerIdentity: createEntryPatternsByOwnerIdentity({
      configuredPatterns: unusedModuleConfig.entryPatternsByOwnerIdentity,
      workspaceContext: options.workspaceContext,
      generatedGraph: options.generatedGraph,
      ownerModuleSets: options.ownerModuleSets,
    }),
    ignoredModuleKeys: unusedModuleConfig.ignoredKeys,
    includeFiles: isIncludeFiles,
    ownerModuleSets: options.ownerModuleSets,
  });

  return {
    analysisGroups: createKnipSourceAnalysisGroups({
      config: options.config,
      generatedGraph: options.generatedGraph,
      requiredOwnerIdentities: collectRequiredOwnerIdentities({
        customProjectOwners: rootKnipOverrides.customProjectOwners,
        declarations: options.declarations,
        knipWorkspaceConfigs: options.knipWorkspaceConfigs,
        ownerModuleSets: options.ownerModuleSets,
      }),
      workspacePackages: options.workspacePackages,
      workspaceContext: options.workspaceContext,
    }),
    configuredFieldsByOwner,
    ignoredDependencies,
    ignoredModuleKeys: unusedModuleConfig.ignoredKeys,
    includeFiles: isIncludeFiles,
    knipFileReportingOwners: rootKnipOverrides.fileReportingOwners,
    needsDependencyAnalysis: isNeedsDependencyAnalysis,
    ownerProjects,
  };
}
