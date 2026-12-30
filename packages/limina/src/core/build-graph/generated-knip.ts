import type { ResolvedLiminaInputs } from '#config/runner';
import { isLiminaArtifactPath } from '#core/tsconfig/actions';
import type { WorkspacePackage } from '#core/workspace/actions';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath, toRelativePath } from '#utils/path';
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
import { createOutputTargetSelector } from './output-target';
import type { GeneratedGraphPreparationState } from './prepare-state';

export interface GeneratedKnipPackageBuildScript {
  command: string;
  configPath: string;
  mode: 'managed';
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
  config: ResolvedLiminaInputs;
  state: GeneratedGraphPreparationState;
  workspaceContext: ValidatedWorkspaceContext;
}

interface KnipScriptContext extends KnipPreparationInput {
  selectOutputTarget: ReturnType<typeof createOutputTargetSelector>;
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

function resolveScriptOutput(
  { configPath }: PackageBuildScript,
  { config, state, selectOutputTarget }: KnipScriptContext,
): { path: string } | { problem: string } {
  const relative = toRelativePath(config.rootDir, configPath);
  if (!existsSync(configPath))
    return { problem: `build config does not exist: ${relative}` };
  if (!configPath.endsWith('.json') || !statSync(configPath).isFile())
    return { problem: `build config must be a JSON file: ${relative}` };
  if (isLiminaArtifactPath(configPath, config.rootDir))
    return {
      problem:
        'Use the source config in package scripts instead of a .limina generated config.',
    };
  const target = selectOutputTarget(configPath);
  if (target.kind === 'problem') return target;
  return (
    state.configToOutputBuildByChecker
      .get(target.checkerName)
      ?.get(configPath) ?? {
      problem: `No managed output entry for ${relative}. Declare liminaOptions.outputs on a reachable source config.`,
    }
  );
}

function preparePackageConfig(
  input: KnipScriptContext,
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
    const output = resolveScriptOutput(script, input);
    if ('problem' in output) {
      diagnostics.push({
        command: script.command,
        packageJsonPath: script.packageJsonPath,
        packageName: script.packageName ?? null,
        reason: output.problem,
        scriptName: script.name,
      });
      continue;
    }
    references.add(output.path);
    scripts.push({
      command: script.command,
      configPath: script.configPath,
      mode: 'managed',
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
  const { workspaceContext, state, config } = input;
  const workspacePackages = workspaceContext.packages;
  const collected = collectPackageBuildScripts({ config, workspacePackages });
  const diagnostics = collected.diagnostics.map(toPackageScriptDiagnostic);
  const context = {
    ...input,
    selectOutputTarget: createOutputTargetSelector({ config, state }),
  };
  const scriptsByOwner = Map.groupBy(collected.scripts, (script) =>
    getPackageOwnerIdentity(
      workspaceContext,
      path.dirname(script.packageJsonPath),
    ),
  );
  const configs: PreparedGeneratedKnipPackageConfig[] = [];
  const sources = new Map<string, Set<string>>();
  const index = new WorkspaceRegionPathIndex(workspaceContext);
  for (const units of state.governedSourcesByChecker.values()) {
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
      context,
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
