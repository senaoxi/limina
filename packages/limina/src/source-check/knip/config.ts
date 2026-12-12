import type { WorkspacePackage } from '#core/workspace/actions';
import { toRelativePath } from '#utils/path';
import {
  getPackageOwnerIdentity,
  type PackageOwnerIdentity,
} from '../../core/workspace/owner-identity';
import type { ValidatedWorkspaceContext } from '../../core/workspace/validated-context';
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

function addIgnoredWorkspaceConfig(options: {
  ignoredKeys: ReadonlySet<string>;
  rootDir: string;
  workspaceContext: ValidatedWorkspaceContext;
  workspacePackage: WorkspacePackage;
  workspaces: Record<string, KnipWorkspaceConfig>;
}): void {
  const dependencies = getIgnoredDependenciesForPackage({
    ignoredKeys: options.ignoredKeys,
    ownerIdentity: getPackageOwnerIdentity(
      options.workspaceContext,
      options.workspacePackage.directory,
    ),
  });
  options.workspaces[
    toRelativePath(options.rootDir, options.workspacePackage.directory)
  ] = {
    ignoreDependencies: dependencies,
  };
}

function createIgnoredDependenciesByWorkspace(options: {
  ignoredKeys: ReadonlySet<string>;
  rootDir: string;
  workspaceContext: ValidatedWorkspaceContext;
  workspacePackages: readonly WorkspacePackage[];
}): Record<string, KnipWorkspaceConfig> {
  const workspaces: Record<string, KnipWorkspaceConfig> = {};

  for (const workspacePackage of options.workspacePackages) {
    addIgnoredWorkspaceConfig({ ...options, workspacePackage, workspaces });
  }

  return workspaces;
}

function ensureWorkspaceMap(
  config: KnipConfig,
): Record<string, KnipWorkspaceConfig> {
  if (config.workspaces === undefined) {
    config.workspaces = {};
  }

  return config.workspaces;
}

function ensureWorkspaceConfig(
  workspaces: Record<string, KnipWorkspaceConfig>,
  workspaceKey: string,
): KnipWorkspaceConfig {
  const existing = workspaces[workspaceKey];
  if (existing !== undefined) {
    return existing;
  }

  const created: KnipWorkspaceConfig = {};
  workspaces[workspaceKey] = created;
  return created;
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

function addOwnerProjectsToKnipConfig(options: {
  knipConfig: KnipConfig;
  ownerProjects: readonly KnipOwnerProject[];
  rootDir: string;
}): void {
  for (const ownerProject of options.ownerProjects) {
    const key = toRelativePath(options.rootDir, ownerProject.directory);
    const workspace = ensureWorkspaceConfig(
      ensureWorkspaceMap(options.knipConfig),
      key,
    );
    workspace.entry = ownerProject.entryFiles;
    if (ownerProject.projectFiles.length > 0) {
      workspace.project = createProjectPatterns(key, ownerProject.projectFiles);
    }
    if (ownerProject.ignoreFiles.length > 0) {
      workspace.ignoreFiles = ownerProject.ignoreFiles;
    }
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
  ignoredKeys: ReadonlySet<string>;
  ownerProjects: readonly KnipOwnerProject[];
  rootDir: string;
  workspaceContext: ValidatedWorkspaceContext;
  workspacePackages: readonly WorkspacePackage[];
}): KnipConfig {
  const knipConfig: KnipConfig = {
    $schema: 'https://unpkg.com/knip@6/schema.json',
  };
  const workspaces = createIgnoredDependenciesByWorkspace({
    ignoredKeys: options.ignoredKeys,
    rootDir: options.rootDir,
    workspacePackages: options.workspacePackages,
    workspaceContext: options.workspaceContext,
  });
  if (Object.keys(workspaces).length > 0) {
    knipConfig.workspaces = workspaces;
  }

  addOwnerProjectsToKnipConfig({
    knipConfig,
    ownerProjects: options.ownerProjects,
    rootDir: options.rootDir,
  });
  return knipConfig;
}
