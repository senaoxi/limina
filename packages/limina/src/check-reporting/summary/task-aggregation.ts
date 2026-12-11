import type {
  CheckerTargetCheckItemSnapshot,
  ExecutionPhaseItemSnapshot,
  LiminaCheckIssue,
  LiminaCheckItemUnit,
  LiminaCheckRunCheckItemSummary,
  LiminaCheckRunSummary,
  LiminaCheckRunTaskSummary,
  ValidationCheckItemSnapshot,
} from '../snapshot';

export type ActiveCheckItemSummary =
  | CheckerTargetCheckItemSnapshot
  | ValidationCheckItemSnapshot;

export interface CheckRunTaskExecutionStats {
  checkItems: ActiveCheckItemSummary[];
  disabledReason?: string;
  durationMs?: number;
  failed: number;
  hasActiveTargets: boolean;
  issueTask: LiminaCheckRunTaskSummary['issueTask'];
  issues: number;
  kind: LiminaCheckRunTaskSummary['kind'];
  name: string;
  phaseItems: ExecutionPhaseItemSnapshot[];
  planned: number;
  reached: number;
  reusedTargets: number;
  state: 'disabled' | 'failed' | 'passed';
  total: number;
  unit?: LiminaCheckItemUnit;
}

function incrementCount(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function countIssuesByTask(
  issues: readonly LiminaCheckIssue[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const issue of issues) {
    if (issue.severity === 'warning' || issue.severity === 'info') continue;
    incrementCount(counts, issue.task);
  }
  return counts;
}

function isCommandPassed(task: LiminaCheckRunTaskSummary): boolean {
  return task.kind === 'command' && task.state === 'passed';
}

function getTaskIssueKey(task: LiminaCheckRunTaskSummary): string {
  return task.kind === 'command' ? 'command' : task.issueTask;
}

function getTaskIssueCount(
  task: LiminaCheckRunTaskSummary,
  issueCounts: ReadonlyMap<string, number>,
): number {
  return task.state === 'disabled' || isCommandPassed(task)
    ? 0
    : (issueCounts.get(getTaskIssueKey(task)) ?? 0);
}

export function getCheckItemTotal(item: ActiveCheckItemSummary): number {
  return item.checksTotal ?? 1;
}

function getRecordedTaskTotal(task: LiminaCheckRunTaskSummary): number {
  return task.checksTotal ?? 0;
}

function isPhaseItem(
  item: LiminaCheckRunCheckItemSummary,
): item is ExecutionPhaseItemSnapshot {
  return item.itemKind === 'phase';
}

function isReusedTargetItem(item: ActiveCheckItemSummary): boolean {
  return item.itemKind === 'checker-target' && item.status === 'reused';
}

function getActiveCountableItems(
  items: readonly ActiveCheckItemSummary[],
): ActiveCheckItemSummary[] {
  return items.filter((item) => !isReusedTargetItem(item));
}

function sumCheckItemTotals(items: readonly ActiveCheckItemSummary[]): number {
  return items.reduce((total, item) => total + getCheckItemTotal(item), 0);
}

function resolveHomogeneousUnit(
  items: readonly ActiveCheckItemSummary[],
  hasExplicitTaskTotal: boolean,
): LiminaCheckItemUnit | undefined {
  if (items.length === 0) return hasExplicitTaskTotal ? 'checks' : undefined;
  const units = new Set(items.map((item) => item.unit));
  if (units.size !== 1) return undefined;
  const [only] = units;
  return only ?? 'checks';
}

function getDisabledReason(
  task: LiminaCheckRunTaskSummary,
): string | undefined {
  if (task.state !== 'disabled') return undefined;
  return task.issueTask === 'checker:typecheck'
    ? 'no framework targets'
    : undefined;
}

function createTaskStat(
  task: LiminaCheckRunTaskSummary,
  issueCounts: ReadonlyMap<string, number>,
): CheckRunTaskExecutionStats {
  return {
    checkItems: [],
    disabledReason: getDisabledReason(task),
    failed: 0,
    hasActiveTargets: false,
    issueTask: task.issueTask,
    issues: getTaskIssueCount(task, issueCounts),
    kind: task.kind,
    name: task.label,
    phaseItems: [],
    planned: 0,
    reached: 0,
    reusedTargets: 0,
    state: task.state === 'disabled' ? 'disabled' : 'passed',
    total: 0,
  };
}

function appendTaskItems(
  stat: CheckRunTaskExecutionStats,
  task: LiminaCheckRunTaskSummary,
): void {
  const items = task.checkItems ?? [];
  for (const item of items) {
    if (isPhaseItem(item)) {
      stat.phaseItems.push(item);
      continue;
    }
    if (isReusedTargetItem(item)) {
      stat.reusedTargets += 1;
      continue;
    }
    if (item.itemKind === 'checker-target') stat.hasActiveTargets = true;
    stat.checkItems.push(item);
  }
}

function appendTaskDuration(
  stat: CheckRunTaskExecutionStats,
  task: LiminaCheckRunTaskSummary,
): void {
  if (task.durationMs === undefined) return;
  stat.durationMs = (stat.durationMs ?? 0) + task.durationMs;
}

function applyTaskOutcome(
  stat: CheckRunTaskExecutionStats,
  task: LiminaCheckRunTaskSummary,
  issueCounts: ReadonlyMap<string, number>,
): void {
  if (task.state === 'passed') {
    stat.reached += 1;
    if (stat.state === 'disabled') stat.state = 'passed';
    return;
  }
  if (task.state === 'failed') {
    stat.failed += 1;
    stat.reached += 1;
    stat.state = 'failed';
    stat.issues = Math.max(stat.issues, getTaskIssueCount(task, issueCounts));
    return;
  }
  if (task.state !== 'disabled') return;
  stat.reached += 1;
  stat.disabledReason ??= getDisabledReason(task);
}

function finalizeTaskTotal(
  stat: CheckRunTaskExecutionStats,
  explicitTaskTotal: number,
  hasExplicitTaskTotal: boolean,
): void {
  const countable = getActiveCountableItems(stat.checkItems);
  stat.total =
    countable.length === 0 ? explicitTaskTotal : sumCheckItemTotals(countable);
  stat.unit = resolveHomogeneousUnit(countable, hasExplicitTaskTotal);
}

function getRunTasks(
  run: LiminaCheckRunSummary | undefined,
): readonly LiminaCheckRunTaskSummary[] {
  return run === undefined ? [] : run.tasks;
}

function aggregateTasks(
  tasks: readonly LiminaCheckRunTaskSummary[],
  issues: readonly LiminaCheckIssue[],
): CheckRunTaskExecutionStats[] {
  if (tasks.length === 0) return [];
  const issueCounts = countIssuesByTask(issues);
  const stats = new Map<string, CheckRunTaskExecutionStats>();
  const explicitTotals = new Map<
    string,
    { hasValue: boolean; total: number }
  >();

  for (const task of tasks) {
    const stat = stats.get(task.label) ?? createTaskStat(task, issueCounts);
    stat.planned += 1;
    applyTaskOutcome(stat, task, issueCounts);
    appendTaskItems(stat, task);
    appendTaskDuration(stat, task);
    const previous = explicitTotals.get(task.label) ?? {
      hasValue: false,
      total: 0,
    };
    explicitTotals.set(task.label, {
      hasValue: previous.hasValue || task.checksTotal !== undefined,
      total: previous.total + getRecordedTaskTotal(task),
    });
    stats.set(task.label, stat);
  }

  const results: CheckRunTaskExecutionStats[] = [];
  for (const [label, stat] of stats) {
    if (stat.reached === 0) continue;
    const explicit = explicitTotals.get(label)!;
    finalizeTaskTotal(stat, explicit.total, explicit.hasValue);
    results.push(stat);
  }
  return results;
}

export function createPreparationTaskStats(
  run: LiminaCheckRunSummary | undefined,
  issues: readonly LiminaCheckIssue[],
): CheckRunTaskExecutionStats[] {
  const tasks = getRunTasks(run).filter(
    (task) =>
      task.kind === 'preparation' &&
      (task.state === 'passed' || task.state === 'failed'),
  );
  return aggregateTasks(tasks, issues);
}

export function createTaskExecutionStats(
  run: LiminaCheckRunSummary | undefined,
  issues: readonly LiminaCheckIssue[],
): CheckRunTaskExecutionStats[] {
  const tasks = getRunTasks(run).filter(
    (task) =>
      task.kind !== 'preparation' &&
      ['passed', 'failed', 'disabled'].includes(task.state),
  );
  return aggregateTasks(tasks, issues);
}
