import {
  formatInventoryQueryCommand,
  type InventoryQueryContext,
} from '../inventory-presentation';
import type {
  CheckIssueInventoryFilters,
  CheckIssueSnapshot,
} from '../snapshot';
import { expandTaskFilterValues } from '../snapshot/inventory/filters';
import { type CountEntry, createHumanIssueOverview } from './overview';

interface FilterSelection {
  label: string;
  values: readonly string[] | undefined;
}

function hasSelectedValues(
  values: readonly string[] | undefined,
): values is readonly string[] {
  return values !== undefined && values.length > 0;
}

function getFilterSelections(
  filters: CheckIssueInventoryFilters | undefined,
): readonly FilterSelection[] {
  if (filters === undefined) return [];
  return [
    { label: 'task', values: filters.tasks },
    { label: 'package', values: filters.packageNames },
    { label: 'rule', values: filters.rules },
    { label: 'file', values: filters.files },
    { label: 'scope', values: filters.scopes },
    { label: 'checker', values: filters.checkerNames },
  ];
}

export function hasFilters(
  filters: CheckIssueInventoryFilters | undefined,
): filters is CheckIssueInventoryFilters {
  return getFilterSelections(filters).some((entry) =>
    hasSelectedValues(entry.values),
  );
}

function formatFilterSelection(selection: FilterSelection): string[] {
  const values = selection.values;
  return hasSelectedValues(values)
    ? [`  ${selection.label}: ${values.join(', ')}`]
    : [];
}

export function formatFilters(
  filters: CheckIssueInventoryFilters | undefined,
): string[] {
  if (!hasFilters(filters)) return [];
  return [
    'Filters:',
    ...getFilterSelections(filters).flatMap(formatFilterSelection),
  ];
}

export function formatFilterDiagnostics(options: {
  filters: CheckIssueInventoryFilters | undefined;
  queryContext: InventoryQueryContext;
  snapshot: CheckIssueSnapshot;
}): string[] {
  const { filters, queryContext, snapshot } = options;
  if (!hasFilters(filters)) return [];
  const overview = createHumanIssueOverview(snapshot.issues);
  const diagnostics: string[] = [];
  function appendUnavailable(
    filterHelp: 'checker' | 'package' | 'rule' | 'task',
    selected: readonly string[] | undefined,
    entries: readonly CountEntry[],
  ): void {
    if (selected === undefined || selected.length === 0) return;
    const available = new Set(entries.map((entry) => entry.name));
    const command = formatInventoryQueryCommand(queryContext, { filterHelp });
    for (const value of selected) {
      const candidates =
        filterHelp === 'task' ? expandTaskFilterValues([value]) : [value];
      if (candidates.some((candidate) => available.has(candidate))) continue;
      diagnostics.push(
        filterHelp === 'rule'
          ? `  - Supported rule "${value}" is absent from the last snapshot.`
          : `  - ${filterHelp} "${value}" has no issues in the last snapshot.`,
        `    Help: ${command}`,
      );
    }
  }
  appendUnavailable('task', filters.tasks, overview.tasks);
  appendUnavailable('package', filters.packageNames, overview.packages);
  appendUnavailable('rule', filters.rules, overview.rules);
  appendUnavailable('checker', filters.checkerNames, overview.checkers);
  return diagnostics.length === 0
    ? []
    : ['Filter diagnostics:', ...diagnostics];
}
