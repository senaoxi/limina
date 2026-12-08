import { colorText } from '#utils/reporting';
import type {
  ExecutionPhaseItemSnapshot,
  LiminaCheckIssue,
  LiminaCheckItemUnit,
  LiminaCheckRunSummary,
} from '../snapshot';
import { formatDuration } from './run-metadata';
import {
  type ActiveCheckItemSummary,
  type CheckRunTaskExecutionStats,
  createPreparationTaskStats,
  createTaskExecutionStats,
  getCheckItemTotal,
} from './task-aggregation';

const CHECK_COUNT_UNITS = ['', 'K', 'M', 'B', 'T', 'P', 'E'] as const;

function trimTrailingZeroes(value: string): string {
  if (!value.includes('.')) return value;
  const withoutZeroes = value.replace(/0+$/u, '');
  return withoutZeroes.endsWith('.')
    ? withoutZeroes.slice(0, -1)
    : withoutZeroes;
}

function formatCheckCount(count: number): string {
  const value = Math.max(0, Math.round(count));
  if (value < 1000) return String(value);
  let scaled = value;
  let unitIndex = 0;
  while (scaled >= 1000 && unitIndex < CHECK_COUNT_UNITS.length - 1) {
    scaled /= 1000;
    unitIndex += 1;
  }
  const precision = scaled >= 100 ? 0 : 1;
  const rounded = Number(scaled.toFixed(precision));
  return rounded < 1000 || unitIndex === CHECK_COUNT_UNITS.length - 1
    ? `${trimTrailingZeroes(rounded.toFixed(precision))}${CHECK_COUNT_UNITS[unitIndex]}`
    : `${trimTrailingZeroes((rounded / 1000).toFixed(1))}${CHECK_COUNT_UNITS[unitIndex + 1]}`;
}

const TASK_DISPLAY_LIMIT = 12;
const MIN_COMPACT_PHASE_DURATION_MS = 100;
const MIN_CMD_DURATION_DIFF_MS = 50;
const ANSI_DIM = '\u{1B}[2m';
const ANSI_GREEN = '\u{1B}[32m';
const ANSI_RED = '\u{1B}[31m';
const ANSI_YELLOW = '\u{1B}[33m';
const LINE_PREFIX_PATTERN = /^(\s*)([✓✕◇⊘·]) /u;
const ISSUE_TOKEN_PATTERN = /\b\d+(?:\.\d+)?[KMGTPE]? issues?\b/gu;

type RowMarker = '✓' | '✕' | '◇' | '⊘' | '·';

interface SummaryRow {
  duration?: string;
  issues?: string;
  label: string;
  marker: RowMarker;
  metric?: string;
}

interface SummarySection {
  emptyLine?: string;
  heading: string;
  overflowLine?: string;
  rows: SummaryRow[];
}

const SINGULAR_UNIT_LABELS: Readonly<Record<LiminaCheckItemUnit, string>> = {
  checks: 'check',
  commands: 'command',
  configs: 'config',
  entries: 'entry',
  files: 'file',
  imports: 'import',
  packages: 'package',
  projects: 'project',
  references: 'reference',
  rules: 'rule',
  targets: 'target',
};

function formatMetricCount(total: number, unit: LiminaCheckItemUnit): string {
  const count = formatCheckCount(total);
  const label = total === 1 ? SINGULAR_UNIT_LABELS[unit] : unit;
  return `${count} ${label}`;
}

function formatIssueMetric(issues: number): string | undefined {
  if (issues <= 0) return undefined;
  return `${formatCheckCount(issues)} ${issues === 1 ? 'issue' : 'issues'}`;
}

function getTaskMarker(task: CheckRunTaskExecutionStats): RowMarker {
  if (task.state === 'failed') return '✕';
  return task.state === 'disabled' ? '◇' : '✓';
}

function getItemMarker(item: ActiveCheckItemSummary): RowMarker {
  const markers: Readonly<Record<string, RowMarker>> = {
    blocked: '⊘',
    disabled: '◇',
    passed: '✓',
    reused: '·',
    skipped: '◇',
  };
  return markers[item.status] ?? '✕';
}

function getPhaseMarker(phase: ExecutionPhaseItemSnapshot): RowMarker {
  if (phase.status === 'failed') return '✕';
  return phase.status === 'skipped' ? '◇' : '·';
}

function formatTaskLabel(task: CheckRunTaskExecutionStats): string {
  const marker = getTaskMarker(task);
  return task.state === 'disabled' && task.disabledReason !== undefined
    ? `${marker} ${task.name} (${task.disabledReason})`
    : `${marker} ${task.name}`;
}

function formatTaskMetric(
  task: CheckRunTaskExecutionStats,
): string | undefined {
  if (task.state === 'disabled') return 'disabled';
  if (task.kind === 'preparation') return undefined;
  if (task.unit !== undefined && task.total > 0) {
    return formatMetricCount(task.total, task.unit);
  }
  return task.reusedTargets > 0 && !task.hasActiveTargets
    ? `reused ${formatMetricCount(task.reusedTargets, 'entries')}`
    : undefined;
}

function formatItemMetric(item: ActiveCheckItemSummary): string | undefined {
  if (item.status === 'blocked') return 'blocked';
  if (item.status === 'disabled') return 'disabled';
  if (item.status === 'skipped') return 'skipped';
  const total = getCheckItemTotal(item);
  return formatMetricCount(total, item.unit ?? 'checks');
}

function formatItemDuration(
  item: ActiveCheckItemSummary,
  isVerbose: boolean,
): string | undefined {
  if (item.durationMs === undefined) return undefined;
  const formatted = formatDuration(item.durationMs);
  if (
    !isVerbose ||
    item.itemKind !== 'checker-target' ||
    item.commandDurationMs === undefined
  ) {
    return formatted;
  }
  const diff = Math.abs(item.durationMs - item.commandDurationMs);
  return diff >= MIN_CMD_DURATION_DIFF_MS
    ? `${formatted} (cmd ${formatDuration(item.commandDurationMs)})`
    : formatted;
}

function hasPassedGraphRoutesCheck(
  tasks: readonly CheckRunTaskExecutionStats[],
): boolean {
  const graphTask = tasks.find((task) => task.issueTask === 'graph:check');
  return (
    graphTask?.checkItems.some(
      (item) =>
        item.name === 'source graph routes' &&
        item.status === 'passed' &&
        (item.issues ?? 0) === 0,
    ) ?? false
  );
}

function isHiddenCheckItem(options: {
  hasPassedGraphRoutes: boolean;
  item: ActiveCheckItemSummary;
  task: CheckRunTaskExecutionStats;
  verbose: boolean;
}): boolean {
  if (options.verbose) return false;
  const { item, task } = options;
  if (
    task.issueTask === 'source:check' &&
    options.hasPassedGraphRoutes &&
    item.name === 'source graph routes' &&
    item.status === 'passed' &&
    (item.issues ?? 0) === 0
  ) {
    return true;
  }
  if (
    task.issueTask === 'proof:check' &&
    item.name === 'proof allowlist' &&
    item.status === 'passed' &&
    (item.checksTotal ?? 0) === 0 &&
    (item.issues ?? 0) === 0
  ) {
    return true;
  }
  if (
    task.kind === 'command' &&
    task.checkItems.length === 1 &&
    item.name === 'command execution' &&
    item.status === 'passed' &&
    (item.issues ?? 0) === 0
  ) {
    return true;
  }
  return false;
}

function createPhaseRows(options: {
  phases: readonly ExecutionPhaseItemSnapshot[];
  verbose: boolean;
}): SummaryRow[] {
  if (options.phases.length === 0) return [];
  if (options.verbose) {
    return options.phases.map((phase) => ({
      duration:
        phase.durationMs === undefined
          ? undefined
          : formatDuration(phase.durationMs),
      label: `  ${getPhaseMarker(phase)} ${phase.name}`,
      marker: getPhaseMarker(phase),
    }));
  }
  const rows: SummaryRow[] = [];
  let minorDurationMs = 0;
  for (const phase of options.phases) {
    const durationMs = phase.durationMs ?? 0;
    if (
      phase.status === 'failed' ||
      durationMs >= MIN_COMPACT_PHASE_DURATION_MS
    ) {
      rows.push({
        duration:
          phase.durationMs === undefined
            ? undefined
            : formatDuration(phase.durationMs),
        label: `  ${getPhaseMarker(phase)} ${phase.name}`,
        marker: getPhaseMarker(phase),
      });
    } else {
      minorDurationMs += durationMs;
    }
  }
  if (minorDurationMs >= MIN_COMPACT_PHASE_DURATION_MS) {
    rows.push({
      duration: formatDuration(minorDurationMs),
      label: '  · setup & overhead',
      marker: '·',
    });
  }
  return rows;
}

function createReusedSummaryRow(
  task: CheckRunTaskExecutionStats,
  isVerbose: boolean,
): SummaryRow[] {
  if (task.reusedTargets === 0) return [];
  if (!isVerbose && task.hasActiveTargets) return [];
  const label = isVerbose
    ? `  · reused ${task.reusedTargets} producer ${task.reusedTargets === 1 ? 'entry' : 'entries'}`
    : `  · reused ${task.reusedTargets} ${task.reusedTargets === 1 ? 'entry' : 'entries'}`;
  return [{ label, marker: '·' }];
}

function buildPreparationRows(
  tasks: readonly CheckRunTaskExecutionStats[],
  isVerbose: boolean,
): SummaryRow[] {
  return tasks.flatMap((task) => {
    const taskRow: SummaryRow = {
      duration:
        task.durationMs === undefined
          ? undefined
          : formatDuration(task.durationMs),
      issues: formatIssueMetric(task.issues),
      label: formatTaskLabel(task),
      marker: getTaskMarker(task),
    };
    const shouldShowPhases = isVerbose || task.state === 'failed';
    return shouldShowPhases
      ? [
          taskRow,
          ...createPhaseRows({ phases: task.phaseItems, verbose: isVerbose }),
        ]
      : [taskRow];
  });
}

function buildCheckTaskRows(options: {
  hasPassedGraphRoutes: boolean;
  task: CheckRunTaskExecutionStats;
  verbose: boolean;
}): SummaryRow[] {
  const { task, verbose } = options;
  const taskRow: SummaryRow = {
    duration:
      task.durationMs === undefined
        ? undefined
        : formatDuration(task.durationMs),
    issues: formatIssueMetric(task.issues),
    label: formatTaskLabel(task),
    marker: getTaskMarker(task),
    metric: formatTaskMetric(task),
  };
  if (task.state === 'disabled') return [taskRow];

  const isCheckerTask =
    task.issueTask === 'checker:build' ||
    task.issueTask === 'checker:typecheck';
  const phaseRows = createPhaseRows({ phases: task.phaseItems, verbose });
  const itemRows: SummaryRow[] = task.checkItems
    .filter(
      (item) =>
        !isHiddenCheckItem({
          hasPassedGraphRoutes: options.hasPassedGraphRoutes,
          item,
          task,
          verbose,
        }),
    )
    .map((item) => ({
      duration: formatItemDuration(item, verbose),
      issues: formatIssueMetric(item.issues ?? 0),
      label: `  ${getItemMarker(item)} ${item.name}`,
      marker: getItemMarker(item),
      metric: formatItemMetric(item),
    }));
  const reusedRows = createReusedSummaryRow(task, verbose);
  return isCheckerTask
    ? [taskRow, ...itemRows, ...reusedRows, ...phaseRows]
    : [taskRow, ...phaseRows, ...itemRows, ...reusedRows];
}

function computeColumnWidths(sections: readonly SummarySection[]) {
  const rows = sections.flatMap((section) => section.rows);
  const labelWidth = Math.max(22, ...rows.map((row) => row.label.length));
  const metricWidth = Math.max(
    0,
    ...rows.map((row) => (row.metric ?? '').length),
  );
  const issuesWidth = Math.max(
    0,
    ...rows.map((row) => (row.issues ?? '').length),
  );
  const durationWidth = Math.max(
    0,
    ...rows.map((row) => (row.duration ?? '').length),
  );
  return { durationWidth, issuesWidth, labelWidth, metricWidth };
}

function formatSummaryRow(
  row: SummaryRow,
  widths: ReturnType<typeof computeColumnWidths>,
): string {
  const parts = [row.label.padEnd(widths.labelWidth)];
  if (widths.metricWidth > 0) {
    parts.push((row.metric ?? '').padStart(widths.metricWidth));
  }
  if (widths.issuesWidth > 0) {
    parts.push((row.issues ?? '').padStart(widths.issuesWidth));
  }
  if (widths.durationWidth > 0 && row.duration !== undefined) {
    parts.push(row.duration.padStart(widths.durationWidth));
  }
  return parts.join('  ').trimEnd();
}

function renderSections(sections: readonly SummarySection[]): string[] {
  const widths = computeColumnWidths(sections);
  const lines: string[] = [];
  for (const section of sections) {
    lines.push(section.heading);
    if (section.rows.length === 0 && section.emptyLine !== undefined) {
      lines.push(section.emptyLine);
      continue;
    }
    for (const row of section.rows) {
      lines.push(formatSummaryRow(row, widths));
    }
    if (section.overflowLine !== undefined) {
      lines.push(section.overflowLine);
    }
  }
  return lines;
}

function getMarkerColor(marker: string): string {
  const colors: Readonly<Record<string, string>> = {
    '·': ANSI_DIM,
    '✓': ANSI_GREEN,
    '◇': ANSI_YELLOW,
    '⊘': ANSI_YELLOW,
  };
  return colors[marker] ?? ANSI_RED;
}

function splitCheckStatsLine(line: string):
  | {
      indent: string;
      marker: string;
      name: string;
      rest: string;
    }
  | undefined {
  const match = LINE_PREFIX_PATTERN.exec(line);
  if (match === null) return undefined;
  const indent = match[1] ?? '';
  const marker = match[2] ?? '';
  const body = line.slice(match[0].length);
  const gapIndex = body.indexOf('  ');
  return gapIndex === -1
    ? { indent, marker, name: body, rest: '' }
    : {
        indent,
        marker,
        name: body.slice(0, gapIndex),
        rest: body.slice(gapIndex),
      };
}

function colorIssueTokens(rest: string): string {
  return rest.replaceAll(ISSUE_TOKEN_PATTERN, (token) =>
    colorText(ANSI_RED, token),
  );
}

export function colorCheckStatsLine(line: string): string {
  const parsed = splitCheckStatsLine(line);
  if (parsed === undefined) return line;
  const { indent, marker, name, rest } = parsed;
  const coloredRest =
    marker === '·' ? colorText(ANSI_DIM, rest) : colorIssueTokens(rest);
  return `${indent}${colorText(
    getMarkerColor(marker),
    `${marker} ${name}`,
  )}${coloredRest}`;
}

function hasRecordedTasks(
  run: LiminaCheckRunSummary | undefined,
): run is LiminaCheckRunSummary {
  return run !== undefined && run.tasks.length > 0;
}

function getVisibleStats(
  stats: readonly CheckRunTaskExecutionStats[],
  isVerbose: boolean,
): readonly CheckRunTaskExecutionStats[] {
  return isVerbose ? stats : stats.slice(0, TASK_DISPLAY_LIMIT);
}

export function formatTaskStatsLines(options: {
  issues: readonly LiminaCheckIssue[];
  run: LiminaCheckRunSummary | undefined;
  verbose: boolean;
}): string[] {
  if (!hasRecordedTasks(options.run)) {
    return ['Checks:', '  (not recorded)'];
  }
  const preparationTasks = createPreparationTaskStats(
    options.run,
    options.issues,
  );
  const checkTasks = createTaskExecutionStats(options.run, options.issues);
  const visibleCheckTasks = getVisibleStats(checkTasks, options.verbose);
  const hasPassedGraphRoutes = hasPassedGraphRoutesCheck(checkTasks);

  const sections: SummarySection[] = [];
  if (preparationTasks.length > 0) {
    sections.push({
      heading: 'Preparation:',
      rows: buildPreparationRows(preparationTasks, options.verbose),
    });
  }

  const remaining = checkTasks.length - visibleCheckTasks.length;
  sections.push({
    emptyLine: '  (no checks reached)',
    heading: 'Checks:',
    overflowLine: remaining > 0 ? `  ... ${remaining} more tasks` : undefined,
    rows: visibleCheckTasks.flatMap((task) =>
      buildCheckTaskRows({
        hasPassedGraphRoutes,
        task,
        verbose: options.verbose,
      }),
    ),
  });

  if (options.run.cachePublishDurationMs !== undefined) {
    sections.push({
      heading: 'Finalize:',
      rows: [
        {
          duration: formatDuration(options.run.cachePublishDurationMs),
          label: '✓ publish analysis cache',
          marker: '✓',
        },
      ],
    });
  }

  return renderSections(sections);
}
