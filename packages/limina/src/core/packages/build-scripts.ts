import type { BuildCheckerPreset, ResolvedLiminaInputs } from '#config/runner';
import type { WorkspacePackage } from '#core/workspace/actions';
import { normalizeAbsolutePath, toRelativePath } from '#utils/path';
import path from 'pathe';

export interface PackageBuildScript {
  checker?: BuildCheckerPreset;
  command: string;
  configPath: string;
  name: string;
  packageJsonPath: string;
  packageName?: string;
  raw: boolean;
}

export interface PackageBuildScriptDiagnostic {
  command: string;
  packageJsonPath: string;
  packageName?: string;
  reason: string;
  scriptName: string;
}

export interface PackageBuildScriptCollection {
  diagnostics: PackageBuildScriptDiagnostic[];
  scripts: PackageBuildScript[];
}

interface PackageBuildScriptSource {
  command: string;
  packageDirectory: string;
  packageJsonPath: string;
  packageName?: string;
  scriptName: string;
}

function tokenizeStaticCommand(command: string): string[] | null {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  for (const character of command) {
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      else current += character;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (/\s/u.test(character)) {
      if (current) tokens.push(current);
      current = '';
    } else {
      current += character;
    }
  }
  if (quote !== undefined) return null;
  if (current) tokens.push(current);
  return tokens;
}

const commandPrefixes = [
  ['limina', 'build'],
  ['pnpm', 'limina', 'build'],
  ['pnpm', 'exec', 'limina', 'build'],
] as const;

function createBuildScriptDiagnostic(
  source: PackageBuildScriptSource,
  reason: string,
): PackageBuildScriptDiagnostic {
  return {
    command: source.command,
    packageJsonPath: source.packageJsonPath,
    packageName: source.packageName,
    reason,
    scriptName: source.scriptName,
  };
}

function hasDynamicShellSyntax(command: string): boolean {
  return (
    /(?:^|\s)(?:&&|\|\||[;|<>])(?:\s|$)/u.test(command) || /[$`]/u.test(command)
  );
}

function parsePackageBuildScript(
  source: PackageBuildScriptSource,
): PackageBuildScript | PackageBuildScriptDiagnostic | null {
  const { command } = source;
  if (!/\blimina\s+build\b/u.test(command)) return null;
  if (hasDynamicShellSyntax(command)) {
    return createBuildScriptDiagnostic(
      source,
      'Limina only derives Knip source configs from static limina build scripts without shell control operators or dynamic expansion.',
    );
  }
  const tokens = tokenizeStaticCommand(command);
  if (!tokens) {
    return createBuildScriptDiagnostic(
      source,
      'Limina could not statically tokenize this package script.',
    );
  }
  const prefix = commandPrefixes.find((candidate) =>
    candidate.every((token, index) => token === tokens[index]),
  );
  if (!prefix) {
    return createBuildScriptDiagnostic(
      source,
      'Limina only recognizes direct limina build, pnpm limina build, and pnpm exec limina build package scripts.',
    );
  }

  let isRaw = false;
  let checker: BuildCheckerPreset | undefined;
  let configPath: string | undefined;
  for (let index: number = prefix.length; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === '-w' || token === '--watch') continue;
    if (token === '--raw') {
      isRaw = true;
    } else if (token === '--preset' || token.startsWith('--preset=')) {
      if (token === '--preset') index += 1;
      const value =
        token === '--preset' ? tokens[index] : token.slice('--preset='.length);
      if (value !== 'tsc' && value !== 'vue-tsc' && value !== 'tsgo') {
        return createBuildScriptDiagnostic(
          source,
          '--preset must be one of: tsc, vue-tsc, tsgo.',
        );
      }
      checker = value;
    } else if (token.startsWith('-')) {
      return createBuildScriptDiagnostic(
        source,
        'Limina build script analysis only supports --raw, --preset, -w/--watch, plus one literal config argument.',
      );
    } else if (configPath === undefined) {
      configPath = token;
    } else {
      return createBuildScriptDiagnostic(
        source,
        'Limina build script analysis found multiple config arguments.',
      );
    }
  }
  if (configPath === undefined) {
    return createBuildScriptDiagnostic(
      source,
      'Limina build script analysis requires a config argument.',
    );
  }
  if (isRaw && checker === undefined) {
    return createBuildScriptDiagnostic(
      source,
      'limina build --raw package scripts require --preset.',
    );
  }
  return {
    ...(checker !== undefined && { checker }),
    command,
    configPath: normalizeAbsolutePath(
      path.resolve(source.packageDirectory, configPath),
    ),
    name: source.scriptName,
    packageJsonPath: source.packageJsonPath,
    packageName: source.packageName,
    raw: isRaw,
  };
}

function collectScriptEntries(
  workspacePackage: WorkspacePackage,
): [string, string][] {
  return Object.entries(workspacePackage.manifest.scripts ?? {})
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .sort(([left], [right]) => left.localeCompare(right));
}

function compareDiagnostics(
  left: PackageBuildScriptDiagnostic,
  right: PackageBuildScriptDiagnostic,
): number {
  return (
    left.packageJsonPath.localeCompare(right.packageJsonPath) ||
    left.scriptName.localeCompare(right.scriptName)
  );
}

function compareScripts(
  rootDirectory: string,
  left: PackageBuildScript,
  right: PackageBuildScript,
): number {
  const packageComparison = toRelativePath(
    rootDirectory,
    left.packageJsonPath,
  ).localeCompare(toRelativePath(rootDirectory, right.packageJsonPath));

  return packageComparison || left.name.localeCompare(right.name);
}

export function collectPackageBuildScripts(options: {
  config: ResolvedLiminaInputs;
  workspacePackages: WorkspacePackage[];
}): PackageBuildScriptCollection {
  const scripts: PackageBuildScript[] = [];
  const diagnostics: PackageBuildScriptDiagnostic[] = [];
  for (const workspacePackage of options.workspacePackages) {
    const packageJsonPath = normalizeAbsolutePath(
      path.join(workspacePackage.directory, 'package.json'),
    );
    for (const [scriptName, command] of collectScriptEntries(
      workspacePackage,
    )) {
      const parsed = parsePackageBuildScript({
        command,
        packageDirectory: workspacePackage.directory,
        packageJsonPath,
        packageName: workspacePackage.name,
        scriptName,
      });
      if (!parsed) continue;
      if ('reason' in parsed) diagnostics.push(parsed);
      else scripts.push(parsed);
    }
  }
  diagnostics.sort(compareDiagnostics);
  scripts.sort((left, right) =>
    compareScripts(options.config.rootDir, left, right),
  );
  return { diagnostics, scripts };
}
