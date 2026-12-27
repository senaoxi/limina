import { plural } from '#utils/reporting';
import type {
  LiminaCheckRunDaemonSummary,
  LiminaCheckTaskDaemonSummary,
} from '../snapshot';
import { formatDuration } from './run-metadata';

const BYTES_PER_KB = 1024;
const BYTES_PER_MB = 1024 * 1024;
const MIN_OVERVIEW_QUEUE_MS = 10;

function trimTrailingDotZero(value: string): string {
  return value.endsWith('.0') ? value.slice(0, -2) : value;
}

export function formatByteSize(bytes: number): string {
  const safeBytes = Math.max(0, Math.round(bytes));
  if (safeBytes < BYTES_PER_KB) return `${safeBytes} B`;
  if (safeBytes < BYTES_PER_MB) {
    const kilobytes = safeBytes / BYTES_PER_KB;
    const formatted =
      kilobytes < 10
        ? trimTrailingDotZero(kilobytes.toFixed(1))
        : String(Math.round(kilobytes));
    return `${formatted} KB`;
  }
  return `${trimTrailingDotZero((safeBytes / BYTES_PER_MB).toFixed(1))} MB`;
}

function formatScopeDetail(daemon: LiminaCheckRunDaemonSummary): string[] {
  const details: string[] = [];
  if (daemon.totalProjects !== undefined && daemon.totalProjects > 0) {
    if (
      daemon.analysisMode === 'cold' ||
      daemon.rebuiltProjects === undefined
    ) {
      details.push(
        `${daemon.totalProjects} ${plural(daemon.totalProjects, 'project', 'projects')}`,
      );
    } else {
      details.push(
        `${daemon.rebuiltProjects}/${daemon.totalProjects} ${plural(daemon.totalProjects, 'project', 'projects')}`,
      );
    }
  }
  if (daemon.changedFiles !== undefined && daemon.changedFiles > 0) {
    details.push(
      `${daemon.changedFiles} ${plural(daemon.changedFiles, 'file', 'files')}`,
    );
  }
  return details;
}

function formatAnalysisSegment(daemon: LiminaCheckRunDaemonSummary): string {
  const duration = formatDuration(daemon.analysisDurationMs);
  const scope = formatScopeDetail(daemon);
  const scopeSuffix = scope.length === 0 ? '' : ` (${scope.join(', ')})`;
  switch (daemon.analysisMode) {
    case 'cold': {
      return `init ${duration}${scopeSuffix}`;
    }
    case 'incremental': {
      return `incremental ${duration}${scopeSuffix}`;
    }
    case 'prewarm': {
      const inner = [`bg ${duration}`, ...scope].join(', ');
      return `prewarm hit (${inner})`;
    }
    default: {
      return `warm hit (${duration})`;
    }
  }
}

export function formatDaemonHeaderLines(
  daemon: LiminaCheckRunDaemonSummary | undefined,
  isVerbose: boolean,
): string[] {
  if (daemon === undefined) return [];
  const overviewParts: string[] = [];
  if (daemon.spawned) {
    overviewParts.push(
      daemon.spawnDurationMs === undefined
        ? 'started'
        : `started (${formatDuration(daemon.spawnDurationMs)})`,
    );
  }
  overviewParts.push(formatAnalysisSegment(daemon));
  if (daemon.queueDurationMs >= MIN_OVERVIEW_QUEUE_MS) {
    overviewParts.push(`queue ${formatDuration(daemon.queueDurationMs)}`);
  }
  overviewParts.push(
    `IPC ${formatDuration(daemon.ipcDurationMs)} (${daemon.ipcCalls} ${plural(daemon.ipcCalls, 'call', 'calls')}, ${formatByteSize(daemon.ipcBytes)})`,
  );

  const lines = [`Daemon: ${overviewParts.join(' · ')}`];
  if (!isVerbose) return lines;

  const lifecycleParts: string[] = [];
  if (daemon.spawned && daemon.spawnDurationMs !== undefined) {
    lifecycleParts.push(`spawn ${formatDuration(daemon.spawnDurationMs)}`);
  }
  lifecycleParts.push(
    `connect ${formatDuration(daemon.connectDurationMs)}`,
    `queue ${formatDuration(daemon.queueDurationMs)}`,
    `bind ${formatDuration(daemon.bindDurationMs)}`,
  );
  if (daemon.consumerPrepareDurationMs !== undefined) {
    lifecycleParts.push(
      `consumer ${formatDuration(daemon.consumerPrepareDurationMs)}`,
    );
  }
  const wireMs = Math.max(0, daemon.ipcDurationMs - daemon.ipcCodecDurationMs);
  lines.push(
    `  lifecycle: ${lifecycleParts.join(' · ')}`,
    `  transport: work ${formatDuration(daemon.workDurationMs)} · ipc ${formatDuration(daemon.ipcDurationMs)} (codec ${formatDuration(daemon.ipcCodecDurationMs)}, wire ${formatDuration(wireMs)}) · ${daemon.ipcCalls} ${plural(daemon.ipcCalls, 'call', 'calls')} · ${formatByteSize(daemon.ipcBytes)}`,
  );
  return lines;
}

export function formatTaskDaemonLine(
  daemon: LiminaCheckTaskDaemonSummary,
): string {
  const parts = [
    `work ${formatDuration(daemon.workDurationMs)}`,
    `ipc ${formatDuration(daemon.ipcDurationMs)} (codec ${formatDuration(daemon.codecDurationMs)})`,
    `${daemon.calls} ${plural(daemon.calls, 'call', 'calls')}`,
    formatByteSize(daemon.bytes),
  ];
  if (daemon.totalRules !== undefined && daemon.totalRules > 0) {
    parts.push(`${daemon.cachedRules ?? 0}/${daemon.totalRules} rules cached`);
  }
  return `  · daemon: ${parts.join(' · ')}`;
}
