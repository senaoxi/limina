import { filterInventoryIssues } from './inventory/filters';
import { formatCompletedHumanInventory } from './inventory/human';
import {
  formatJsonInventory,
  formatNdjsonInventory,
} from './inventory/machine';
import type {
  CheckIssueInventoryMachineOptions,
  CheckIssueInventoryOptions,
} from './types';

function isMachineOptions(
  options: CheckIssueInventoryOptions,
): options is CheckIssueInventoryMachineOptions {
  return options.format === 'json' || options.format === 'ndjson';
}

export function formatCheckIssueSnapshotInventory(
  options: CheckIssueInventoryOptions,
): string {
  const { snapshot } = options;
  if (snapshot?.status !== 'completed') {
    if (options.format === 'json') {
      return formatJsonInventory({
        filteredIssues: [],
        filters: options.filters ?? {},
        invocation: options.invocation,
        snapshot,
      });
    }
    if (options.format === 'ndjson') return '';
    return snapshot === null
      ? 'No check issue snapshot found.\nRun `limina check` first, then run `limina check --issues`.'
      : 'No completed check issue snapshot is available from the last run.\nRun `limina check` and let it reach a failing or completed task first.';
  }
  const isMachine = isMachineOptions(options);
  const filters = isMachine
    ? (options.filters ?? {})
    : options.queryContext.filters;
  const filteredIssues = filterInventoryIssues({
    filters,
    issues: snapshot.issues,
    rootDir: options.rootDir,
  });
  if (options.format === 'ndjson') return formatNdjsonInventory(filteredIssues);
  if (isMachine) {
    return formatJsonInventory({
      filteredIssues,
      filters,
      invocation: options.invocation,
      snapshot,
    });
  }
  return formatCompletedHumanInventory({ filteredIssues, inventory: options });
}
