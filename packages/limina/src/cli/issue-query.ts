import { shouldUseColor } from '#utils/reporting';
import {
  type CheckIssueInventoryFilters,
  type CheckIssueInventoryFormat,
  type CheckIssueSnapshot,
  formatCheckIssueSnapshotInventory,
  readStandaloneIssueInvocation,
  type StandaloneIssueInvocationSnapshot,
  toCheckIssueInventoryInvocationMetadata,
  toCheckIssueSnapshot,
} from '../check-reporting/snapshot';
import {
  type CheckAttemptQueryResult,
  queryLatestCheckAttempt,
} from '../check-reporting/snapshot/check-attempt-query';
import {
  assertHumanIssueInventoryLimit,
  assertKnownCheckRuleCodes,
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
  const output = formatCheckIssueSnapshotInventory(
    format === 'human'
      ? {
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
        }
      : { ...common, filters, format },
  );
  process.stdout.write(`${output}\n`);
}
