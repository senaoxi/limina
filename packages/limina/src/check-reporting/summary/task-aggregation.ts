import type {
  CheckerTargetCheckItemSnapshot,
  ExecutionPhaseItemSnapshot,
  LiminaCheckIssue,
  LiminaCheckItemUnit,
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

function countIssuesByTask(
  issues: readonly LiminaCheckIssue[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const issue of issues) {
    if (issue.severity === 'warning' || issue.severity === 'info') continue;
    counts.set(issue.task, (counts.get(issue.task) ?? 0) + 1);
  }
  return counts;
}

function getTaskIssueCount(
  task: LiminaCheckRunTaskSummary,
  issueCounts: ReadonlyMap<string, number>,
): number {
  if (task.state === 'disabled') return 0;
  if (task.kind === 'command' && task.state === 'passed') return 0;
  return (
    issueCounts.get(task.kind === 'command' ? 'command' : task.issueTask) ?? 0
  );
}

export function getCheckItemTotal(item: ActiveCheckItemSummary): number {
  return item.checksTotal ?? 1;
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
    if (item.itemKind === 'phase') {
      stat.phaseItems.push(item);
      continue;
    }
    if (item.itemKind === 'checker-target' && item.status === 'reused') {
      stat.reusedTargets += 1;
      continue;
    }
    if (item.itemKind === 'checker-target') stat.hasActiveTargets = true;
    stat.checkItems.push(item);
  }
}

function aggregateTasks(
  tasks: readonly LiminaCheckRunTaskSummary[],
  issues: readonly LiminaCheckIssue[],
): CheckRunTaskExecutionStats[] {
  if (tasks.length === 0) return [];
  const issueCounts = countIssuesByTask(issues);
  const stats = new Map<string, CheckRunTaskExecutionStats>();
  const explicitTotals = new Map<string, number>();
  for (const task of tasks) {
    const stat = stats.get(task.label) ?? createTaskStat(task, issueCounts);
    stat.planned += 1;
    stat.reached += 1;
    if (task.state === 'failed') {
      stat.failed += 1;
      stat.state = 'failed';
      stat.issues = Math.max(stat.issues, getTaskIssueCount(task, issueCounts));
    } else if (task.state === 'passed' && stat.state === 'disabled') {
      stat.state = 'passed';
    } else if (task.state === 'disabled') {
      stat.disabledReason ??= getDisabledReason(task);
    }
    appendTaskItems(stat, task);
    if (task.durationMs !== undefined) {
      stat.durationMs = (stat.durationMs ?? 0) + task.durationMs;
    }
    if (task.checksTotal !== undefined) {
      explicitTotals.set(
        task.label,
        (explicitTotals.get(task.label) ?? 0) + task.checksTotal,
      );
    }
    stats.set(task.label, stat);
  }

  for (const [label, stat] of stats) {
    const items = stat.checkItems;
    if (items.length === 0) {
      stat.total = explicitTotals.get(label) ?? 0;
      stat.unit = explicitTotals.has(label) ? 'checks' : undefined;
      continue;
    }
    stat.total = items.reduce((sum, item) => sum + getCheckItemTotal(item), 0);
    const unit = items[0]!.unit;
    stat.unit = items.every((item) => item.unit === unit)
      ? (unit ?? 'checks')
      : undefined;
  }
  return stats.values().toArray();
}

export function createPreparationTaskStats(
  run: LiminaCheckRunSummary | undefined,
  issues: readonly LiminaCheckIssue[],
): CheckRunTaskExecutionStats[] {
  const tasks = (run?.tasks ?? []).filter(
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
  const tasks = (run?.tasks ?? []).filter(
    (task) =>
      task.kind !== 'preparation' &&
      ['passed', 'failed', 'disabled'].includes(task.state),
  );
  return aggregateTasks(tasks, issues);
}
