import type {
  CheckerTargetCheckItemSnapshot,
  ExecutionPhaseItemSnapshot,
  LiminaCheckIssue,
  LiminaCheckItemUnit,
  LiminaCheckRunSummary,
  LiminaCheckRunTaskSummary,
  LiminaCheckTaskDaemonSummary,
  ValidationCheckItemSnapshot,
} from '../snapshot';

export type ActiveCheckItemSummary =
  | CheckerTargetCheckItemSnapshot
  | ValidationCheckItemSnapshot;

export interface CheckRunTaskExecutionStats {
  checkItems: ActiveCheckItemSummary[];
  daemon?: LiminaCheckTaskDaemonSummary;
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

function findPairedCheckerGenerations(
  tasks: readonly LiminaCheckRunTaskSummary[],
): Set<number> {
  const byGeneration = new Map<
    number,
    { hasBuild: boolean; hasTypecheck: boolean }
  >();
  for (const task of tasks) {
    if (
      task.issueTask !== 'checker:build' &&
      task.issueTask !== 'checker:typecheck'
    ) {
      continue;
    }
    const entry = byGeneration.get(task.generation) ?? {
      hasBuild: false,
      hasTypecheck: false,
    };
    if (task.issueTask === 'checker:build') entry.hasBuild = true;
    else entry.hasTypecheck = true;
    byGeneration.set(task.generation, entry);
  }
  const paired = new Set<number>();
  for (const [generation, entry] of byGeneration) {
    if (entry.hasBuild && entry.hasTypecheck) paired.add(generation);
  }
  return paired;
}

function getAggregatedTaskName(
  task: LiminaCheckRunTaskSummary,
  pairedCheckerGenerations: ReadonlySet<number>,
): string {
  return pairedCheckerGenerations.has(task.generation) &&
    (task.issueTask === 'checker:build' ||
      task.issueTask === 'checker:typecheck')
    ? 'checker check'
    : task.label;
}

function createTaskStat(
  task: LiminaCheckRunTaskSummary,
  name: string,
): CheckRunTaskExecutionStats {
  return {
    checkItems: [],
    disabledReason: getDisabledReason(task),
    failed: 0,
    hasActiveTargets: false,
    issueTask: name === 'checker check' ? 'checker:build' : task.issueTask,
    issues: 0,
    kind: task.kind,
    name,
    phaseItems: [],
    planned: 0,
    reached: 0,
    reusedTargets: 0,
    state: task.state === 'disabled' ? 'disabled' : 'passed',
    total: 0,
  };
}

function mergeTaskDaemonSummary(
  existing: LiminaCheckTaskDaemonSummary | undefined,
  incoming: LiminaCheckTaskDaemonSummary | undefined,
): LiminaCheckTaskDaemonSummary | undefined {
  if (incoming === undefined) return existing;
  if (existing === undefined) return { ...incoming };
  const totalRules =
    existing.totalRules !== undefined || incoming.totalRules !== undefined
      ? (existing.totalRules ?? 0) + (incoming.totalRules ?? 0)
      : undefined;
  const cachedRules =
    totalRules === undefined
      ? undefined
      : (existing.cachedRules ?? 0) + (incoming.cachedRules ?? 0);
  return {
    bytes: existing.bytes + incoming.bytes,
    ...(totalRules !== undefined && { cachedRules, totalRules }),
    calls: existing.calls + incoming.calls,
    codecDurationMs: existing.codecDurationMs + incoming.codecDurationMs,
    ipcDurationMs: existing.ipcDurationMs + incoming.ipcDurationMs,
    workDurationMs: existing.workDurationMs + incoming.workDurationMs,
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

interface TaskGroupStats {
  durationMs: number | undefined;
  tasks: CheckRunTaskExecutionStats[];
}

function aggregateTasks(
  tasks: readonly LiminaCheckRunTaskSummary[],
  issues: readonly LiminaCheckIssue[],
): TaskGroupStats {
  const issueCounts = countIssuesByTask(issues);
  const pairedCheckerGenerations = findPairedCheckerGenerations(tasks);
  const stats = new Map<string, CheckRunTaskExecutionStats>();
  const explicitTotals = new Map<string, number>();
  const countedIssueKeys = new Map<string, Set<string>>();
  for (const task of tasks) {
    const groupName = getAggregatedTaskName(task, pairedCheckerGenerations);
    const stat = stats.get(groupName) ?? createTaskStat(task, groupName);
    const seenIssues = countedIssueKeys.get(groupName) ?? new Set<string>();
    const issueKey = task.kind === 'command' ? 'command' : task.issueTask;
    if (task.state !== 'disabled' && !seenIssues.has(issueKey)) {
      seenIssues.add(issueKey);
      stat.issues += getTaskIssueCount(task, issueCounts);
    }
    countedIssueKeys.set(groupName, seenIssues);
    stat.planned += 1;
    stat.reached += 1;
    const wasDisabled = stat.state === 'disabled';
    if (task.state === 'failed') {
      stat.failed += 1;
      stat.state = 'failed';
      stat.disabledReason = undefined;
      if (wasDisabled) stat.durationMs = undefined;
    } else if (wasDisabled && task.state === 'passed') {
      stat.state = 'passed';
      stat.disabledReason = undefined;
      stat.durationMs = undefined;
    } else if (wasDisabled && task.state === 'disabled') {
      stat.disabledReason ??= getDisabledReason(task);
    }
    appendTaskItems(stat, task);
    stat.daemon = mergeTaskDaemonSummary(stat.daemon, task.daemon);
    if (
      task.durationMs !== undefined &&
      (task.state !== 'disabled' || stat.state === 'disabled')
    ) {
      stat.durationMs = (stat.durationMs ?? 0) + task.durationMs;
    }
    if (task.checksTotal !== undefined && task.state !== 'disabled') {
      explicitTotals.set(
        groupName,
        (explicitTotals.get(groupName) ?? 0) + task.checksTotal,
      );
    }
    stats.set(groupName, stat);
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
  return {
    durationMs: measureTaskSpan(tasks),
    tasks: stats.values().toArray(),
  };
}

function measureTaskSpan(
  tasks: readonly LiminaCheckRunTaskSummary[],
): number | undefined {
  let start = Infinity;
  let end = -Infinity;
  let runners = 0;
  let durationMs: number | undefined;
  for (const task of tasks) {
    if (
      task.state === 'disabled' ||
      task.startedAt === undefined ||
      task.completedAt === undefined
    )
      continue;
    start = Math.min(start, Date.parse(task.startedAt));
    end = Math.max(end, Date.parse(task.completedAt));
    durationMs = task.durationMs;
    runners += 1;
  }
  if (runners === 1 && durationMs !== undefined) return durationMs;
  return end >= start ? end - start : undefined;
}

export function createPreparationTaskStats(
  run: LiminaCheckRunSummary,
  issues: readonly LiminaCheckIssue[],
): TaskGroupStats {
  const tasks = run.tasks.filter(
    (task) =>
      task.kind === 'preparation' &&
      (task.state === 'passed' || task.state === 'failed'),
  );
  return aggregateTasks(tasks, issues);
}

export function createTaskExecutionStats(
  run: LiminaCheckRunSummary,
  issues: readonly LiminaCheckIssue[],
): TaskGroupStats {
  const tasks = run.tasks.filter(
    (task) =>
      task.kind !== 'preparation' &&
      ['passed', 'failed', 'disabled'].includes(task.state),
  );
  return aggregateTasks(tasks, issues);
}
