import { AsyncLocalStorage } from 'node:async_hooks';
import { intervalUnionUs } from '../application/analysis/observability-summary';
import type { Interval } from '../application/analysis/observability-types';
import type {
  LiminaCheckDaemonAnalysisMode,
  LiminaCheckRunDaemonSummary,
  LiminaCheckTaskDaemonSummary,
} from '../check-reporting/snapshot';
import type { RecordedDaemonCheckTelemetry } from '../execution/run-recorder';
import type { TaskId } from '../execution/tasks';
import type { DaemonPrepareComputeSummary } from './compute-snapshot';
import type { DaemonBindAnalysisSummary, Message } from './protocol';

const activeTaskStorage = new AsyncLocalStorage<TaskId>();

export function withDaemonTelemetryTask<T>(taskId: TaskId, run: () => T): T {
  return activeTaskStorage.run(taskId, run);
}

export function currentDaemonTelemetryTask(): TaskId | undefined {
  return activeTaskStorage.getStore();
}

interface RpcBucket {
  bytes: number;
  cachedRules: number;
  calls: number;
  codecUs: number;
  intervals: Interval[];
  totalRules: number;
  workUs: number;
}

function createRpcBucket(): RpcBucket {
  return {
    bytes: 0,
    cachedRules: 0,
    calls: 0,
    codecUs: 0,
    intervals: [],
    totalRules: 0,
    workUs: 0,
  };
}

function toMs(us: number): number {
  return Math.max(0, Math.round(us)) / 1000;
}

function toSafeMs(ms: number): number {
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms * 1000) / 1000 : 0;
}

function computeBucketIpcMs(bucket: RpcBucket): number {
  const wallUnionUs = intervalUnionUs(bucket.intervals);
  return toMs(Math.max(0, wallUnionUs - bucket.workUs));
}

export interface DaemonRpcTelemetryEvent {
  readonly bytes: number;
  readonly codecUs: number;
  readonly computeSummary?: DaemonPrepareComputeSummary;
  readonly endedAtMs: number;
  readonly replyKind?: Message['kind'];
  readonly requestKind: Message['kind'];
  readonly serverWorkUs: number;
  readonly startedAtMs: number;
  readonly taskId?: TaskId;
}

export interface DaemonTelemetryCollectorInit {
  readonly connectDurationMs: number;
  readonly spawnDurationMs?: number;
  readonly spawned: boolean;
}

export class DaemonTelemetryCollector {
  readonly #originMs = performance.now();
  readonly #spawned: boolean;
  readonly #spawnDurationMs: number | undefined;
  readonly #connectDurationMs: number;
  #queueDurationMs = 0;
  #bindDurationMs = 0;
  #analysisMode: LiminaCheckDaemonAnalysisMode = 'warm';
  #analysisDurationMs = 0;
  #changedFiles: number | undefined;
  #rebuiltProjects: number | undefined;
  #reusedProjects: number | undefined;
  #totalProjects: number | undefined;
  #consumerPrepareDurationMs: number | undefined;
  readonly #runBucket = createRpcBucket();
  readonly #taskBuckets = new Map<TaskId, RpcBucket>();

  constructor(options: DaemonTelemetryCollectorInit) {
    this.#spawned = options.spawned;
    this.#spawnDurationMs = options.spawned
      ? toSafeMs(options.spawnDurationMs ?? 0)
      : undefined;
    this.#connectDurationMs = toSafeMs(options.connectDurationMs);
  }

  recordQueue(durationMs: number): void {
    this.#queueDurationMs = toSafeMs(durationMs);
  }

  recordBind(durationMs: number, analysis?: DaemonBindAnalysisSummary): void {
    this.#bindDurationMs = toSafeMs(durationMs);
    if (analysis === undefined) return;
    this.#analysisMode = analysis.mode;
    this.#analysisDurationMs = toSafeMs(analysis.durationMs);
    this.#changedFiles = analysis.changedFiles;
    this.#rebuiltProjects = analysis.rebuiltProjects;
    this.#reusedProjects = analysis.reusedProjects;
    this.#totalProjects = analysis.totalProjects;
  }

  recordRpc(event: DaemonRpcTelemetryEvent): void {
    const startUs = Math.max(
      0,
      Math.round((event.startedAtMs - this.#originMs) * 1000),
    );
    const endUs = Math.max(
      startUs,
      Math.round((event.endedAtMs - this.#originMs) * 1000),
    );
    const bytes = Math.max(0, Math.round(event.bytes));
    const codecUs = Math.max(0, Math.round(event.codecUs));
    const workUs = Math.max(0, Math.round(event.serverWorkUs));

    this.#runBucket.calls += 1;
    this.#runBucket.bytes += bytes;
    this.#runBucket.codecUs += codecUs;
    // Exclude acquire queue waiting from IPC communication overhead so waiting
    // behind another command is attributed to queueDurationMs instead.
    if (event.requestKind !== 'acquire') {
      this.#runBucket.workUs += workUs;
      this.#runBucket.intervals.push([startUs, endUs]);
    }

    if (event.requestKind === 'prepare-consumer' && workUs > 0) {
      this.#consumerPrepareDurationMs = toSafeMs(
        (this.#consumerPrepareDurationMs ?? 0) + workUs / 1000,
      );
    }

    if (
      event.computeSummary !== undefined &&
      this.#analysisMode === 'cold' &&
      this.#analysisDurationMs === 0
    ) {
      this.#analysisDurationMs = toSafeMs(event.computeSummary.durationMs);
      if (
        this.#totalProjects === undefined &&
        event.computeSummary.totalProjects > 0
      ) {
        this.#totalProjects = event.computeSummary.totalProjects;
        this.#rebuiltProjects = event.computeSummary.totalProjects;
        this.#reusedProjects = 0;
      }
    }

    const taskId = event.taskId ?? activeTaskStorage.getStore();
    if (taskId === undefined) return;
    let bucket = this.#taskBuckets.get(taskId);
    if (bucket === undefined) {
      bucket = createRpcBucket();
      this.#taskBuckets.set(taskId, bucket);
    }
    bucket.calls += 1;
    bucket.bytes += bytes;
    bucket.codecUs += codecUs;
    bucket.workUs += workUs;
    bucket.intervals.push([startUs, endUs]);
    if (
      event.replyKind !== 'governance-task-skip' &&
      event.replyKind !== 'governance-task-execute'
    ) {
      return;
    }
    bucket.totalRules += 1;
    if (event.replyKind === 'governance-task-skip') {
      bucket.cachedRules += 1;
    }
  }

  snapshot(): RecordedDaemonCheckTelemetry {
    const run: LiminaCheckRunDaemonSummary = {
      analysisDurationMs: this.#analysisDurationMs,
      analysisMode: this.#analysisMode,
      bindDurationMs: this.#bindDurationMs,
      ...(this.#changedFiles !== undefined && {
        changedFiles: this.#changedFiles,
      }),
      connectDurationMs: this.#connectDurationMs,
      ...(this.#consumerPrepareDurationMs !== undefined && {
        consumerPrepareDurationMs: this.#consumerPrepareDurationMs,
      }),
      ipcBytes: this.#runBucket.bytes,
      ipcCalls: this.#runBucket.calls,
      ipcCodecDurationMs: toMs(this.#runBucket.codecUs),
      ipcDurationMs: computeBucketIpcMs(this.#runBucket),
      queueDurationMs: this.#queueDurationMs,
      ...(this.#rebuiltProjects !== undefined && {
        rebuiltProjects: this.#rebuiltProjects,
      }),
      ...(this.#reusedProjects !== undefined && {
        reusedProjects: this.#reusedProjects,
      }),
      ...(this.#spawnDurationMs !== undefined && {
        spawnDurationMs: this.#spawnDurationMs,
      }),
      spawned: this.#spawned,
      ...(this.#totalProjects !== undefined && {
        totalProjects: this.#totalProjects,
      }),
      workDurationMs: toMs(this.#runBucket.workUs),
    };

    const tasks = new Map<TaskId, LiminaCheckTaskDaemonSummary>();
    for (const [taskId, bucket] of this.#taskBuckets) {
      if (bucket.calls === 0) continue;
      tasks.set(taskId, {
        bytes: bucket.bytes,
        ...(bucket.totalRules > 0 && {
          cachedRules: bucket.cachedRules,
          totalRules: bucket.totalRules,
        }),
        calls: bucket.calls,
        codecDurationMs: toMs(bucket.codecUs),
        ipcDurationMs: computeBucketIpcMs(bucket),
        workDurationMs: toMs(bucket.workUs),
      });
    }

    return { run, tasks };
  }
}
