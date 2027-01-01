import type {
  BuildCheckerPreset,
  LiminaConfigLoader,
  PackageAttwProfile,
  PackageCheckToolSelection,
} from '#config/runner';
import type { DependencyGraphView } from '../dependency-graph/runner';
import type { SourceIssueReportOptions } from '../source-check/report';
import type { GovernanceCommand } from './invocation';
import type {
  BuildFlags,
  CheckerFlags,
  SourceIssueSelectionFlags,
} from './types';

const BUILD_OPTIONS = new Set([
  '--',
  'config',
  'configLoader',
  'mode',
  'verbose',
]);
const CHECKER_OPTIONS = new Set([...BUILD_OPTIONS, 'preset', 'w', 'watch']);

function rejectUnknownOptions(flags: object, known: ReadonlySet<string>): void {
  const unknown = Object.keys(flags).find((option) => !known.has(option));
  if (unknown === undefined) return;
  throw new Error(`Unknown option: --${unknown}.`);
}

export function rejectUnknownCheckerOptions(flags: CheckerFlags): void {
  rejectUnknownOptions(flags, CHECKER_OPTIONS);
}

export function rejectUnknownBuildOptions(flags: BuildFlags): void {
  if (Object.hasOwn(flags, 'raw')) {
    throw new Error(
      'limina build no longer accepts --raw. Run the compiler directly for unmanaged configs, for example tsc -b <config>.',
    );
  }
  if (Object.hasOwn(flags, 'preset')) {
    throw new Error(
      'limina build no longer accepts --preset. Omit it or select a managed target with a single checker in regions.checkers.',
    );
  }
  if (Object.hasOwn(flags, 'watch') || Object.hasOwn(flags, 'w')) {
    throw new Error(
      'limina build no longer accepts -w or --watch. Use an external watcher to rerun limina build [target].',
    );
  }
  if (flags['--']?.length) {
    throw new Error(
      'limina build does not forward arguments. Use limina build [target].',
    );
  }
  rejectUnknownOptions(flags, BUILD_OPTIONS);
}

export function getCheckerWatchFlag(flags: CheckerFlags): boolean | undefined {
  return flags.watch === undefined ? flags.w : flags.watch;
}

type CheckerAction = 'build' | 'check' | 'typecheck';

export function validateCheckerFlags(
  action: CheckerAction,
  configPath: string | undefined,
  flags: CheckerFlags,
): void {
  if (action === 'build') {
    if (configPath !== undefined) return;
    if (flags.preset !== undefined)
      throw new Error('checker build --preset requires a config argument.');
    if (getCheckerWatchFlag(flags))
      throw new Error('checker build --watch requires a config argument.');
    return;
  }
  if (action === 'check') {
    if (configPath !== undefined)
      throw new Error('checker check does not accept a config argument.');
    if (flags.preset !== undefined)
      throw new Error('checker check does not accept --preset.');
    if (getCheckerWatchFlag(flags)) {
      throw new Error(
        'checker check does not accept --watch; use `limina checker build <config> --watch` to watch a single config.',
      );
    }
    return;
  }
  if (configPath !== undefined)
    throw new Error('checker typecheck does not accept a config argument.');
  if (flags.preset !== undefined)
    throw new Error('checker typecheck does not accept --preset.');
  if (getCheckerWatchFlag(flags)) {
    throw new Error(
      'checker typecheck does not accept --watch; rerun it after source config, parser package, generated type, or framework source changes.',
    );
  }
}

const CONFIG_LOADERS = new Set<string>(['native', 'tsx']);
const PACKAGE_TOOLS = new Set<string>(['all', 'publint', 'attw', 'boundary']);
const BUILD_PRESETS = new Set<string>(['tsc', 'vue-tsc', 'tsgo']);
const ATTW_PROFILES = new Set<string>(['strict', 'node16', 'esm-only']);
const GRAPH_VIEWS = new Set<string>(['all', 'artifact', 'source']);

function hasOptionalValue(value: string | undefined): value is string {
  return value !== undefined && value.length > 0;
}

function parseOptionalEnum<T extends string>(
  value: string | undefined,
  allowed: ReadonlySet<string>,
  label: string,
): T | undefined {
  if (!hasOptionalValue(value)) return undefined;
  if (allowed.has(value)) return value as T;
  throw new Error(
    `${label} "${value}". Expected one of: ${[...allowed].join(', ')}.`,
  );
}

export function parseRepeatedStrings(
  value: string | string[] | undefined,
): string[] | undefined {
  if (value === undefined) return undefined;
  const values = (Array.isArray(value) ? value : [value])
    .map((item) => item.trim())
    .filter(Boolean);
  return values.length === 0 ? undefined : values;
}

export function parseConfigLoader(
  value: string | undefined,
): LiminaConfigLoader | undefined {
  return parseOptionalEnum(
    value,
    CONFIG_LOADERS,
    'Unsupported Limina config loader',
  );
}

export function parsePackageTool(
  value: string | undefined,
): PackageCheckToolSelection | undefined {
  return parseOptionalEnum(
    value,
    PACKAGE_TOOLS,
    'Invalid package check --tool',
  );
}

export function parseBuildPreset(
  value: string | undefined,
): BuildCheckerPreset | undefined {
  return parseOptionalEnum(
    value,
    BUILD_PRESETS,
    'Invalid checker build --preset',
  );
}

export function parsePackageAttwProfile(
  value: string | undefined,
): PackageAttwProfile | undefined {
  return parseOptionalEnum(
    value,
    ATTW_PROFILES,
    'Invalid package check --attw-profile',
  );
}

export function createSourceIssueReportOptions(
  flags: SourceIssueSelectionFlags,
  command: string,
): SourceIssueReportOptions {
  return {
    command,
    files: parseRepeatedStrings(flags.file),
    packageNames: parseRepeatedStrings(flags.package),
    rules: parseRepeatedStrings(flags.rule),
    scopes: parseRepeatedStrings(flags.scope),
    verbose: flags.verbose,
  };
}

export function parseDependencyGraphView(
  value: string | undefined,
): DependencyGraphView | undefined {
  return parseOptionalEnum(value, GRAPH_VIEWS, 'Invalid graph export --view');
}

// Some action-specific validation happens inside a reporting scope. Let the
// foreground action produce its usual error and invocation record without
// starting a service or acquiring a command slot for an invalid request.
export function hasValidDaemonArguments(command: GovernanceCommand): boolean {
  try {
    if (command.name === 'graph' && command.action === 'export')
      parseDependencyGraphView(command.flags.view);
    if (command.name === 'checker') {
      validateCheckerFlags(command.action, command.configPath, command.flags);
      if (command.action === 'build') parseBuildPreset(command.flags.preset);
    }
    return true;
  } catch {
    return false;
  }
}
