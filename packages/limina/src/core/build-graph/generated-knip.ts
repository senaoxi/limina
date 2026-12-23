import type {
  ResolvedCheckerConfig,
  ResolvedLiminaInputs,
} from '#config/runner';
import type { GeneratedBuildModule } from '#core/build-graph/runner';
import { isLiminaArtifactPath } from '#core/tsconfig/actions';
import type { WorkspacePackage } from '#core/workspace/actions';
import { compareCodeUnits } from '#utils/collections';
import {
  isPathInsideDirectory,
  normalizeAbsolutePath,
  toRelativePath,
} from '#utils/path';
import { existsSync, statSync } from 'node:fs';
import path from 'pathe';
import {
  collectPackageBuildScripts,
  type PackageBuildScript,
  type PackageBuildScriptDiagnostic,
} from '../packages/build-scripts';
import { getPackageOwnerIdentity } from '../workspace/owner-identity';
import {
  type ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../workspace/validated-context';
import {
  createGeneratedKnipContent,
  getGeneratedKnipConfigPath,
  toManifestRelativeDiagnostic,
  toManifestRelativePackageConfig,
} from './generated-knip-paths';
import type { GovernedSourceUnit } from './types';

export type GeneratedKnipPackageBuildMode = 'managed' | 'raw';

export interface GeneratedKnipPackageBuildScript {
  checker?: 'tsc' | 'vue-tsc' | 'tsgo';
  command: string;
  configPath: string;
  mode: GeneratedKnipPackageBuildMode;
  name: string;
}

export interface GeneratedKnipPackageConfig {
  configPath: string;
  packageDirectory: string;
  packageJsonPath: string;
  packageName: string | null;
  references: string[];
  scripts: GeneratedKnipPackageBuildScript[];
}

export interface GeneratedKnipPackageDiagnostic {
  command?: string;
  packageJsonPath: string;
  packageName: string | null;
  reason: string;
  scriptName?: string;
}

export interface PreparedGeneratedKnipPackageConfig {
  config: GeneratedKnipPackageConfig;
  configPath: string;
  content: {
    files: [];
    references: { path: string }[];
  };
}

export interface PreparedGeneratedKnipPackageConfigs {
  configs: PreparedGeneratedKnipPackageConfig[];
  diagnostics: GeneratedKnipPackageDiagnostic[];
}

interface KnipPreparationInput {
  governedSources: Iterable<readonly GovernedSourceUnit[]>;
  checkers: ResolvedCheckerConfig[];
  configToOutputBuildByChecker: Map<string, Map<string, GeneratedBuildModule>>;
  config: ResolvedLiminaInputs;
  workspacePackages: WorkspacePackage[];
  workspaceContext: ValidatedWorkspaceContext;
}

function toPackageScriptDiagnostic(
  diagnostic: PackageBuildScriptDiagnostic,
): GeneratedKnipPackageDiagnostic {
  return {
    command: diagnostic.command,
    packageJsonPath: diagnostic.packageJsonPath,
    packageName: diagnostic.packageName ?? null,
    reason: diagnostic.reason,
    scriptName: diagnostic.scriptName,
  };
}

function scriptReferences(
  script: PackageBuildScript,
  input: KnipPreparationInput,
): string[] {
  if (script.raw) return [script.configPath];
  const references: string[] = [];
  for (const { name } of input.checkers) {
    if (script.checker !== undefined && name !== script.checker) continue;
    const output = input.configToOutputBuildByChecker
      .get(name)
      ?.get(script.configPath)?.path;
    if (output !== undefined) references.push(output);
  }
  return references;
}

function validateScript(
  script: PackageBuildScript,
  rootDirectory: string,
  packageDirectory: string,
  references: readonly string[],
): string | undefined {
  const { configPath } = script;
  if (!existsSync(configPath))
    return `build config does not exist: ${toRelativePath(rootDirectory, configPath)}`;
  if (statSync(configPath).isDirectory())
    return `build config must be a JSON file, not a directory: ${toRelativePath(rootDirectory, configPath)}`;
  if (!configPath.endsWith('.json'))
    return `build config must be a JSON file: ${toRelativePath(rootDirectory, configPath)}`;
  if (isLiminaArtifactPath(configPath, rootDirectory))
    return 'build config must not point at .limina generated configs; use the source config in package scripts.';
  if (script.raw && !isPathInsideDirectory(configPath, packageDirectory))
    return 'raw build configs from package scripts must resolve inside the owning package directory.';
  return references.length === 0
    ? 'managed limina build package scripts must point to a Limina-managed config with liminaOptions.outputs.'
    : undefined;
}

function preparePackageConfig(
  input: KnipPreparationInput,
  workspacePackage: WorkspacePackage,
  buildScripts: readonly PackageBuildScript[],
  sourceConfigs: ReadonlySet<string> | undefined,
  diagnostics: GeneratedKnipPackageDiagnostic[],
): PreparedGeneratedKnipPackageConfig | undefined {
  const { rootDir } = input.config;
  const { directory: packageDirectory } = workspacePackage;
  const references = new Set(sourceConfigs);
  const scripts: GeneratedKnipPackageBuildScript[] = [];
  for (const script of buildScripts) {
    const paths = scriptReferences(script, input);
    const reason = validateScript(script, rootDir, packageDirectory, paths);
    if (reason !== undefined) {
      diagnostics.push({
        command: script.command,
        packageJsonPath: script.packageJsonPath,
        packageName: script.packageName ?? null,
        reason,
        scriptName: script.name,
      });
      continue;
    }
    for (const reference of paths) references.add(reference);
    scripts.push({
      ...(script.checker !== undefined && { checker: script.checker }),
      command: script.command,
      configPath: script.configPath,
      mode: script.raw ? 'raw' : 'managed',
      name: script.name,
    });
  }
  if (references.size === 0) return undefined;
  const configPath = getGeneratedKnipConfigPath({ packageDirectory, rootDir });
  const config: GeneratedKnipPackageConfig = {
    configPath,
    packageDirectory,
    packageJsonPath: normalizeAbsolutePath(
      path.join(packageDirectory, 'package.json'),
    ),
    packageName: workspacePackage.name ?? null,
    references: [...references].sort(compareCodeUnits),
    scripts: scripts.sort((left, right) =>
      compareCodeUnits(left.name, right.name),
    ),
  };
  return {
    config: toManifestRelativePackageConfig({ config, rootDir }),
    configPath,
    content: createGeneratedKnipContent({
      configPath,
      references: config.references,
    }),
  };
}

export function prepareGeneratedKnipPackageConfigs(
  input: KnipPreparationInput,
): PreparedGeneratedKnipPackageConfigs {
  const { workspaceContext, workspacePackages, config } = input;
  const collected = collectPackageBuildScripts({ config, workspacePackages });
  const diagnostics = collected.diagnostics.map(toPackageScriptDiagnostic);
  const scriptsByOwner = Map.groupBy(collected.scripts, (script) =>
    getPackageOwnerIdentity(
      workspaceContext,
      path.dirname(script.packageJsonPath),
    ),
  );
  const configs: PreparedGeneratedKnipPackageConfig[] = [];
  const sources = new Map<string, Set<string>>();
  const index = new WorkspaceRegionPathIndex(workspaceContext);
  for (const units of input.governedSources) {
    for (const unit of units) {
      const target = index.classifyPath(unit.configPath).package;
      if (!target) continue;
      const owner = getPackageOwnerIdentity(workspaceContext, target.directory);
      const files = sources.get(owner) ?? new Set<string>();
      files.add(unit.configPath);
      sources.set(owner, files);
    }
  }
  for (const workspacePackage of workspacePackages) {
    const owner = getPackageOwnerIdentity(
      workspaceContext,
      workspacePackage.directory,
    );
    const scripts = scriptsByOwner.get(owner);
    const prepared = preparePackageConfig(
      input,
      workspacePackage,
      scripts ?? [],
      sources.get(owner),
      diagnostics,
    );
    if (prepared !== undefined) configs.push(prepared);
  }
  diagnostics.sort(
    (left, right) =>
      compareCodeUnits(left.packageJsonPath, right.packageJsonPath) ||
      compareCodeUnits(left.scriptName ?? '', right.scriptName ?? ''),
  );
  return {
    configs,
    diagnostics: diagnostics.map((diagnostic) =>
      toManifestRelativeDiagnostic(diagnostic, config.rootDir),
    ),
  };
}
