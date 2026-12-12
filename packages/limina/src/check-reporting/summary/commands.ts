import { uniqueValues } from '#utils/collections';
import {
  type CheckIssueInventoryPresentationOptions,
  DEFAULT_VISIBLE_ISSUE_LIMIT,
  formatInventoryQueryCommand,
  type HumanPrimaryBlocker,
  type InventoryQueryContext,
} from '../inventory-presentation';
import type { LiminaCheckRunSummary } from '../snapshot';

export interface FailedTaskSelection {
  label: string;
  queryTask?: string;
}

export interface NextCommandEntry {
  command: string;
  label: string;
}

function withQueryTask(
  label: string,
  queryTask: string | undefined,
): FailedTaskSelection {
  return queryTask === undefined ? { label } : { label, queryTask };
}

export function getFailedTask(
  run: LiminaCheckRunSummary | undefined,
): FailedTaskSelection | null {
  if (run === undefined) return null;
  if (run.blockedBy !== undefined) {
    const { id, label } = run.blockedBy;
    const blocked = run.tasks.find(
      (task) => task.label === label || task.id === id,
    );
    return withQueryTask(label, blocked?.issueTask);
  }
  const failedTasks = run.tasks.filter((task) => task.state === 'failed');
  const labels = uniqueValues(failedTasks.map((task) => task.label));
  if (labels.length !== 1) return null;
  const issueTasks = uniqueValues(failedTasks.map((task) => task.issueTask));
  return withQueryTask(
    labels[0]!,
    issueTasks.length === 1 ? issueTasks[0] : undefined,
  );
}

export function formatNextCommandEntries(
  entries: readonly NextCommandEntry[],
): string[] {
  const labelWidth = Math.max(
    ...entries.map((entry) => `${entry.label}:`.length),
  );
  return entries.map(
    (entry) => `${`${entry.label}:`.padEnd(labelWidth)} ${entry.command}`,
  );
}

export function createDefaultInventoryQueryContext(): InventoryQueryContext {
  return {
    effectiveFormat: 'human',
    filters: {},
    global: {},
    limit: DEFAULT_VISIBLE_ISSUE_LIMIT,
    limitExplicit: false,
    verbose: false,
  };
}

export function createCheckRunNextCommands(options: {
  failedTask: FailedTaskSelection | null;
  queryContext: InventoryQueryContext;
  topBlocker: HumanPrimaryBlocker | undefined;
}): NextCommandEntry[] {
  const { queryContext, topBlocker } = options;
  const queryTask = options.failedTask?.queryTask;
  const entries = [
    {
      command: formatInventoryQueryCommand(queryContext, {
        additionalFilters: {
          tasks: queryTask === undefined ? undefined : [queryTask],
        },
        limit: 'preserve',
        verbose: true,
      }),
      label: 'Verbose',
    },
  ];
  if (topBlocker !== undefined) {
    entries.push({
      command: formatInventoryQueryCommand(queryContext, {
        additionalFilters: { rules: [topBlocker.code] },
        limit: 'preserve',
        verbose: true,
      }),
      label: 'By rule',
    });
  }
  entries.push({
    command: formatInventoryQueryCommand(queryContext, { format: 'json' }),
    label: 'JSON',
  });
  return entries;
}

export function createIssueSnapshotNextCommands(options: {
  presentation: CheckIssueInventoryPresentationOptions;
  primaryBlocker: HumanPrimaryBlocker | undefined;
  queryContext: InventoryQueryContext;
}): NextCommandEntry[] {
  const { presentation, primaryBlocker, queryContext } = options;
  const entries: NextCommandEntry[] = [];
  if (presentation.view === 'summary') {
    entries.push({
      command: formatInventoryQueryCommand(queryContext, {
        limit: presentation.maxIssues ?? 'all',
      }),
      label: 'Show issues',
    });
  }
  if (primaryBlocker !== undefined) {
    entries.push({
      command: formatInventoryQueryCommand(queryContext, {
        additionalFilters: {
          rules: [primaryBlocker.code],
          tasks: [primaryBlocker.task],
        },
        limit: 'preserve',
        verbose: queryContext.verbose,
      }),
      label: 'Refine',
    });
  }
  if (presentation.view !== 'detailed') {
    entries.push({
      command: formatInventoryQueryCommand(queryContext, {
        limit: 'preserve',
        verbose: true,
      }),
      label: 'Detailed',
    });
  }
  entries.push(
    {
      command: formatInventoryQueryCommand(queryContext, {
        limit: 'all',
        verbose: queryContext.verbose,
      }),
      label: 'Complete',
    },
    {
      command: formatInventoryQueryCommand(queryContext, { format: 'json' }),
      label: 'JSON',
    },
  );
  return entries;
}
