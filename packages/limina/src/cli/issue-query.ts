import { shouldUseColor } from '#utils/reporting';
import { isLiminaCheckIssueCode } from '../check-reporting/codes';
import {
  readStandaloneIssueInvocation,
  type StandaloneIssueInvocationSnapshot,
  toCheckIssueInventoryInvocationMetadata,
  toCheckIssueSnapshot,
} from '../check-reporting/invocation-snapshot';
import {
  type CheckAttemptQueryResult,
  queryLatestCheckAttempt,
} from '../check-reporting/snapshot/check-attempt-query';
import { filterInventoryIssues } from '../check-reporting/snapshot/inventory/filters';
import {
  formatJsonInventory,
  formatNdjsonInventory,
} from '../check-reporting/snapshot/inventory/machine';
import type {
  CheckIssueInventoryFilters,
  CheckIssueInventoryFormat,
  CheckIssueInventoryInvocationMetadata,
  CheckIssueSnapshot,
} from '../check-reporting/snapshot/types';
import {
  assertHumanIssueInventoryLimit,
  createGlobalQueryContext,
  parseIssueInventoryFormat,
  parseIssueInventoryLimit,
  resolveIssueInventoryPresentation,
} from './issue-inventory';
import { parseRepeatedStrings } from './parse';
import type { CheckFlags } from './types';
import { locateCheckIssueWorkspace } from './workspace-locator';

interface InventoryInput {
  invocation?: StandaloneIssueInvocationSnapshot;
  snapshot: CheckIssueSnapshot | null;
}

function assertKnownCheckRuleCodes(rules: string[] | undefined): void {
  if (rules === undefined) return;
  const unknown = rules.filter((rule) => !isLiminaCheckIssueCode(rule));
  if (unknown.length === 0) return;
  const label = unknown.length > 1 ? 'codes' : 'code';
  const quoted = unknown.map((rule) => `"${rule}"`).join(', ');
  throw new Error(
    [
      `Unknown check --rule ${label} ${quoted}.`,
      'Run `limina check --issues --rule --help` to see supported rule codes.',
    ].join('\n'),
  );
}

function createInventoryFilters(flags: CheckFlags): CheckIssueInventoryFilters {
  const rules = parseRepeatedStrings(flags.rule);
  assertKnownCheckRuleCodes(rules);
  return {
    checkerNames: parseRepeatedStrings(flags.checker),
    files: parseRepeatedStrings(flags.file),
    packageNames: parseRepeatedStrings(flags.package),
    rules,
    scopes: parseRepeatedStrings(flags.scope),
    tasks: parseRepeatedStrings(flags.task),
  };
}

export async function readInventoryInput(
  rootDirectory: string,
  invocationId: string | undefined,
  format: CheckIssueInventoryFormat,
): Promise<InventoryInput | undefined> {
  if (invocationId !== undefined) {
    const invocation = await readStandaloneIssueInvocation(
      rootDirectory,
      invocationId,
    );
    return { invocation, snapshot: toCheckIssueSnapshot(invocation) };
  }
  const query = await queryLatestCheckAttempt(rootDirectory);
  if (query.state === 'completed' || query.state === 'legacy') {
    return { snapshot: query.snapshot };
  }
  process.exitCode = 1;
  process.stdout.write(`${formatUnavailableInventory({ format, query })}\n`);
  return undefined;
}

function formatUnavailableInventory(options: {
  format: CheckIssueInventoryFormat;
  query: Extract<CheckAttemptQueryResult, { snapshot: null }>;
}): string {
  if (options.format === 'human') {
    return `Issue inventory unavailable: ${options.query.message}`;
  }
  const status = {
    issueCount: 0,
    issues: [],
    message: options.query.message,
    status: options.query.state,
    version: 1,
  };
  return options.format === 'json'
    ? JSON.stringify(status, null, 2)
    : JSON.stringify({ ...status, type: 'inventory-status' });
}

function formatMachineIssueInventory(options: {
  filters: CheckIssueInventoryFilters;
  format: 'json' | 'ndjson';
  invocation?: CheckIssueInventoryInvocationMetadata;
  rootDir: string;
  snapshot: CheckIssueSnapshot | null;
}): string {
  const { snapshot } = options;
  if (snapshot?.status !== 'completed') {
    return options.format === 'json'
      ? formatJsonInventory({
          filteredIssues: [],
          filters: options.filters,
          invocation: options.invocation,
          snapshot,
        })
      : '';
  }
  const filteredIssues = filterInventoryIssues({
    filters: options.filters,
    issues: snapshot.issues,
    rootDir: options.rootDir,
  });
  return options.format === 'ndjson'
    ? formatNdjsonInventory(filteredIssues)
    : formatJsonInventory({
        filteredIssues,
        filters: options.filters,
        invocation: options.invocation,
        snapshot,
      });
}

export async function showIssueInventory(flags: CheckFlags): Promise<void> {
  const format = parseIssueInventoryFormat(flags.format) ?? 'human';
  const isLimitExplicit = flags.limit !== undefined;
  const limit = parseIssueInventoryLimit(flags.limit);
  assertHumanIssueInventoryLimit({ format, limitExplicit: isLimitExplicit });
  const filters = createInventoryFilters(flags);
  const { rootDir, configPath } = locateCheckIssueWorkspace({
    configPath: flags.config,
  });
  const input = await readInventoryInput(rootDir, flags.invocation, format);
  if (input === undefined) return;
  const { invocation, snapshot } = input;
  const common = {
    ...(invocation !== undefined && {
      invocation: toCheckIssueInventoryInvocationMetadata(invocation),
    }),
    rootDir,
    snapshot,
  };
  let output: string;
  if (format === 'human') {
    const { formatCheckIssueSnapshotInventory } = await import(
      '../check-reporting/snapshot/inventory'
    );
    output = formatCheckIssueSnapshotInventory({
      ...common,
      color: shouldUseColor(),
      format,
      presentation: resolveIssueInventoryPresentation({
        filters,
        hasInvocation: invocation !== undefined,
        limit,
        limitExplicit: isLimitExplicit,
        verbose: flags.verbose === true,
      }),
      queryContext: {
        effectiveFormat: format,
        filters,
        global: createGlobalQueryContext(flags, configPath),
        ...(flags.invocation !== undefined && {
          invocationId: flags.invocation,
        }),
        limit,
        limitExplicit: isLimitExplicit,
        verbose: flags.verbose === true,
      },
    });
  } else {
    output = formatMachineIssueInventory({ ...common, filters, format });
  }
  process.stdout.write(`${output}\n`);
}
