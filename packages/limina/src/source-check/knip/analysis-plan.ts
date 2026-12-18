import type { ResolvedLiminaConfig } from '#config/runner';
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
  createRootKnipIgnoredWorkspaceMatcher,
  hasDefinedProperty,
  type KnipConfiguredFields,
  type LoadedRootKnipConfig,
  resolveRootKnipWorkspaceConfig,
} from './root-config';
import type { KnipGeneratedGraphSlice } from './routing';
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
  knipDeclarations: WorkspaceDependencyDeclaration[];
  knipFileReportingOwners: Set<PackageOwnerIdentity>;
  knipOwnerModuleSets: OwnerSourceModuleSet[];
  knipWorkspacePackages: WorkspacePackage[];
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
  generatedGraph: Pick<
    KnipGeneratedGraphSlice,
    'generatedFiles' | 'generatedKnipConfigs'
  >;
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

function collectIgnoredKnipOwnerIdentities(options: {
  rootDir: string;
  rootKnipConfig: LoadedRootKnipConfig | null | undefined;
  workspaceContext: ValidatedWorkspaceContext;
  workspacePackages: readonly WorkspacePackage[];
}): Set<PackageOwnerIdentity> {
  const isIgnoredWorkspace = createRootKnipIgnoredWorkspaceMatcher(
    options.rootKnipConfig,
  );
  const ignoredOwners = new Set<PackageOwnerIdentity>();
  for (const workspacePackage of options.workspacePackages) {
    const workspaceKey = toRelativePath(
      options.rootDir,
      workspacePackage.directory,
    );
    if (!isIgnoredWorkspace(workspaceKey)) {
      continue;
    }
    ignoredOwners.add(
      getPackageOwnerIdentity(
        options.workspaceContext,
        workspacePackage.directory,
      ),
    );
  }
  return ignoredOwners;
}

export function createKnipAnalysisPlan(options: {
  config: ResolvedLiminaConfig;
  declarations: WorkspaceDependencyDeclaration[];
  findings: SourceFinding[];
  generatedGraph: Pick<
    KnipGeneratedGraphSlice,
    'generatedFiles' | 'generatedKnipConfigs'
  >;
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
  const ignoredOwners = collectIgnoredKnipOwnerIdentities({
    rootDir: options.config.rootDir,
    rootKnipConfig: options.rootKnipConfig,
    workspaceContext: options.workspaceContext,
    workspacePackages: options.workspacePackages,
  });
  const knipWorkspacePackages = options.workspacePackages.filter(
    (workspacePackage) =>
      !ignoredOwners.has(
        getPackageOwnerIdentity(
          options.workspaceContext,
          workspacePackage.directory,
        ),
      ),
  );
  const knipOwnerModuleSets = options.ownerModuleSets.filter(
    (moduleSet) => !ignoredOwners.has(moduleSet.ownerIdentity),
  );
  const knipDeclarations = options.declarations.filter(
    (declaration) => !ignoredOwners.has(declaration.importerIdentity),
  );
  const activeKnipWorkspaceConfigs = new Map(
    [...options.knipWorkspaceConfigs].filter(
      ([ownerIdentity]) => !ignoredOwners.has(ownerIdentity),
    ),
  );
  const rootKnipOverrides = collectRootKnipOwnerOverrides({
    configuredFieldsByOwner,
    rootDir: options.config.rootDir,
    rootKnipConfig: options.rootKnipConfig,
    workspaceContext: options.workspaceContext,
    workspacePackages: knipWorkspacePackages,
  });
  const isIncludeFiles =
    knipOwnerModuleSets.length > 0 ||
    rootKnipOverrides.customProjectOwners.size > 0;
  const isNeedsDependencyAnalysis =
    knipWorkspacePackages.length > 0 && knipDeclarations.length > 0;
  const ownerProjects = createKnipOwnerProjects({
    customEntryOwners: rootKnipOverrides.customEntryOwners,
    entryPatternsByOwnerIdentity: createEntryPatternsByOwnerIdentity({
      configuredPatterns: unusedModuleConfig.entryPatternsByOwnerIdentity,
      workspaceContext: options.workspaceContext,
      generatedGraph: options.generatedGraph,
      ownerModuleSets: knipOwnerModuleSets,
    }),
    ignoredModuleKeys: unusedModuleConfig.ignoredKeys,
    includeFiles: isIncludeFiles,
    ownerModuleSets: knipOwnerModuleSets,
  });

  return {
    analysisGroups: createKnipSourceAnalysisGroups({
      config: options.config,
      generatedGraph: options.generatedGraph,
      requiredOwnerIdentities: collectRequiredOwnerIdentities({
        customProjectOwners: rootKnipOverrides.customProjectOwners,
        declarations: knipDeclarations,
        knipWorkspaceConfigs: activeKnipWorkspaceConfigs,
        ownerModuleSets: knipOwnerModuleSets,
      }),
      workspacePackages: knipWorkspacePackages,
      workspaceContext: options.workspaceContext,
    }),
    configuredFieldsByOwner,
    ignoredDependencies,
    ignoredModuleKeys: unusedModuleConfig.ignoredKeys,
    includeFiles: isIncludeFiles,
    knipDeclarations,
    knipFileReportingOwners: rootKnipOverrides.fileReportingOwners,
    knipOwnerModuleSets,
    knipWorkspacePackages,
    needsDependencyAnalysis: isNeedsDependencyAnalysis,
    ownerProjects,
  };
}
