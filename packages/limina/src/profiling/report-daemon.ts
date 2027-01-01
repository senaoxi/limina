import {
  type BoundedList,
  type ClientGovernanceDomainProfile,
  type ClientGovernanceRuleProfile,
  type ConfigEvidence,
  type ConfigFilePreparationSummary,
  type DaemonGovernanceProfile,
  type DaemonGovernanceReportView,
  type FilePreparationEntry,
  type GovernanceDataStructureProfile,
  type GovernanceDomainName,
  MAX_FILE_PREPARATION_TOP_ITEMS,
  MAX_PROFILE_CAPTURED_ITEMS,
  type RpcAggregate,
} from '../application/analysis/daemon-governance-profile';
import type { AnalysisProfile } from '../application/analysis/observability';
import { intervalUnionUs } from '../application/analysis/observability-summary';
import type { Interval } from '../application/analysis/observability-types';
import {
  type FlowRenderFlowLine,
  formatElapsedTime,
} from '../flow/render-model';
import { describeFailedStages, failedStages } from './report-failures';

export type ProfileLine = Pick<
  FlowRenderFlowLine,
  'status' | 'message' | 'depth'
>;

const UNKNOWN = '—';
const DEFAULT_LIST_LIMIT = 10;
const DEFAULT_LIVE_PARSE_LIMIT = 5;
const TOP_SLOWEST_FILE_PREPARATIONS = MAX_FILE_PREPARATION_TOP_ITEMS;

const DOMAIN_ORDER: readonly GovernanceDomainName[] = [
  'graph',
  'proof',
  'source',
];

const DOMAIN_TITLE: Record<GovernanceDomainName, string> = {
  graph: 'Graph',
  proof: 'Proof',
  source: 'Source',
};

const DOMAIN_CHECK_TITLE: Record<GovernanceDomainName, string> = {
  graph: 'Graph check',
  proof: 'Proof check',
  source: 'Source check',
};

function info(message: string, depth = 0): ProfileLine {
  return { status: 'info', message, depth };
}

function duration(us: number | null): string {
  if (us === null) return 'unavailable';
  if (us < 1000) return us === 0 ? '0ms' : `${us}µs`;
  return formatElapsedTime(us / 1000);
}

function formatMs(ms: number): string {
  return formatElapsedTime(ms);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(1)} KB`
    : `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function plural(count: number, singular: string, pluralForm: string): string {
  return count === 1 ? singular : pluralForm;
}

function formatCalls(calls: number): string {
  return `${calls} ${plural(calls, 'call', 'calls')}`;
}

function formatRpcSummary(rpc: RpcAggregate, callDetail?: string): string {
  const callsText =
    callDetail === undefined
      ? formatCalls(rpc.calls)
      : `${formatCalls(rpc.calls)}: ${callDetail}`;
  return `RPC ${duration(rpc.rpcWallUs)} (server ${duration(rpc.serverWorkUs)}, est. IPC/overhead ${duration(rpc.estimatedOverheadUs)} · ${formatBytes(rpc.bytes)}, ${callsText})`;
}

function pushBoundedList<T>(
  rows: ProfileLine[],
  list: BoundedList<T>,
  depth: number,
  isVerbose: boolean,
  formatItem: (item: T) => string,
  defaultLimit: number = DEFAULT_LIST_LIMIT,
): void {
  const limit = isVerbose ? list.items.length : defaultLimit;
  const visible = list.items.slice(0, limit);
  for (const item of visible) rows.push(info(formatItem(item), depth));
  const hiddenCount = list.total - visible.length;
  if (hiddenCount <= 0) return;
  if (isVerbose) {
    if (list.omitted > 0) {
      rows.push(
        info(
          `+${list.omitted} omitted (${MAX_PROFILE_CAPTURED_ITEMS}-item capture limit)`,
          depth,
        ),
      );
    }
    return;
  }
  if (list.omitted > 0) {
    rows.push(
      info(
        `+${hiddenCount} more (${list.omitted} omitted by ${MAX_PROFILE_CAPTURED_ITEMS}-item capture limit; use --verbose to show all ${list.items.length} retained)`,
        depth,
      ),
    );
  } else {
    rows.push(
      info(
        `+${hiddenCount} more (use --verbose to show all ${list.total})`,
        depth,
      ),
    );
  }
}

export function incrementalTraceLines(profile: AnalysisProfile): ProfileLine[] {
  if (!profile.incremental) return [];
  const rows: ProfileLine[] = [];
  const { daemon, local, daemonStatus } = profile.incremental;
  const omitted = local.omitted + (daemon?.omitted ?? 0);
  const events = daemon?.events;
  const consumed = events?.findLast(
    (row) => row.event.kind === 'batch-consumed',
  )?.event;
  const producer =
    consumed?.kind === 'batch-consumed' ? consumed.producer : undefined;
  const observed = events?.filter(
    (row) => row.event.kind === 'batch-end',
  ).length;
  const decisions = events?.flatMap(({ event }) =>
    event.kind === 'memo' ? [event] : [],
  );
  const skipped = decisions?.filter((memo) => memo.decision === 'skip').length;
  rows.push(
    info(
      daemon
        ? `Incremental trace · ${observed} batch attempts${consumed ? ` · producer ${producer ?? 'unobserved'}` : ''} · ${skipped}/${decisions?.length} Memo decisions skipped`
        : `Incremental trace · ${local.events.length} local events · Daemon ${daemonStatus}`,
      1,
    ),
  );
  if (omitted || daemonStatus === 'missing') {
    rows.push({
      status: 'warn',
      depth: 1,
      message:
        'Incomplete incremental trace. Do not use this report as a regression baseline.',
    });
  }
  return rows;
}

const CLI_PHASE_BY_OP: Readonly<Record<string, string>> = {
  'cli.check-load': 'module & check load',
  'cli.config-load': 'config',
  'check.publish-attempt': 'snapshot write',
  'check.write-snapshots': 'snapshot write',
  'cli.summary': 'summary',
  'cli.dispose': 'dispose',
};

function collectCliPhases(
  profile: AnalysisProfile,
  isVerbose: boolean,
): string[] {
  const buckets = new Map<string, Interval[]>([
    ['module & check load', []],
    ['config', []],
    ['snapshot write', []],
    ['summary', []],
    ['dispose', []],
  ]);
  for (const item of profile.work) {
    if (item.time === undefined) continue;
    const bucket = CLI_PHASE_BY_OP[item.op];
    if (bucket !== undefined) buckets.get(bucket)!.push(item.time);
  }
  const parts: string[] = [];
  for (const [label, intervals] of buckets) {
    if (intervals.length === 0) continue;
    const us = intervalUnionUs(intervals);
    if (label === 'dispose' && !isVerbose && us < 1000) continue;
    parts.push(`${label} ${duration(us)}`);
  }
  return parts;
}

function collectScheduledTasks(
  profile: AnalysisProfile,
  isVerbose: boolean,
): string[] {
  if (profile.tasks.length === 0) return [];
  const taskIntervals = new Map<string, Interval[]>();
  for (const item of profile.work) {
    if (item.time === undefined || item.scope[0] !== 'task') continue;
    const list = taskIntervals.get(item.scope[1]) ?? [];
    list.push(item.time);
    taskIntervals.set(item.scope[1], list);
  }
  const parts: string[] = [];
  for (const task of profile.tasks) {
    const intervals = taskIntervals.get(task.id) ?? [];
    const wallUs =
      task.runnerUs ??
      (intervals.length > 0 ? intervalUnionUs(intervals) : undefined);
    const label = task.name ?? task.id;
    const waitText =
      task.readyQueueUs !== undefined &&
      (isVerbose ? task.readyQueueUs > 0 : task.readyQueueUs >= 5000)
        ? ` (ready-queue wait ${duration(task.readyQueueUs)})`
        : '';
    parts.push(
      wallUs === undefined
        ? `${label}${waitText}`
        : `${label} ${duration(wallUs)}${waitText}`,
    );
  }
  return parts;
}

function renderLeaseLine(view: DaemonGovernanceReportView): string {
  const { daemonProfile, runTelemetry } = view;
  const parts: string[] = [];
  if (daemonProfile !== undefined) {
    const { batch } = daemonProfile;
    const qualifiers: string[] = [];
    if (batch.batchAnalysisRequested) {
      qualifiers.push(
        batch.batchConsumed
          ? 'batch requested & consumed'
          : 'batch requested, not consumed',
      );
    } else {
      qualifiers.push('batch analysis not requested');
    }
    if (!batch.cacheEnabled) qualifiers.push('cache disabled');
    if (batch.forced) qualifiers.push('forced');
    if (batch.reset) qualifiers.push('config reset');
    if (batch.deferredFailure !== undefined) {
      qualifiers.push('deferred batch failure');
    }
    if (
      batch.priorBackground.kind !== 'none' &&
      batch.foreground.batchesRun > 0
    ) {
      qualifiers.push('prior background prewarm also present');
    }
    parts.push(
      `bind ${batch.bindMode ?? 'connected'} (${qualifiers.join(' · ')})`,
    );
    if (batch.foreground.batchesRun > 0) {
      parts.push(`foreground batch ${duration(batch.foreground.durationUs)}`);
    }
  } else if (runTelemetry === undefined) {
    parts.push('connected');
  } else {
    parts.push(`bind ${runTelemetry.run.analysisMode}`);
  }
  if (runTelemetry !== undefined) {
    const { run } = runTelemetry;
    if (run.spawned && run.spawnDurationMs !== undefined) {
      parts.push(`spawn ${formatMs(run.spawnDurationMs)}`);
    }
    parts.push(
      `connect ${formatMs(run.connectDurationMs)}`,
      `queue ${formatMs(run.queueDurationMs)}`,
      `bind ${formatMs(run.bindDurationMs)}`,
      `all-command RPC ${formatCalls(run.ipcCalls)}, ${formatBytes(run.ipcBytes)} (work ${formatMs(run.workDurationMs)}, est. IPC/overhead ${formatMs(run.ipcDurationMs)}; incl. prepare/materialize/checker)`,
    );
  }
  return `Daemon lease: ${parts.join(' · ')}`;
}

function renderSubscriptionsSection(
  view: DaemonGovernanceReportView,
  isVerbose: boolean,
): ProfileLine[] {
  const rows: ProfileLine[] = [];
  const { capabilities, coreProducts, byDomain } = view.subscriptions;
  rows.push(
    info(
      `Core facts (from SubscriptionPlan): ${coreProducts.length > 0 ? coreProducts.join(', ') : 'none'}`,
      1,
    ),
  );
  if (isVerbose && capabilities.length > 0) {
    rows.push(info(`Capabilities: ${capabilities.join(', ')}`, 1));
  }
  let hasDomainSubscriptions = false;
  for (const domain of DOMAIN_ORDER) {
    const kinds = byDomain[domain];
    if (kinds === undefined || kinds.length === 0) continue;
    hasDomainSubscriptions = true;
    rows.push(info(`${DOMAIN_TITLE[domain]}: ${kinds.join(', ')}`, 1));
  }
  if (!hasDomainSubscriptions) {
    const suffix = capabilities.includes('graph:prepare')
      ? ' (graph preparation only)'
      : capabilities.includes('dependency-graph')
        ? ' (dependency graph export only)'
        : '';
    rows.push(info(`Governance rule projections: none${suffix}`, 1));
  }
  return rows;
}

function renderPriorBackground(
  rows: ProfileLine[],
  prior: DaemonGovernanceProfile['batch']['priorBackground'],
  isBatchConsumed: boolean,
  isVerbose: boolean,
): void {
  if (prior.kind === 'none') return;
  const suffix = isBatchConsumed ? '' : ' (not consumed by this command)';
  if (prior.kind === 'unobserved') {
    const hints: string[] = [];
    if (prior.lastBatchFiles !== undefined) {
      const durationSuffix =
        prior.lastBatchDurationMs === undefined
          ? ''
          : ` in ${formatMs(prior.lastBatchDurationMs)}`;
      hints.push(
        `last prewarm batch touched ${prior.lastBatchFiles} ${plural(prior.lastBatchFiles, 'file', 'files')}${durationSuffix}`,
      );
    } else if (prior.lastBatchDurationMs !== undefined) {
      hints.push(
        `last prewarm batch took ${formatMs(prior.lastBatchDurationMs)}`,
      );
    }
    const detail = hints.length > 0 ? `; ${hints.join(', ')}` : '';
    rows.push(
      info(
        `Prior background prewarm${suffix}: unobserved (incomplete trace history${detail}; keep --trace-incremental enabled across commands)`,
        1,
      ),
    );
    return;
  }
  const counts = [
    `${prior.batches} ${plural(prior.batches, 'batch', 'batches')}`,
    `${prior.files.total} ${plural(prior.files.total, 'file', 'files')}`,
    ...(prior.directories.total > 0
      ? [
          `${prior.directories.total} ${plural(prior.directories.total, 'directory', 'directories')}`,
        ]
      : []),
    ...(prior.overflow ? ['watcher overflow'] : []),
    `${duration(prior.durationUs)} background, outside CLI wall`,
  ];
  const hasItems = prior.files.total > 0 || prior.directories.total > 0;
  rows.push(
    info(
      `Prior background prewarm${suffix} (observed in trace · ${counts.join(' · ')})${hasItems ? ':' : ''}`,
      1,
    ),
  );
  pushBoundedList(rows, prior.files, 2, isVerbose, (file) => file);
  if (prior.directories.total > 0) {
    pushBoundedList(
      rows,
      prior.directories,
      2,
      isVerbose,
      (directory) => `dir: ${directory}`,
    );
  }
}

function renderForegroundBatch(
  rows: ProfileLine[],
  foreground: DaemonGovernanceProfile['batch']['foreground'],
  isVerbose: boolean,
): void {
  if (foreground.batchesRun === 0) return;
  const label = foreground.isBaseline
    ? 'Foreground baseline batch'
    : 'Foreground batch';
  const details = [
    `${foreground.batchesRun} ${plural(foreground.batchesRun, 'batch', 'batches')}`,
    `${foreground.files.total} ${plural(foreground.files.total, 'file', 'files')}`,
    ...(foreground.directories.total > 0
      ? [
          `${foreground.directories.total} ${plural(foreground.directories.total, 'directory', 'directories')}`,
        ]
      : []),
    ...(foreground.overflow ? ['watcher overflow'] : []),
    ...(foreground.contentOnly && foreground.files.total > 0
      ? ['content-only']
      : []),
    duration(foreground.durationUs),
  ];
  const hasItems =
    foreground.files.total > 0 || foreground.directories.total > 0;
  rows.push(info(`${label} (${details.join(' · ')})${hasItems ? ':' : ''}`, 1));
  pushBoundedList(rows, foreground.files, 2, isVerbose, (file) => file);
  if (foreground.directories.total > 0) {
    pushBoundedList(
      rows,
      foreground.directories,
      2,
      isVerbose,
      (directory) => `dir: ${directory}`,
    );
  }
}

function renderChangesSection(
  view: DaemonGovernanceReportView,
  isVerbose: boolean,
): ProfileLine[] {
  const rows: ProfileLine[] = [info('1. Regions & changed files', 0)];
  const daemonProfile = view.daemonProfile;
  if (daemonProfile === undefined) {
    rows.push(
      info('Unavailable (daemon closing profile summary not received)', 1),
    );
    return rows;
  }
  const { batch } = daemonProfile;
  const regions = daemonProfile.sourceConfigs.regions;
  if (regions) {
    const {
      currentFiles,
      previousFiles,
      currentConfigs,
      previousConfigs,
      changes,
    } = regions;
    const isBaseline =
      previousFiles === undefined || previousConfigs === undefined;
    const status = isBaseline
      ? 'initial'
      : currentConfigs !== previousConfigs || changes.total > 0
        ? 'changed'
        : 'unchanged';
    const files =
      isBaseline || previousFiles === currentFiles
        ? String(currentFiles)
        : `${previousFiles} → ${currentFiles}`;
    const projects =
      isBaseline || previousConfigs === currentConfigs
        ? String(currentConfigs)
        : `${previousConfigs} → ${currentConfigs}`;
    rows.push(
      info(
        `Region membership · ${status} · ${projects} projects · ${files} files`,
        1,
      ),
    );
    pushBoundedList(
      rows,
      changes,
      2,
      isVerbose || !isBaseline,
      (item) => `${item.file} · ${item.action}`,
    );
  }
  if (batch.deferredFailure !== undefined) {
    rows.push({
      status: 'warn',
      depth: 1,
      message: `Deferred batch failure: ${batch.deferredFailure}`,
    });
  }
  if (!batch.batchAnalysisRequested) {
    rows.push(
      info(
        batch.reset
          ? `Config reset (batch analysis not requested for this command; foreground batches: ${batch.foreground.batchesRun})`
          : 'Batch change journal not evaluated (batch analysis not requested for this command; see direct config parses & data structures below)',
        1,
      ),
    );
    renderPriorBackground(rows, batch.priorBackground, false, isVerbose);
    renderForegroundBatch(rows, batch.foreground, isVerbose);
    return rows;
  }
  if (
    batch.batchConsumed &&
    batch.cacheEnabled &&
    batch.deferredFailure === undefined &&
    batch.priorBackground.kind === 'none' &&
    batch.foreground.batchesRun === 0 &&
    !batch.reset
  ) {
    rows.push(
      info(
        'Region membership · unchanged · 0 pending journal changes at bind (reused active daemon snapshot)',
        1,
      ),
    );
    return rows;
  }
  if (!batch.cacheEnabled) {
    rows.push(
      info(
        'Analysis cache disabled (change journal not reused across commands)',
        1,
      ),
    );
  }
  if (batch.reset && batch.foreground.batchesRun === 0) {
    rows.push(info('Config reset (0 foreground batches run)', 1));
  }
  if (!batch.batchConsumed && batch.deferredFailure === undefined) {
    rows.push(
      info(
        'Batch analysis was requested but batch consumer did not activate',
        1,
      ),
    );
  }
  renderPriorBackground(
    rows,
    batch.priorBackground,
    batch.batchConsumed,
    isVerbose,
  );
  renderForegroundBatch(rows, batch.foreground, isVerbose);
  return rows;
}

function compareFilePreparationSlowest(
  left: FilePreparationEntry,
  right: FilePreparationEntry,
): number {
  return (
    right.durationUs - left.durationUs ||
    (left.file < right.file ? -1 : left.file > right.file ? 1 : 0) ||
    (left.phase < right.phase ? -1 : left.phase > right.phase ? 1 : 0)
  );
}

function formatFilePreparationCounts(
  total: number,
  cached: number,
  missed: number,
  totalDurationUs: number,
): string {
  const breakdown =
    cached > 0 && missed > 0
      ? `${cached.toLocaleString('en-US')} hit, ${missed.toLocaleString('en-US')} miss`
      : cached > 0
        ? `${cached.toLocaleString('en-US')} hit`
        : `${missed.toLocaleString('en-US')} miss`;
  return `${total.toLocaleString('en-US')} prepared (${breakdown} · ${duration(totalDurationUs)})`;
}

function formatFilePreparationRow(item: FilePreparationEntry): string {
  return `${item.file} · ${item.phase} dependency preparation · ${item.cached ? 'cache hit' : 'cache miss'} · ${duration(item.durationUs)}`;
}

function collectFilePreparationsByConfig(
  sourceConfigs: DaemonGovernanceProfile['sourceConfigs'],
): Map<string, ConfigFilePreparationSummary> {
  const byConfig = new Map<string, ConfigFilePreparationSummary>();
  const recorded = sourceConfigs.filePreparations?.items ?? [];
  for (const summary of recorded) {
    byConfig.set(summary.config, summary);
  }
  const legacyByConfig = new Map<string, FilePreparationEntry[]>();
  const evidenceItems = sourceConfigs.evidence?.items ?? [];
  for (const item of evidenceItems) {
    if (item.kind !== 'preparation' || byConfig.has(item.config)) continue;
    const entries = legacyByConfig.get(item.config) ?? [];
    entries.push({
      file: item.file,
      phase: item.phase,
      cached: item.cached,
      durationUs: item.durationUs,
    });
    legacyByConfig.set(item.config, entries);
  }
  for (const [config, entries] of legacyByConfig) {
    let cached = 0;
    let missed = 0;
    let totalDurationUs = 0;
    for (const entry of entries) {
      if (entry.cached) cached += 1;
      else missed += 1;
      totalDurationUs += entry.durationUs;
    }
    const sorted = [...entries].sort(compareFilePreparationSlowest);
    byConfig.set(config, {
      config,
      total: entries.length,
      cached,
      missed,
      totalDurationUs,
      topSlowest: sorted.slice(0, TOP_SLOWEST_FILE_PREPARATIONS),
    });
  }
  return byConfig;
}

function pushConfigFilePreparations(
  rows: ProfileLine[],
  summary: ConfigFilePreparationSummary,
  depth: number,
): void {
  const top = [...summary.topSlowest]
    .sort(compareFilePreparationSlowest)
    .slice(0, TOP_SLOWEST_FILE_PREPARATIONS);
  for (const item of top) {
    rows.push(info(formatFilePreparationRow(item), depth));
  }
  const remaining = summary.total - top.length;
  if (remaining > 0) {
    rows.push(
      info(
        `+${remaining.toLocaleString('en-US')} more · ${formatFilePreparationCounts(summary.total, summary.cached, summary.missed, summary.totalDurationUs)}`,
        depth,
      ),
    );
  } else if (summary.total > 1) {
    rows.push(
      info(
        `Total: ${formatFilePreparationCounts(summary.total, summary.cached, summary.missed, summary.totalDurationUs)}`,
        depth,
      ),
    );
  }
}

function pushConsolidatedFilePreparations(
  rows: ProfileLine[],
  summaries: readonly ConfigFilePreparationSummary[],
  omittedConfigs: number,
): void {
  if (summaries.length === 0) return;
  let total = 0;
  let cached = 0;
  let missed = 0;
  let totalDurationUs = 0;
  const candidates: FilePreparationEntry[] = [];
  for (const summary of summaries) {
    total += summary.total;
    cached += summary.cached;
    missed += summary.missed;
    totalDurationUs += summary.totalDurationUs;
    candidates.push(...summary.topSlowest);
  }
  candidates.sort(compareFilePreparationSlowest);
  const top = candidates.slice(0, TOP_SLOWEST_FILE_PREPARATIONS);
  const configCount = summaries.length + omittedConfigs;
  const topNote = total > top.length ? `; top ${top.length} slowest` : '';
  rows.push(
    info(
      `File dependency preparations: ${formatFilePreparationCounts(total, cached, missed, totalDurationUs)} across ${configCount} ${plural(configCount, 'config', 'configs')}${topNote}`,
      1,
    ),
  );
  for (const item of top) {
    rows.push(info(formatFilePreparationRow(item), 2));
  }
  const remaining = total - top.length;
  if (remaining > 0) {
    rows.push(
      info(
        `+${remaining.toLocaleString('en-US')} more (${total.toLocaleString('en-US')} total prepared)`,
        2,
      ),
    );
  }
}

function renderSourceConfigsSection(
  view: DaemonGovernanceReportView,
  isVerbose: boolean,
): ProfileLine[] {
  const rows: ProfileLine[] = [
    info('2. Source config parsing & semantic work', 0),
  ];
  const daemonProfile = view.daemonProfile;
  if (daemonProfile === undefined) {
    rows.push(
      info('Unavailable (daemon closing profile summary not received)', 1),
    );
    return rows;
  }
  const { sourceConfigs, batch } = daemonProfile;
  const { liveParses, liveParseTotalUs, projectionHits, batchProjects } =
    sourceConfigs;
  const shouldShowAll = isVerbose || !batch.foreground.isBaseline;
  const resolutions = new Map(
    sourceConfigs.resolutions?.items.map((entry) => [entry.config, entry]),
  );
  const triggersByConfig = Map.groupBy(
    (sourceConfigs.evidence?.items ?? []).filter(
      (entry): entry is Extract<ConfigEvidence, { kind: 'trigger' }> =>
        entry.kind === 'trigger',
    ),
    (entry) => entry.config,
  );
  const filePreparationsByConfig =
    collectFilePreparationsByConfig(sourceConfigs);
  const sharedWorkConfigs = new Set(
    sourceConfigs.sharedWork.flatMap((shared) => shared.configs.items),
  );
  const renderedPreparationConfigs = new Set<string>();
  const pushTriggers = (config: string) => {
    const triggers = triggersByConfig.get(config) ?? [];
    for (const item of triggers) {
      rows.push(info(`Trigger · ${item.reason} · ${item.file}`, 3));
    }
  };
  const details = (config: string) => {
    pushTriggers(config);
    const preparation = filePreparationsByConfig.get(config);
    if (preparation === undefined) return;
    renderedPreparationConfigs.add(config);
    pushConfigFilePreparations(rows, preparation, 3);
  };
  const projectionNote =
    projectionHits > 0
      ? ` (${projectionHits} config ${plural(projectionHits, 'projection', 'projections')} reused)`
      : '';
  if (liveParses.total === 0) {
    rows.push(info(`Live config parses: 0${projectionNote}`, 1));
  } else {
    rows.push(
      info(
        `Live config parses: ${liveParses.total} ${plural(liveParses.total, 'config', 'configs')} · ${duration(liveParseTotalUs)}${projectionNote}`,
        1,
      ),
    );
    pushBoundedList(
      rows,
      liveParses,
      2,
      isVerbose,
      (entry) => {
        const outcome =
          entry.failed === 0
            ? entry.parses > 1
              ? `parsed (${entry.parses}×)`
              : 'parsed'
            : entry.failed === entry.parses
              ? entry.parses > 1
                ? `failed (${entry.parses}×)`
                : 'failed'
              : `${entry.parses - entry.failed} parsed, ${entry.failed} failed`;
        const miss = resolutions.get(entry.config)?.miss;
        return `${entry.config} · ${entry.role} · ${outcome} · ${duration(entry.durationUs)}${miss ? ` · config cache miss (${miss})` : ''}`;
      },
      DEFAULT_LIVE_PARSE_LIMIT,
    );
  }

  if (batchProjects.mode === 'reused-snapshot') {
    rows.push(
      info(
        `Batch project work: none in this command (${batchProjects.reusedCount}/${batchProjects.totalProjects} projects reused from active snapshot)`,
        1,
      ),
    );
  } else if (
    batchProjects.mode === 'batch' ||
    batchProjects.mode === 'unbatched'
  ) {
    const label =
      batchProjects.mode === 'batch'
        ? 'Batch project work'
        : 'Unbatched project work';
    const summary =
      batchProjects.mode === 'batch'
        ? `${batchProjects.affected.total} affected, ${batchProjects.reusedCount} reused / ${batchProjects.totalProjects} total`
        : `${batchProjects.affected.total} ${plural(batchProjects.affected.total, 'config', 'configs')}`;
    rows.push(
      info(
        `${label} (${summary})${batchProjects.affected.total > 0 ? ':' : ''}`,
        1,
      ),
    );
    const affected = batchProjects.affected;
    const visible = shouldShowAll
      ? affected.items
      : affected.items.slice(0, DEFAULT_LIST_LIMIT);
    for (const entry of visible) {
      const resolution = resolutions.get(entry.config);
      const cache = resolution?.miss
        ? 'config cache miss'
        : resolution?.hit
          ? 'config cache hit'
          : entry.action === 'removed'
            ? 'removed'
            : entry.parseUs
              ? 'config parsed'
              : 'no config parse observed';
      const reasons =
        entry.reasons.length > 0 ? ` (${entry.reasons.join(', ')})` : '';
      const work =
        entry.action === 'removed'
          ? ''
          : ` · ${entry.action}${reasons} · ${duration(entry.totalUs)} (parse ${duration(entry.parseUs)} · semantic union ${duration(entry.semanticUs)})`;
      rows.push(info(`${entry.config} · ${cache}${work}`, 2));
      details(entry.config);
    }
    if (visible.length < affected.total)
      rows.push(
        info(
          `+${affected.total - visible.length} affected configs not shown`,
          2,
        ),
      );
  } else if (
    sourceConfigs.sharedWork.length === 0 &&
    sourceConfigs.proofMembership === undefined
  ) {
    rows.push(info('Batch project work: none in this command', 1));
  }

  for (const item of resolutions.values()) {
    if (!item.reused) continue;
    const label = `${item.reused} reused`;
    const cache = item.miss
      ? `config cache miss (${item.miss}) · `
      : item.hit
        ? 'config cache hit · '
        : '';
    const preparation =
      renderedPreparationConfigs.has(item.config) ||
      sharedWorkConfigs.has(item.config)
        ? undefined
        : filePreparationsByConfig.get(item.config);
    const prepSuffix =
      preparation === undefined
        ? ''
        : ` · ${formatFilePreparationCounts(preparation.total, preparation.cached, preparation.missed, preparation.totalDurationUs)}`;
    rows.push(info(`${item.config} · ${cache}${label}${prepSuffix}`, 2));
    pushTriggers(item.config);
  }
  if (sourceConfigs.resolutions?.omitted)
    rows.push(
      info(`+${sourceConfigs.resolutions.omitted} config decisions omitted`, 1),
    );
  if (sourceConfigs.evidence?.omitted)
    rows.push(
      info(`+${sourceConfigs.evidence.omitted} file observations omitted`, 1),
    );

  for (const shared of sourceConfigs.sharedWork) {
    rows.push(
      info(
        `Shared ${shared.kind} delta: ${shared.configs.total} affected ${plural(shared.configs.total, 'config', 'configs')} · ${duration(shared.durationUs)} shared (${shared.totalCount} total, ${shared.reusedCount} reused)`,
        1,
      ),
    );
    for (const config of shared.configs.items) {
      rows.push(
        info(
          `${config} · incremental (${shared.kind} · timing shared above)`,
          2,
        ),
      );
      details(config);
    }
    if (shared.configs.omitted)
      rows.push(info(`+${shared.configs.omitted} affected configs omitted`, 2));
  }

  const remainingPreparations = filePreparationsByConfig
    .values()
    .filter((summary) => !renderedPreparationConfigs.has(summary.config))
    .toArray();
  pushConsolidatedFilePreparations(
    rows,
    remainingPreparations,
    sourceConfigs.filePreparations?.omitted ?? 0,
  );
  if (sourceConfigs.filePreparations?.omitted) {
    rows.push(
      info(
        `+${sourceConfigs.filePreparations.omitted} configs omitted from file preparation summary (${MAX_PROFILE_CAPTURED_ITEMS}-config capture limit)`,
        1,
      ),
    );
  }

  if (sourceConfigs.proofMembership !== undefined) {
    const pm = sourceConfigs.proofMembership;
    const removedFilesText =
      pm.removedFiles > 0 ? `, ${pm.removedFiles} removed` : '';
    rows.push(
      info(
        `Proof membership projection: ${pm.updated.total} updated, ${pm.reusedCount} reused, ${pm.removed.total} removed (${pm.comparedFiles} ${plural(pm.comparedFiles, 'file', 'files')} compared${removedFilesText}) · ${duration(pm.durationUs)}`,
        1,
      ),
    );
    if (pm.updated.total > 0) {
      pushBoundedList(
        rows,
        pm.updated,
        2,
        isVerbose,
        (config) => `updated: ${config}`,
      );
    }
    if (pm.removed.total > 0) {
      pushBoundedList(
        rows,
        pm.removed,
        2,
        isVerbose,
        (config) => `removed: ${config}`,
      );
    }
  }

  if (batch.batchConsumed && batch.priorBackground.kind === 'unobserved') {
    rows.push(info('Prior background prewarm project work: unobserved', 1));
  }

  return rows;
}

function formatDataStructureLine(
  ds: GovernanceDataStructureProfile,
  subscribedAll: ReadonlySet<string>,
): ProfileLine {
  const notes: string[] = [];
  if (
    ds.sliceDiff !== undefined &&
    (ds.execution !== 'reused' || ds.factCollection === undefined)
  ) {
    const diff = ds.sliceDiff;
    const base = `${diff.added} added, ${diff.removed} removed, ${diff.modified} modified / ${diff.total} ${plural(diff.total, 'slice', 'slices')}`;
    const extras: string[] = [base];
    if (ds.directoryVersionAdvanced) extras.push('directory version advanced');
    if (ds.retiredMemos !== undefined && ds.retiredMemos > 0) {
      extras.push(
        `${ds.retiredMemos} retired ${plural(ds.retiredMemos, 'memo', 'memos')}`,
      );
    }
    const unsubscribed =
      ds.subSlices
        ?.filter((sub) => !subscribedAll.has(sub.kind))
        .map((sub) => sub.kind) ?? [];
    const unsubscribedText =
      unsubscribed.length > 0
        ? `; ${unsubscribed.join(', ')} not subscribed`
        : '';
    notes.push(`(${extras.join(' · ')}${unsubscribedText})`);
  } else {
    const extras: string[] = [];
    if (ds.directoryVersionAdvanced) extras.push('directory version advanced');
    if (ds.retiredMemos !== undefined && ds.retiredMemos > 0) {
      extras.push(
        `${ds.retiredMemos} retired ${plural(ds.retiredMemos, 'memo', 'memos')}`,
      );
    }
    if (extras.length > 0) notes.push(`(${extras.join(' · ')})`);
  }

  if (ds.factCollection !== undefined) {
    const fc = ds.factCollection;
    notes.push(
      `(${fc.collected} collected, ${fc.relocated} relocated, ${fc.reused} reused / ${fc.total} projects; ${fc.adopted} adopted, ${fc.visited} visited, ${fc.affected} affected; validate ${duration(fc.validationUs)}, collect ${duration(fc.collectionUs)})`,
    );
  }

  const segments: string[] = [
    ds.kind,
    notes.length > 0 ? `${ds.status} ${notes.join(' ')}` : ds.status,
  ];
  if (ds.sharedCheckpointUs !== undefined) {
    segments.push(
      `${duration(ds.sharedCheckpointUs)} shared with source-checkpoint`,
    );
    if (ds.durationUs > 0) segments.push(`read ${duration(ds.durationUs)}`);
  } else if (ds.execution !== 'reused' || ds.durationUs > 0) {
    segments.push(duration(ds.durationUs));
  }
  if (ds.knipSelection !== undefined) {
    const ks = ds.knipSelection;
    segments.push(
      `knip selection: ${ks.pending} pending, ${ks.reused} reused / ${ks.total} targets (${duration(ks.durationUs)})`,
    );
  }
  if (ds.failureReason !== undefined) {
    segments.push(`reason: ${ds.failureReason}`);
  }
  return {
    status: ds.status === 'failed' ? 'fail' : 'info',
    depth: 1,
    message: segments.join(' · '),
  };
}

function renderDataStructuresSection(
  view: DaemonGovernanceReportView,
  isVerbose: boolean,
): ProfileLine[] {
  const rows: ProfileLine[] = [
    info('3. Governance data structures', 0),
    ...renderSubscriptionsSection(view, isVerbose),
  ];
  const daemonProfile = view.daemonProfile;
  if (daemonProfile === undefined) {
    rows.push(
      info('Unavailable (daemon closing profile summary not received)', 1),
    );
    return rows;
  }
  if (daemonProfile.dataStructures.length === 0) {
    rows.push(info('None accessed in this command', 1));
    return rows;
  }
  const subscribedAll = new Set<string>();
  const subscribedDomainLists = Object.values(view.subscriptions.byDomain);
  for (const kinds of subscribedDomainLists) {
    if (kinds === undefined) continue;
    for (const kind of kinds) subscribedAll.add(kind);
  }
  const accounted = new Set<string>();
  for (const ds of daemonProfile.dataStructures) {
    accounted.add(ds.kind);
    const slices = ds.subSlices ?? [];
    for (const sub of slices) accounted.add(sub.kind);
    rows.push(formatDataStructureLine(ds, subscribedAll));
    if (
      (isVerbose || !daemonProfile.batch.foreground.isBaseline) &&
      ds.subSlices?.length
    ) {
      for (const sub of ds.subSlices) {
        const subNote = subscribedAll.has(sub.kind) ? '' : ' (not subscribed)';
        const changed = sub.diff.added + sub.diff.removed + sub.diff.modified;
        const status =
          ds.status === 'initial'
            ? 'initial'
            : changed > 0
              ? 'updated'
              : 'unchanged';
        rows.push(
          info(
            `${sub.kind}${subNote} · ${status} · ${duration(ds.durationUs)} shared with ${ds.kind} · ${sub.diff.added} added, ${sub.diff.removed} removed, ${sub.diff.modified} modified, ${sub.diff.retained} retained`,
            2,
          ),
        );
      }
    }
  }
  const manifest = daemonProfile.dataStructures.find(
    (ds) => ds.kind === 'source-projects-manifest',
  );
  const canInherit =
    manifest?.status === 'reused' || manifest?.status === 'unchanged';
  const source = new Set(view.subscriptions.byDomain.source);
  source.delete('source-project-facts');
  source.delete('source-knip-plan');
  for (const kind of subscribedAll) {
    if (accounted.has(kind)) continue;
    rows.push(
      info(
        canInherit && source.has(kind)
          ? `${kind} · ${manifest.status} with source-projects-manifest`
          : `${kind} · no separate version observed`,
        2,
      ),
    );
  }
  return rows;
}

function formatRuleCacheSummary(rule: ClientGovernanceRuleProfile): string {
  if (rule.totalTargets === 0) {
    return rule.fallbackReason === undefined
      ? 'cache: not evaluated'
      : `cache: fallback (${rule.fallbackReason})`;
  }
  const filesSuffix =
    rule.hitFiles !== undefined || rule.dirtyFiles !== undefined
      ? rule.dirtyFiles !== undefined && rule.dirtyFiles > 0
        ? ` · ${rule.hitFiles ?? 0} hit / ${rule.dirtyFiles} dirty files`
        : ` · ${(rule.hitFiles ?? 0).toLocaleString('en-US')} files`
      : '';
  if (rule.daemonSkip === rule.totalTargets) {
    const counts =
      rule.totalTargets > 1
        ? ` (${rule.daemonSkip}/${rule.totalTargets}${filesSuffix})`
        : filesSuffix === ''
          ? ''
          : ` (${filesSuffix.slice(3)})`;
    return `cache: daemon hit${counts}`;
  }
  if (rule.evaluated === 0 && rule.failed === 0 && rule.localReuse > 0) {
    return `cache: local verdict hit (${rule.daemonSkip} daemon + ${rule.localReuse} local / ${rule.totalTargets}${filesSuffix})`;
  }
  if (rule.daemonSkip === 0 && rule.localReuse === 0) {
    const payload = rule.reusedClientPayload ? 'reused client payload · ' : '';
    const failed = rule.failed > 0 ? `, ${rule.failed} failed` : '';
    return `cache: miss (${payload}${rule.evaluated} evaluated${failed}${filesSuffix})`;
  }
  const failed = rule.failed > 0 ? `, ${rule.failed} failed` : '';
  return `cache: partial (${rule.daemonSkip} daemon + ${rule.localReuse} local, ${rule.evaluated} evaluated${failed} / ${rule.totalTargets}${filesSuffix})`;
}

function hasDomainClientEval(domain: ClientGovernanceDomainProfile): boolean {
  return (
    domain.clientEvalUs > 0 ||
    (domain.knip?.enabled === true &&
      (domain.knip.executedPackages > 0 || domain.knip.clientEvalUs > 0)) ||
    domain.rules.some(
      (rule) => rule.localReuse > 0 || rule.evaluated > 0 || rule.failed > 0,
    )
  );
}

function renderClientGovernanceSection(
  view: DaemonGovernanceReportView,
  isVerbose: boolean,
): ProfileLine[] {
  const byDomain = new Map(
    view.domains.map((entry) => [entry.domain, entry] as const),
  );
  const ordered = DOMAIN_ORDER.flatMap((name) => {
    const entry = byDomain.get(name);
    return entry === undefined ? [] : [entry];
  });
  if (ordered.length === 0) {
    return [
      info('4. Governance rules', 0),
      info('No client governance rules executed in this command', 1),
    ];
  }
  const rows: ProfileLine[] = [
    info('4. Governance rules · RPC and local evaluation', 0),
  ];
  for (const domain of ordered) {
    const domainClient = hasDomainClientEval(domain)
      ? duration(domain.clientEvalUs)
      : UNKNOWN;
    rows.push(
      info(
        `${DOMAIN_CHECK_TITLE[domain.domain]} · ${formatRpcSummary(domain.rpc)} · client ${domainClient}`,
        1,
      ),
    );
    for (const read of domain.reads) {
      rows.push(info(`${read.label} · ${formatRpcSummary(read.rpc)}`, 2));
    }
    for (const rule of domain.rules) {
      if (rule.disabled) {
        rows.push(info(`${rule.rule} · disabled`, 2));
        continue;
      }
      const cacheSummary = formatRuleCacheSummary(rule);
      const fallbackSuffix =
        rule.fallbackReason !== undefined && rule.totalTargets > 0
          ? ` · fallback: ${rule.fallbackReason}`
          : '';
      const callDetail =
        rule.receiptCalls > 0
          ? `${rule.requestCalls} req + ${rule.receiptCalls} receipt`
          : undefined;
      const clientText =
        rule.localReuse > 0 || rule.evaluated > 0 || rule.failed > 0
          ? duration(rule.clientEvalUs)
          : UNKNOWN;
      rows.push(
        info(
          `${rule.rule} · ${cacheSummary}${fallbackSuffix} · ${formatRpcSummary(rule.rpc, callDetail)} · client ${clientText}`,
          2,
        ),
      );
      if (
        (isVerbose || !view.daemonProfile?.batch.foreground.isBaseline) &&
        rule.evaluatedTargets !== undefined &&
        rule.evaluatedTargets.total > 0
      ) {
        pushBoundedList(
          rows,
          rule.evaluatedTargets,
          3,
          true,
          (item) =>
            `${item.target} · ${duration(item.durationUs)}${
              item.hitFiles !== undefined || item.dirtyFiles !== undefined
                ? ` (${item.hitFiles ?? 0} hit / ${item.dirtyFiles ?? 0} dirty files)`
                : ''
            }`,
        );
      }
    }
    if (domain.knip !== undefined) {
      const { knip } = domain;
      if (knip.enabled) {
        const failedText =
          knip.failedPackages > 0 ? ` (${knip.failedPackages} failed)` : '';
        const clientText =
          knip.executedPackages > 0 || knip.clientEvalUs > 0
            ? duration(knip.clientEvalUs)
            : UNKNOWN;
        rows.push(
          info(
            `source:knip · packages: ${knip.reusedPackages}/${knip.totalTargets} reused, ${knip.executedPackages} executed${failedText} · ${formatRpcSummary(knip.rpc)} · client ${clientText}`,
            2,
          ),
        );
        if (
          isVerbose &&
          knip.executedDetails !== undefined &&
          knip.executedDetails.total > 0
        ) {
          pushBoundedList(
            rows,
            knip.executedDetails,
            3,
            true,
            (detail) =>
              `${detail.directory} · ${detail.outcome} · ${duration(detail.durationUs)}`,
          );
        }
      } else {
        rows.push(info('source:knip · disabled', 2));
      }
    }
    if (domain.localFallback === undefined) continue;
    const fallbackDuration =
      domain.localFallback.durationUs === undefined
        ? ''
        : ` · ${duration(domain.localFallback.durationUs)}`;
    rows.push({
      status: 'warn',
      depth: 2,
      message: `Local fallback triggered (reason: ${domain.localFallback.reason}${fallbackDuration})`,
    });
  }
  return rows;
}

export function daemonProfileLines(
  profile: AnalysisProfile,
  view: DaemonGovernanceReportView,
  isVerbose: boolean,
  failureDetail: ((work: string) => unknown) | undefined,
): ProfileLine[] {
  const { invocation } = profile;
  const failures = failedStages(profile);
  const runPart =
    invocation.runUs === null
      ? ''
      : ` · ${duration(invocation.runUs)} scheduled run`;
  const rows: ProfileLine[] = [
    {
      status: invocation.result === 'passed' ? 'pass' : 'fail',
      message: `Command (${duration(invocation.commandInvocationUs)} CLI wall time${runPart})`,
      depth: 0,
    },
    info(renderLeaseLine(view), 1),
  ];

  if (view.daemonProfileStatus === 'missing') {
    rows.push({
      status: 'warn',
      depth: 1,
      message:
        'Daemon closing profile summary unavailable (command completed; showing CLI-observed telemetry only).',
    });
  }

  rows.push(...incrementalTraceLines(profile));

  const hasDaemonFailure =
    view.daemonProfile?.batch.deferredFailure !== undefined ||
    view.daemonProfile?.dataStructures.some(
      (entry) => entry.status === 'failed',
    );
  const stages = describeFailedStages(
    profile,
    failures,
    hasDaemonFailure ? undefined : failureDetail,
  );
  for (const failure of stages) {
    rows.push(
      {
        status: 'fail',
        message: `${failure.stage} failed after ${duration(failure.durationUs)}`,
        depth: 1,
      },
      ...failure.reasons.map((reason) => info(reason, 2)),
    );
  }

  const cliPhases = collectCliPhases(profile, isVerbose);
  if (cliPhases.length > 0) {
    rows.push(
      info(`CLI phases (non-overlapping): ${cliPhases.join(' · ')}`, 1),
    );
  }

  const scheduledTasks = collectScheduledTasks(profile, isVerbose);
  if (scheduledTasks.length > 0) {
    rows.push(
      info(`Scheduled tasks (may overlap): ${scheduledTasks.join(' · ')}`, 1),
    );
  }

  rows.push(
    info(
      `Observed inline profile overhead ${duration(invocation.profileOverhead.inlineObservedUnionUs)} (timed profile.* spans only)`,
      1,
    ),
    ...renderChangesSection(view, isVerbose),
    ...renderSourceConfigsSection(view, isVerbose),
    ...renderDataStructuresSection(view, isVerbose),
    ...renderClientGovernanceSection(view, isVerbose),
  );

  return rows;
}
