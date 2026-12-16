import type { WorkspacePackage } from '#core/workspace/actions';
import { toRelativePath } from '#utils/path';
import {
  getPackageOwnerIdentity,
  type PackageOwnerIdentity,
} from '../../core/workspace/owner-identity';
import type { ValidatedWorkspaceContext } from '../../core/workspace/validated-context';
import {
  collectDefaultIgnoreWorkspaces,
  createBaseKnipConfigFromRoot,
  hasDefinedProperty,
  type KnipConfiguredFields,
  type LoadedRootKnipConfig,
  resolveRootKnipWorkspaceConfig,
} from './root-config';
import type {
  KnipConfig,
  KnipOwnerProject,
  KnipWorkspaceConfig,
} from './types';

function getIgnoredDependencyName(options: {
  dependencyKey: string;
  ownerIdentity: PackageOwnerIdentity;
}): string | null {
  const [importerName, dependencyName] = options.dependencyKey.split('\0', 2);
  if (importerName !== options.ownerIdentity) {
    return null;
  }

  return dependencyName === undefined ? null : dependencyName;
}

function getIgnoredDependenciesForPackage(options: {
  ignoredKeys: ReadonlySet<string>;
  ownerIdentity: PackageOwnerIdentity;
}): string[] {
  const dependencies: string[] = [];

  for (const dependencyKey of options.ignoredKeys) {
    const dependencyName = getIgnoredDependencyName({
      dependencyKey,
      ownerIdentity: options.ownerIdentity,
    });
    if (dependencyName !== null) {
      dependencies.push(dependencyName);
    }
  }

  return dependencies.sort(
    (left, right) => Number(left > right) - Number(left < right),
  );
}

const literalProjectFile = /^((?:[\w-]+\/)*)([\w-]+(?:\.[\w-]+)+)$/u;
const maxProjectPatternLength = 1024;

// Knip matches each project pattern against the file list even with hints
// disabled. Only plain ASCII siblings can share a bounded brace alternative.
function createProjectPatterns(workspace: string, files: string[]): string[] {
  if (workspace !== '.' && !/^[\w-]+(?:\/[\w-]+)*$/u.test(workspace)) {
    return files;
  }
  const patterns: string[] = [];
  let directory = '';
  let names: string[] = [];
  let length = 0;
  function flush() {
    if (names.length === 0) return;
    const pattern = names.length === 1 ? names[0] : `{${names.join(',')}}`;
    patterns.push(`${directory}${pattern}`);
    names = [];
  }
  for (const file of files) {
    const match = literalProjectFile.exec(file);
    if (match === null) {
      flush();
      patterns.push(file);
      continue;
    }
    const name = match[2]!;
    if (
      directory !== match[1] ||
      length + name.length + 1 > maxProjectPatternLength
    ) {
      flush();
    }
    if (names.length === 0) {
      directory = match[1]!;
      length = directory.length + 1;
    }
    names.push(name);
    length += name.length + 1;
  }
  flush();
  return patterns;
}

function applyIgnoreDependencies(options: {
  configured: KnipConfiguredFields | undefined;
  hasConfiguredMap: boolean;
  isWorkspacePackage: boolean;
  liminaIgnoredDependencies: string[];
  userWorkspace: KnipWorkspaceConfig | undefined;
  workspace: KnipWorkspaceConfig;
}): void {
  const isTier1IgnoreDependencies =
    options.configured?.hasIgnoreDependencies ??
    (!options.hasConfiguredMap && options.liminaIgnoredDependencies.length > 0);
  if (isTier1IgnoreDependencies) {
    options.workspace.ignoreDependencies = options.liminaIgnoredDependencies;
    return;
  }
  if (hasDefinedProperty(options.userWorkspace, 'ignoreDependencies')) {
    return;
  }
  if (options.isWorkspacePackage) {
    options.workspace.ignoreDependencies = options.liminaIgnoredDependencies;
  }
}

function applyOwnerProjectFields(options: {
  configured: KnipConfiguredFields | undefined;
  hasConfiguredMap: boolean;
  ownerProject: KnipOwnerProject;
  userWorkspace: KnipWorkspaceConfig | undefined;
  workspace: KnipWorkspaceConfig;
  workspaceKey: string;
}): void {
  const { configured, ownerProject, userWorkspace, workspace, workspaceKey } =
    options;

  if (
    (configured?.hasEntry ?? false) ||
    !hasDefinedProperty(userWorkspace, 'entry')
  ) {
    workspace.entry = ownerProject.entryFiles;
  }

  if (
    !hasDefinedProperty(userWorkspace, 'project') &&
    ownerProject.projectFiles.length > 0
  ) {
    workspace.project = createProjectPatterns(
      workspaceKey,
      ownerProject.projectFiles,
    );
  }

  const isTier1IgnoreFiles =
    configured?.hasIgnoreFiles ??
    (!options.hasConfiguredMap && ownerProject.ignoreFiles.length > 0);
  if (isTier1IgnoreFiles) {
    if (ownerProject.ignoreFiles.length > 0) {
      workspace.ignoreFiles = ownerProject.ignoreFiles;
    } else {
      delete workspace.ignoreFiles;
    }
  } else if (!hasDefinedProperty(userWorkspace, 'ignoreFiles')) {
    delete workspace.ignoreFiles;
  }
}

export function createVirtualEntryContent(
  sourceFiles: readonly string[],
  entryDirectory: string,
): string {
  const imports = sourceFiles
    .map((sourceFile) => {
      const relativePath = toRelativePath(entryDirectory, sourceFile);
      const specifier = relativePath.startsWith('.')
        ? relativePath
        : `./${relativePath}`;
      return `import ${JSON.stringify(specifier)};`;
    })
    .sort((left, right) => Number(left > right) - Number(left < right));

  return [
    '// Generated temporarily by Limina for Knip source analysis.',
    ...imports,
    '',
  ].join('\n');
}

export function createKnipConfigForSourceAnalysis(options: {
  configuredFieldsByOwner?: ReadonlyMap<
    PackageOwnerIdentity,
    KnipConfiguredFields
  >;
  ignoredKeys: ReadonlySet<string>;
  ownerProjects: readonly KnipOwnerProject[];
  rootDir: string;
  rootKnipConfig?: LoadedRootKnipConfig | null;
  workspaceContext: ValidatedWorkspaceContext;
  workspacePackages: readonly WorkspacePackage[];
}): KnipConfig {
  const workspacePackageKeys = new Set<string>();
  const ownerIdentityByKey = new Map<string, PackageOwnerIdentity>();
  const ownerProjectByKey = new Map<string, KnipOwnerProject>();
  const orderedKeys: string[] = [];
  const seenKeys = new Set<string>();

  for (const workspacePackage of options.workspacePackages) {
    const key = toRelativePath(options.rootDir, workspacePackage.directory);
    workspacePackageKeys.add(key);
    ownerIdentityByKey.set(
      key,
      getPackageOwnerIdentity(
        options.workspaceContext,
        workspacePackage.directory,
      ),
    );
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    orderedKeys.push(key);
  }

  for (const ownerProject of options.ownerProjects) {
    const key = toRelativePath(options.rootDir, ownerProject.directory);
    ownerProjectByKey.set(key, ownerProject);
    if (!ownerIdentityByKey.has(key)) {
      ownerIdentityByKey.set(
        key,
        getPackageOwnerIdentity(
          options.workspaceContext,
          ownerProject.directory,
        ),
      );
    }
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    orderedKeys.push(key);
  }

  const knipConfig = createBaseKnipConfigFromRoot({
    activeWorkspaceKeys: seenKeys,
    defaultIgnoreWorkspaces: collectDefaultIgnoreWorkspaces({
      rootDir: options.rootDir,
      workspaceContext: options.workspaceContext,
    }),
    hasRootWorkspace: seenKeys.has('.'),
    rootConfig: options.rootKnipConfig,
  });

  const isSingleWorkspace = seenKeys.size <= 1;
  const hasConfiguredMap = options.configuredFieldsByOwner !== undefined;
  const workspaces: Record<string, KnipWorkspaceConfig> = {};

  for (const key of orderedKeys) {
    const ownerIdentity = ownerIdentityByKey.get(key);
    const configured =
      ownerIdentity === undefined
        ? undefined
        : options.configuredFieldsByOwner?.get(ownerIdentity);
    const userWorkspace = resolveRootKnipWorkspaceConfig(
      options.rootKnipConfig,
      key,
      { isSingleWorkspace },
    );
    const workspace: KnipWorkspaceConfig =
      userWorkspace === undefined ? {} : { ...userWorkspace };
    const liminaIgnoredDependencies =
      ownerIdentity === undefined
        ? []
        : getIgnoredDependenciesForPackage({
            ignoredKeys: options.ignoredKeys,
            ownerIdentity,
          });

    applyIgnoreDependencies({
      configured,
      hasConfiguredMap,
      isWorkspacePackage: workspacePackageKeys.has(key),
      liminaIgnoredDependencies,
      userWorkspace,
      workspace,
    });

    const ownerProject = ownerProjectByKey.get(key);
    if (ownerProject !== undefined) {
      applyOwnerProjectFields({
        configured,
        hasConfiguredMap,
        ownerProject,
        userWorkspace,
        workspace,
        workspaceKey: key,
      });
    }

    workspaces[key] = workspace;
  }

  if (Object.keys(workspaces).length > 0) {
    knipConfig.workspaces = workspaces;
  }

  return knipConfig;
}
