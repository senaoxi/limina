import type { ResolvedLiminaInputs } from '#config/runner';
import { resolveProjectConfigPath } from '#core/tsconfig/actions';
import type { WorkspacePackage } from '#core/workspace/actions';
import { normalizeAbsolutePath, toRelativePath } from '#utils/path';
import path from 'pathe';

export interface PackageBuildScript {
  command: string;
  configPath: string;
  name: string;
  packageJsonPath: string;
  packageName?: string;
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
  let current: string | undefined;
  let quote: '"' | "'" | undefined;
  for (const character of command) {
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      else current += character;
    } else if (character === '"' || character === "'") {
      current ??= '';
      quote = character;
    } else if (/\s/u.test(character)) {
      if (current !== undefined) tokens.push(current);
      current = undefined;
    } else {
      current = (current ?? '') + character;
    }
  }
  if (quote !== undefined) return null;
  if (current !== undefined) tokens.push(current);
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

function unsupportedBuildFlag(flag: string): string {
  switch (flag.split('=', 1)[0].replace(/^--no-/u, '--')) {
    case '--raw': {
      return 'limina build no longer accepts --raw. Run the compiler directly for unmanaged configs, for example tsc -b <config>.';
    }
    case '--preset': {
      return 'limina build no longer accepts --preset. Omit it or select a managed target with a single checker in regions.checkers.';
    }
    case '-w':
    case '--watch': {
      return 'limina build no longer accepts -w or --watch. Use an external watcher to rerun limina build [target].';
    }
    default: {
      return `Unsupported build script flag ${flag}. Use limina build with at most one literal target.`;
    }
  }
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

  const arguments_ = tokens
    .slice(prefix.length)
    .filter((token) => token !== '--verbose');
  const flag = arguments_.find((token) => token.startsWith('-'));
  if (flag !== undefined) {
    return createBuildScriptDiagnostic(source, unsupportedBuildFlag(flag));
  }
  if (arguments_.length > 1 || arguments_[0] === '') {
    return createBuildScriptDiagnostic(
      source,
      'Use limina build with at most one non-empty literal target.',
    );
  }
  return {
    command,
    configPath:
      arguments_.length === 0
        ? normalizeAbsolutePath(
            path.join(source.packageDirectory, 'tsconfig.json'),
          )
        : resolveProjectConfigPath(source.packageDirectory, arguments_[0]),
    name: source.scriptName,
    packageJsonPath: source.packageJsonPath,
    packageName: source.packageName,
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
