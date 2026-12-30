import type { ResolvedLiminaConfig } from '#config/runner';
import type { WorkspacePackage } from '#core/workspace/actions';
import { uniqueCodeUnitSortedStrings as uniqueSortedStrings } from '#utils/collections';
import { toRelativePath } from '#utils/path';
import { escapePath } from 'tinyglobby';
import {
  createWorkspaceDependencyKey,
  type WorkspaceDependencyDeclaration,
} from '../../core/packages/authority';
import {
  getPackageOwnerIdentity,
  type PackageOwnerIdentity,
} from '../../core/workspace/owner-identity';
import type { ValidatedWorkspaceContext } from '../../core/workspace/validated-context';
import type { KnipPlans } from '../../governance/verdict-cache';
import type { SourceFinding } from '../findings';
import type { KnipOwnerProject, KnipSourceAnalysisGroup } from '../knip';
import {
  isKnipPackageCacheEnabled,
  resolveKnipCacheDependencies,
} from './cache-dependencies';
import { createKnipConfigForSourceAnalysis } from './config';
import {
  collectUnusedDependencyIgnore,
  rootDependencyExemptions,
} from './dependency-ignore';
import { prepareKnipProject } from './project-plan';
import {
  createRootKnipIgnoredWorkspaceMatcher,
  hasDefinedProperty,
  type KnipConfiguredFields,
  type LoadedRootKnipConfig,
  resolveRootKnipWorkspaceConfig,
} from './root-config';
import {
  collectKnipConfigClosure,
  createKnipConfigReader,
  type KnipGeneratedGraphSlice,
  type SourceKnipWorkspaceConfigRecord,
} from './routing';
import type { KnipConfig } from './types';
import { createOwnerSourceFileKey, type OwnerSourceModuleSet } from './unused';
import { collectUnusedModuleConfig } from './unused/config';

export interface SelectedKnipTarget {
  readonly target: PackageOwnerIdentity;
  readonly cacheEnabled: boolean;
  readonly cacheDependencies?: readonly string[];
  readonly directory: string;
  readonly workspace: string;
  readonly modules: OwnerSourceModuleSet[];
  readonly declarations: WorkspaceDependencyDeclaration[];
  readonly includeFiles: boolean;
}

export interface KnipPackagePlan extends SelectedKnipTarget {
  group: KnipSourceAnalysisGroup;
  ignoredDependencies: Set<string>;
  ignoredModuleKeys: Set<string>;
  config: KnipConfig;
  workspaceKeys: readonly string[];
}

function configuredFields(
  record: SourceKnipWorkspaceConfigRecord,
): KnipConfiguredFields {
  return {
    hasEntry: hasDefinedProperty(record, 'entry'),
    hasIgnoreDependencies: hasDefinedProperty(record, 'ignoreDependencies'),
    hasIgnoreFiles: hasDefinedProperty(record, 'ignoreFiles'),
  };
}

function collectConfiguredFieldsByOwner(
  knipWorkspaceConfigs: Map<
    PackageOwnerIdentity,
    SourceKnipWorkspaceConfigRecord
  >,
): Map<PackageOwnerIdentity, KnipConfiguredFields> {
  const configured = new Map<PackageOwnerIdentity, KnipConfiguredFields>();
  for (const [ownerIdentity, workspaceConfig] of knipWorkspaceConfigs)
    configured.set(ownerIdentity, configuredFields(workspaceConfig));
  return configured;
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

interface PlanOptions {
  previousPlans?: KnipPlans;
  plans?: KnipPlans;
  selectedPackageDirectories?: ReadonlySet<string>;
  moduleConfigDirectories?: ReadonlySet<string>;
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
}

function packageConfig(config: KnipConfig, workspace: string): KnipConfig {
  const workspaces: NonNullable<KnipConfig['workspaces']> = {};
  const root = config.workspaces?.['.'];
  if (workspace !== '.' && root) {
    // Knip falls back to the root ignore list for a child dependency. Each
    // invocation owns only its selected package's dependency exceptions.
    workspaces['.'] = { ...root, ignoreDependencies: [] };
  }
  workspaces[workspace] = { ...config.workspaces?.[workspace] };
  return {
    ...config,
    ...(workspace !== '.' && { ignoreDependencies: undefined }),
    workspaces,
  };
}

// Sibling exclusions are implicit for every surviving target. Keep user
// patterns and root exclusions, but do not invalidate all other targets when
// the user retires one workspace by its exact path.
function excludeImplicitSiblings(config: KnipConfig, keys: readonly string[]) {
  if (!config.ignoreWorkspaces?.length) return;
  const siblings = new Set(keys.map((key) => escapePath(key)));
  siblings.delete('.');
  const extra = config.ignoreWorkspaces.filter((key) => !siblings.has(key));
  if (extra.length > 0) config.ignoreWorkspaces = extra;
  else delete config.ignoreWorkspaces;
}

function groupIgnores(keys: Set<string>) {
  return Map.groupBy(keys, (key) => key.slice(0, key.indexOf('\0')));
}

// --workspace alone can load a dependent workspace and its scripts. Build
// the sibling exclusions only for a package that actually starts Knip.
export function knipExecutionConfig({
  workspaceKeys,
  workspace,
  config,
}: KnipPackagePlan): KnipConfig {
  const ignoreWorkspaces = uniqueSortedStrings([
    ...(config.ignoreWorkspaces ?? []),
    ...workspaceKeys
      .filter((key) => key !== '.' && key !== workspace)
      .map((key) => escapePath(key)),
  ]);
  return ignoreWorkspaces.length > 0 ? { ...config, ignoreWorkspaces } : config;
}

function prepareConfig(options: PlanOptions) {
  const {
    config,
    workspacePackages,
    workspaceContext,
    rootKnipConfig,
    findings,
    knipWorkspaceConfigs,
    declarations,
    ownerModuleSets,
  } = options;
  const configuredFieldsByOwner =
    collectConfiguredFieldsByOwner(knipWorkspaceConfigs);
  const ignoredKeys = collectUnusedDependencyIgnore({
    declarations,
    findings,
    knipWorkspaceConfigs,
    workspacePackages,
  });
  const directories = options.moduleConfigDirectories;
  const unusedWorkspaceConfigs =
    directories === undefined
      ? knipWorkspaceConfigs
      : new Map(
          [...knipWorkspaceConfigs].filter(([, record]) =>
            directories.has(record.owner.directory),
          ),
        );
  const unused = collectUnusedModuleConfig({
    config,
    findings,
    knipWorkspaceConfigs: unusedWorkspaceConfigs,
    ownerModuleSets,
  });
  const generated = new Map(
    options.generatedGraph.generatedKnipConfigs.map((record) => [
      getPackageOwnerIdentity(workspaceContext, record.packageDirectory),
      record,
    ]),
  );
  const readConfig = createKnipConfigReader(
    options.generatedGraph.generatedFiles,
  );
  const closures = new Map<PackageOwnerIdentity, readonly string[]>();
  const ownerProjects: KnipOwnerProject[] = ownerModuleSets.map((moduleSet) => {
    const entry = unused.entryPatternsByOwnerIdentity.get(
      moduleSet.ownerIdentity,
    );
    const useConfigured = configuredFieldsByOwner.get(
      moduleSet.ownerIdentity,
    )?.hasEntry;
    const target = moduleSet.ownerIdentity;
    const isCacheEnabled = isKnipPackageCacheEnabled(
      knipWorkspaceConfigs.get(target),
    );
    const project = prepareKnipProject(
      {
        target,
        moduleSet,
        generated: generated.get(target),
        generatedFiles: options.generatedGraph.generatedFiles,
        readConfig,
        configured: useConfigured ? (entry ?? []) : undefined,
        previous: isCacheEnabled ? options.previousPlans?.[target] : undefined,
      },
      isCacheEnabled ? options.plans : undefined,
    );
    closures.set(target, project.closure);
    return {
      directory: moduleSet.owner.directory,
      entryFiles: [...project.entryFiles],
      ignoreFiles: getIgnoredProjectFiles({
        moduleSet,
        ignoredModuleKeys: unused.ignoredKeys,
      }),
      projectFiles: [...project.projectFiles],
    };
  });
  const effective = createKnipConfigForSourceAnalysis({
    configuredFieldsByOwner,
    ignoredKeys,
    ownerProjects,
    rootDir: config.governanceRoot.rootDir,
    rootKnipConfig,
    workspaceContext,
    workspacePackages,
  });
  // Compare the final set of exact ignores, independent of which grant or
  // explicit package setting supplied each exemption.
  const ignored = rootDependencyExemptions(
    config,
    workspacePackages,
    declarations,
  );
  for (const key of ignoredKeys) ignored.add(key);
  const ignoredNamesByWorkspace = new Map<string, Set<string>>();
  const dirtyWorkspaces = new Map<
    string,
    NonNullable<typeof effective.workspaces>[string]
  >();
  for (const declaration of declarations) {
    const { importer, importerIdentity, dependencyName } = declaration;
    const workspace = toRelativePath(
      config.governanceRoot.rootDir,
      importer.directory,
    );
    const fields = effective.workspaces?.[workspace];
    if (!fields) continue;
    let nameSet = ignoredNamesByWorkspace.get(workspace);
    if (nameSet === undefined) {
      nameSet = new Set(fields.ignoreDependencies);
      ignoredNamesByWorkspace.set(workspace, nameSet);
    }
    const key = createWorkspaceDependencyKey(importerIdentity, dependencyName);
    if (nameSet.has(dependencyName)) {
      ignored.add(key);
    } else if (ignored.has(key)) {
      nameSet.add(dependencyName);
      dirtyWorkspaces.set(workspace, fields);
    }
  }
  for (const [workspace, fields] of dirtyWorkspaces) {
    fields.ignoreDependencies = uniqueSortedStrings(
      ignoredNamesByWorkspace.get(workspace)!,
    );
  }
  return {
    effective,
    ignored,
    ignoredModuleKeys: unused.ignoredKeys,
    generated,
    closures,
    readConfig,
  };
}

export function selectRequiredKnipTargets(options: {
  readonly selectedPackageDirectories?: ReadonlySet<string>;
  readonly config: ResolvedLiminaConfig;
  readonly declarations: readonly WorkspaceDependencyDeclaration[];
  readonly knipWorkspaceConfigs: ReadonlyMap<
    PackageOwnerIdentity,
    SourceKnipWorkspaceConfigRecord
  >;
  readonly ownerModuleSets: readonly OwnerSourceModuleSet[];
  readonly rootKnipConfig?: LoadedRootKnipConfig | null;
  readonly workspaceContext: ValidatedWorkspaceContext;
  readonly workspacePackages: readonly WorkspacePackage[];
}): SelectedKnipTarget[] {
  const {
    config,
    workspaceContext,
    workspacePackages,
    rootKnipConfig,
    knipWorkspaceConfigs,
  } = options;
  const root = config.governanceRoot.rootDir;
  const isIgnored = createRootKnipIgnoredWorkspaceMatcher(rootKnipConfig);
  const selected = options.selectedPackageDirectories;
  if (selected?.size === 0) return [];
  const modules = new Map(
    options.ownerModuleSets.map((set) => [set.ownerIdentity, set]),
  );
  const byImporter = Map.groupBy(
    options.declarations,
    (row) => row.importerIdentity,
  );
  return workspacePackages.flatMap((package_) => {
    if (selected && !selected.has(package_.directory)) return [];
    const workspace = toRelativePath(root, package_.directory);
    if (isIgnored(workspace)) return [];
    const target = getPackageOwnerIdentity(
      workspaceContext,
      package_.directory,
    );
    const owner = modules.get(target);
    const declarations = byImporter.get(target) ?? [];
    const fields = resolveRootKnipWorkspaceConfig(rootKnipConfig, workspace, {
      isSingleWorkspace: workspacePackages.length === 1,
    });
    const isIncludeFiles =
      Boolean(owner?.files.length) || hasDefinedProperty(fields, 'project');
    const record = knipWorkspaceConfigs.get(target);
    if (!isIncludeFiles && !fields && declarations.length === 0) {
      // Cache settings qualify existing work. They cannot select a package.
      if (
        !record ||
        (record.cache !== undefined &&
          !Object.values(configuredFields(record)).some(Boolean))
      )
        return [];
    }
    const isCacheEnabled = isKnipPackageCacheEnabled(record);
    const cacheDependencies =
      isCacheEnabled && record ? resolveKnipCacheDependencies(record) : [];
    return [
      {
        target,
        cacheEnabled: isCacheEnabled,
        ...(cacheDependencies.length > 0 && { cacheDependencies }),
        directory: package_.directory,
        workspace,
        modules: owner ? [owner] : [],
        declarations,
        includeFiles: isIncludeFiles,
      },
    ];
  });
}

export function createKnipAnalysisPlan(
  options: PlanOptions,
): KnipPackagePlan[] {
  const { config, workspaceContext, generatedGraph } = options;
  const start = options.findings.length;
  const {
    effective,
    ignored,
    ignoredModuleKeys,
    generated,
    closures,
    readConfig,
  } = prepareConfig(options);
  if (options.findings.length > start) return [];
  const targets = selectRequiredKnipTargets(options);
  if (targets.length === 0) return [];
  const root = config.governanceRoot.rootDir;
  const keys = workspaceContext.rawPackages.map((package_) =>
    toRelativePath(root, package_.directory),
  );
  excludeImplicitSiblings(effective, keys);
  const ignoredFiles = groupIgnores(ignoredModuleKeys);
  const ignoredPackages = groupIgnores(ignored);
  return targets.map((target) => {
    const group: KnipSourceAnalysisGroup = {
      workspaceNames: [target.workspace],
    };
    const entry = generated.get(target.target);
    if (entry) {
      group.tsConfigFile = toRelativePath(target.directory, entry.configPath);
      const closure =
        closures.get(target.target) ??
        collectKnipConfigClosure(entry.references, readConfig);
      group.references = closure.filter(
        (file) => !generatedGraph.generatedFiles.has(file),
      );
    }
    const configs = target.modules.flatMap((set) =>
      set.projects.map((p) => p.configPath),
    );
    const referenceSet =
      group.references === undefined ? undefined : new Set(group.references);
    if (
      (group.tsConfigFile && !group.references?.length) ||
      configs.some((file) => !referenceSet?.has(file))
    ) {
      throw new Error(
        `Missing Knip analysis group for ${target.workspace} (${configs.join(', ')}). Regenerate the graph and check the package Source Config references.`,
      );
    }
    return {
      ...target,
      group,
      ignoredModuleKeys: new Set(ignoredFiles.get(target.target)),
      ignoredDependencies: new Set(ignoredPackages.get(target.target)),
      config: packageConfig(effective, target.workspace),
      workspaceKeys: keys,
    };
  });
}
