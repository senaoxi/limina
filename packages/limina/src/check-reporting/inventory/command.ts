import { formatShellCommand } from '../shell-command';
import type { CheckIssueInventoryFilters } from '../snapshot';
import type {
  FormatInventoryQueryCommandOptions,
  InventoryQueryContext,
} from './types';

const FILTER_OPTIONS: readonly [keyof CheckIssueInventoryFilters, string][] = [
  ['tasks', '--task'],
  ['rules', '--rule'],
  ['packageNames', '--package'],
  ['files', '--file'],
  ['scopes', '--scope'],
  ['checkerNames', '--checker'],
];

function appendOptionalToken(
  tokens: string[],
  option: string,
  value: string | undefined,
): void {
  if (value !== undefined) tokens.push(option, value);
}

export function formatInventoryQueryCommand(
  context: InventoryQueryContext,
  options: FormatInventoryQueryCommandOptions = {},
): string {
  const tokens = ['limina'];
  appendOptionalToken(tokens, '--config', context.global.configPath);
  appendOptionalToken(tokens, '--config-loader', context.global.configLoader);
  appendOptionalToken(tokens, '--mode', context.global.mode);
  tokens.push('check', '--issues');
  appendOptionalToken(tokens, '--invocation', context.invocationId);

  for (const [key, option] of FILTER_OPTIONS) {
    const current = context.filters[key];
    const additional = options.additionalFilters?.[key];
    if (current === undefined && additional === undefined) continue;
    const values = new Set(current);
    if (additional !== undefined) {
      for (const value of additional) values.add(value);
    }
    for (const value of values) tokens.push(option, value);
  }

  if (options.format === 'json') {
    tokens.push('--format', 'json');
  } else if (options.filterHelp === undefined) {
    if (options.verbose === true) tokens.push('--verbose');
    const limit = options.limit ?? 'omit';
    if (limit === 'preserve') {
      if (context.limitExplicit)
        tokens.push('--limit', String(context.limit ?? 'all'));
    } else if (limit !== 'omit') {
      tokens.push('--limit', String(limit));
    }
  } else {
    tokens.push(`--${options.filterHelp}`, '--help');
  }
  return formatShellCommand(tokens, options.dialect);
}
