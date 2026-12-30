import { colorText, getReportBlockContentWidth } from '#utils/reporting';
import stringWidth from 'string-width';
import type {
  ExecutionPhaseItemSnapshot,
  LiminaCheckIssue,
  LiminaCheckItemUnit,
  LiminaCheckRunSummary,
} from '../snapshot';
import { CHECK_ITEM_CACHE_HIT } from '../snapshot/types';
import { formatTaskDaemonLine } from './daemon-format';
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
  isFullWidth?: boolean;
  issues?: string;
  label: string;
  metric?: string;
}

interface SummarySection {
  emptyLine?: string;
  heading: SummaryRow;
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

const ITEM_MARKERS: Record<ActiveCheckItemSummary['status'], RowMarker> = {
  blocked: '⊘',
  disabled: '◇',
  failed: '✕',
  passed: '✓',
  reused: '·',
  skipped: '◇',
};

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
  const formatted = formatDuration(
    item.durationMs,
    item.itemKind === 'check' && item[CHECK_ITEM_CACHE_HIT],
  );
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

function isHiddenCheckItem(
  task: CheckRunTaskExecutionStats,
  item: ActiveCheckItemSummary,
  hasPassedGraphRoutes: boolean,
): boolean {
  return (
    item.status === 'passed' &&
    (item.issues ?? 0) === 0 &&
    ((task.issueTask === 'source:check' &&
      hasPassedGraphRoutes &&
      item.name === 'source graph routes') ||
      (task.issueTask === 'proof:check' &&
        item.name === 'proof allowlist' &&
        (item.checksTotal ?? 0) === 0) ||
      (task.kind === 'command' &&
        task.checkItems.length === 1 &&
        item.name === 'command execution'))
  );
}

function createPhaseRows(
  phases: readonly ExecutionPhaseItemSnapshot[],
  shouldShowAllPhases: boolean,
): SummaryRow[] {
  const rows: SummaryRow[] = [];
  let minorDurationMs = 0;
  for (const phase of phases) {
    const durationMs = phase.durationMs ?? 0;
    if (
      shouldShowAllPhases ||
      phase.status === 'failed' ||
      durationMs >= MIN_COMPACT_PHASE_DURATION_MS
    ) {
      rows.push({
        duration:
          phase.durationMs === undefined
            ? undefined
            : formatDuration(phase.durationMs),
        label: `  ${getPhaseMarker(phase)} ${phase.name}`,
      });
    } else {
      minorDurationMs += durationMs;
    }
  }
  if (minorDurationMs >= MIN_COMPACT_PHASE_DURATION_MS) {
    rows.push({
      duration: formatDuration(minorDurationMs),
      label: '  · setup & overhead',
    });
  }
  return rows;
}

interface TaskRowOptions {
  shouldShowAllPhases: boolean;
  verbose: boolean;
}

function buildTaskRows(
  task: CheckRunTaskExecutionStats,
  { shouldShowAllPhases, verbose: isVerbose }: TaskRowOptions,
  hasPassedGraphRoutes: boolean,
): SummaryRow[] {
  const taskRow: SummaryRow = {
    duration:
      task.durationMs === undefined
        ? undefined
        : formatDuration(task.durationMs),
    issues: formatIssueMetric(task.issues),
    label: formatTaskLabel(task),
    metric: formatTaskMetric(task),
  };
  const daemonRows: SummaryRow[] =
    isVerbose && task.daemon !== undefined && task.daemon.calls > 0
      ? [{ isFullWidth: true, label: formatTaskDaemonLine(task.daemon) }]
      : [];
  if (task.state === 'disabled') return [taskRow, ...daemonRows];
  if (task.kind === 'preparation') {
    return isVerbose || task.state === 'failed'
      ? [
          taskRow,
          ...createPhaseRows(task.phaseItems, shouldShowAllPhases),
          ...daemonRows,
        ]
      : [taskRow];
  }
  const phaseRows = createPhaseRows(task.phaseItems, shouldShowAllPhases);
  const itemRows: SummaryRow[] = [];
  for (const item of task.checkItems) {
    if (!isVerbose && isHiddenCheckItem(task, item, hasPassedGraphRoutes))
      continue;
    itemRows.push({
      duration: formatItemDuration(item, isVerbose),
      issues: formatIssueMetric(item.issues ?? 0),
      label: `  ${ITEM_MARKERS[item.status]} ${item.name}`,
      metric: formatItemMetric(item),
    });
  }
  const count = task.reusedTargets;
  if (count > 0 && (isVerbose || !task.hasActiveTargets)) {
    const producer = isVerbose ? 'producer ' : '';
    itemRows.push({
      label: `  · reused ${count} ${producer}${count === 1 ? 'entry' : 'entries'}`,
    });
  }
  return task.issueTask === 'checker:build' ||
    task.issueTask === 'checker:typecheck'
    ? [taskRow, ...itemRows, ...phaseRows, ...daemonRows]
    : [taskRow, ...phaseRows, ...itemRows, ...daemonRows];
}

function computeColumnWidths(sections: readonly SummarySection[]) {
  let issuesWidth = 0;
  let durationWidth = 0;
  for (const section of sections) {
    for (const row of [section.heading, ...section.rows]) {
      if (row.isFullWidth === true) continue;
      issuesWidth = Math.max(issuesWidth, row.issues?.length ?? 0);
      durationWidth = Math.max(durationWidth, row.duration?.length ?? 0);
    }
  }
  const contentWidth = getReportBlockContentWidth();
  return { contentWidth, durationWidth, issuesWidth };
}

function formatSummaryRow(
  row: SummaryRow,
  widths: ReturnType<typeof computeColumnWidths>,
): string[] {
  if (row.isFullWidth === true) return [row.label];
  const parts = [row.metric ?? ''];
  if (widths.issuesWidth > 0) {
    parts.push((row.issues ?? '').padStart(widths.issuesWidth));
  }
  if (widths.durationWidth > 0) {
    parts.push((row.duration ?? '').padStart(widths.durationWidth));
  }
  const columns = parts.join('  ').trimStart();
  if (!columns) return [row.label];
  const available = widths.contentWidth - stringWidth(row.label);
  return available < columns.length + 2
    ? [row.label, columns.padStart(widths.contentWidth).trimEnd()]
    : [row.label + columns.padStart(available).trimEnd()];
}

function sectionHeading(
  label: string,
  durationMs: number | undefined,
): SummaryRow {
  return {
    label,
    duration: durationMs === undefined ? undefined : formatDuration(durationMs),
  };
}

function renderSections(sections: readonly SummarySection[]): string[] {
  const widths = computeColumnWidths(sections);
  const lines: string[] = [];
  for (const section of sections) {
    lines.push(...formatSummaryRow(section.heading, widths));
    if (section.rows.length === 0 && section.emptyLine !== undefined) {
      lines.push(section.emptyLine);
      continue;
    }
    for (const row of section.rows) {
      lines.push(...formatSummaryRow(row, widths));
    }
    if (section.overflowLine !== undefined) {
      lines.push(section.overflowLine);
    }
  }
  return lines;
}

const MARKER_COLORS: Readonly<Record<string, string>> = {
  '·': ANSI_DIM,
  '✓': ANSI_GREEN,
  '◇': ANSI_YELLOW,
  '⊘': ANSI_YELLOW,
};

export function colorCheckStatsLine(line: string): string {
  const match = LINE_PREFIX_PATTERN.exec(line);
  if (match === null) return line;
  const indent = match[1] ?? '';
  const marker = match[2] ?? '';
  const body = line.slice(match[0].length);
  const gapIndex = body.indexOf('  ');
  const name = gapIndex === -1 ? body : body.slice(0, gapIndex);
  const rest = gapIndex === -1 ? '' : body.slice(gapIndex);
  const coloredRest =
    marker === '·'
      ? colorText(ANSI_DIM, rest)
      : rest.replaceAll(ISSUE_TOKEN_PATTERN, (token) =>
          colorText(ANSI_RED, token),
        );
  return `${indent}${colorText(MARKER_COLORS[marker] ?? ANSI_RED, `${marker} ${name}`)}${coloredRest}`;
}

export function formatTaskStatsLines(
  options: TaskRowOptions & {
    daemonBacked?: boolean;
    issues: readonly LiminaCheckIssue[];
    run: LiminaCheckRunSummary | undefined;
  },
): string[] {
  if (options.run === undefined || options.run.tasks.length === 0) {
    return ['Checks:', '  (not recorded)'];
  }
  const preparation = createPreparationTaskStats(options.run, options.issues);
  const checks = createTaskExecutionStats(options.run, options.issues);
  const checkTasks = checks.tasks;
  const visibleCheckTasks = options.verbose
    ? checkTasks
    : checkTasks.slice(0, TASK_DISPLAY_LIMIT);
  const hasPassedGraphRoutes = hasPassedGraphRoutesCheck(checkTasks);
  const hasFailedPreparation = preparation.tasks.some(
    (task) => task.state === 'failed',
  );
  const isHideDaemonPreparation =
    options.daemonBacked === true && !options.verbose;

  const sections: SummarySection[] = [];
  if (
    preparation.tasks.length > 0 &&
    (!isHideDaemonPreparation || hasFailedPreparation)
  ) {
    sections.push({
      heading: sectionHeading('Preparation:', preparation.durationMs),
      rows: preparation.tasks.flatMap((task) =>
        buildTaskRows(task, options, hasPassedGraphRoutes),
      ),
    });
  }

  const remaining = checkTasks.length - visibleCheckTasks.length;
  sections.push({
    emptyLine: '  (no checks reached)',
    heading: sectionHeading('Checks:', checks.durationMs),
    overflowLine: remaining > 0 ? `  ... ${remaining} more tasks` : undefined,
    rows: visibleCheckTasks.flatMap((task) =>
      buildTaskRows(task, options, hasPassedGraphRoutes),
    ),
  });

  if (
    !isHideDaemonPreparation &&
    options.run.cachePublishDurationMs !== undefined
  ) {
    sections.push({
      heading: sectionHeading('Finalize:', options.run.cachePublishDurationMs),
      rows: [
        {
          duration: formatDuration(options.run.cachePublishDurationMs),
          label: '✓ publish analysis cache',
        },
      ],
    });
  }

  return renderSections(sections);
}
