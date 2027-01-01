import type { CheckIssueFilterHelpKind } from '../check-reporting/filter-help';
import {
  assertHumanIssueInventoryLimit,
  parseIssueInventoryFormat,
  parseIssueInventoryLimit,
} from './issue-inventory';
import type { GlobalFlags } from './types';

const GLOBAL_OPTION_FIELDS = new Map<string, keyof GlobalFlags>([
  ['--config', 'config'],
  ['--config-loader', 'configLoader'],
  ['--mode', 'mode'],
]);
const FILTER_HELP_KINDS = new Map<string, CheckIssueFilterHelpKind>([
  ['--checker', 'checker'],
  ['--package', 'package'],
  ['-p', 'package'],
  ['--rule', 'rule'],
  ['--task', 'task'],
]);

function getSeparateOptionValue(
  argv: readonly string[],
  index: number,
): string | undefined {
  const value = argv[index + 1];
  return value?.startsWith('-') ? undefined : value;
}

export function readGlobalFlagsFromArgv(argv: readonly string[]): GlobalFlags {
  const flags: GlobalFlags = {};
  for (let index = 2; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;
    const separator = argument.indexOf('=');
    const field = GLOBAL_OPTION_FIELDS.get(
      separator === -1 ? argument : argument.slice(0, separator),
    );
    if (field === undefined) continue;
    if (separator !== -1) {
      flags[field] = argument.slice(separator + 1);
      continue;
    }
    const value = getSeparateOptionValue(argv, index);
    if (value === undefined) {
      continue;
    }

    flags[field] = value;
    index += 1;
  }
  return flags;
}

export function readArgvOptionValue(
  argv: readonly string[],
  optionName: string,
): string | undefined {
  const prefix = `${optionName}=`;
  for (let index = 2; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument?.startsWith(prefix)) return argument.slice(prefix.length);
    if (argument !== optionName) continue;
    const value = getSeparateOptionValue(argv, index);
    if (value !== undefined) return value;
  }
  return undefined;
}

export function getPrimaryCliCommandIndex(
  argv: readonly string[],
): number | undefined {
  for (let index = 2; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;
    if (argument === '--' || !argument.startsWith('-')) return index;
    if (argument === '--profile-output' || GLOBAL_OPTION_FIELDS.has(argument)) {
      index += 1;
    }
  }
  return undefined;
}

export function getPrimaryCliCommandName(
  argv: readonly string[],
): string | undefined {
  const index = getPrimaryCliCommandIndex(argv);
  return index === undefined ? undefined : argv[index];
}

export function assertIssueInventoryLimitArgv(argv: readonly string[]): void {
  if (getPrimaryCliCommandName(argv) !== 'check' || !argv.includes('--issues'))
    return;
  const index = argv.findIndex(
    (argument) => argument === '--limit' || argument.startsWith('--limit='),
  );
  if (index === -1) return;
  // The limit parser must see missing and negative values before CAC coerces them.
  const argument = argv[index]!;
  parseIssueInventoryLimit(
    argument === '--limit'
      ? (argv[index + 1] ?? '')
      : argument.slice('--limit='.length),
  );
  assertHumanIssueInventoryLimit({
    format:
      parseIssueInventoryFormat(readArgvOptionValue(argv, '--format')) ??
      'human',
    limitExplicit: true,
  });
}

export function parseCheckIssueFilterHelpKind(
  argv: readonly string[],
): CheckIssueFilterHelpKind | null {
  if (
    getPrimaryCliCommandName(argv) !== 'check' ||
    !argv.includes('--issues', 2)
  )
    return null;
  for (let index = 2; index < argv.length; index += 1) {
    const next = argv[index + 1];
    if (next !== '--help' && next !== '-h') continue;
    const kind = FILTER_HELP_KINDS.get(argv[index] ?? '');
    if (kind !== undefined) return kind;
  }
  return null;
}
