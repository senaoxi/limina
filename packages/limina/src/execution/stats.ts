import { currentProfile } from '../application/analysis/observability';
import type {
  ExecutionPhaseItemSnapshot,
  LiminaCheckItemUnit,
  LiminaCheckRunCheckItemSummary,
  LiminaCheckRunPhaseStatus,
  ValidationCheckItemSnapshot,
} from '../check-reporting/snapshot';
import { CHECK_ITEM_CACHE_HIT } from '../check-reporting/snapshot/types';
import {
  type CheckItemTiming,
  startTaskProgressTiming,
  type TaskProgressItem,
  type TaskProgressReporter,
} from './progress';

export interface CreateCheckItemStatsOptions {
  durationMs?: number;
  issues?: number;
  name: string;
  passed?: number;
  total: number;
  unit?: LiminaCheckItemUnit;
}

export interface RecordCheckItemOptions extends CheckItemTiming {
  unit?: LiminaCheckItemUnit;
}

export interface CheckCounter {
  add(amount?: number): void;
  readonly value: number;
}

// Tracks validation units: every time a rule is evaluated against one subject.
// Phases read its running delta to report how much work was performed.
export function createCheckCounter(): CheckCounter {
  let value = 0;

  return {
    add(amount = 1) {
      value += Math.max(0, amount);
    },
    get value() {
      return value;
    },
  };
}

export interface CheckItemAccumulator {
  failActive(error: unknown): never;
  getItems(): LiminaCheckRunCheckItemSummary[];
  observe<T>(name: string, operation: () => Promise<T>): Promise<T>;
  record(name: string, options?: RecordCheckItemOptions): void;
  recordPhase(phase: ExecutionPhaseItemSnapshot): void;
  skip(name: string, message?: string, options?: RecordCheckItemOptions): void;
  start(name: string): void;
}

export function recordGovernanceDurations(
  domain: 'proof' | 'source',
  checks: CheckItemAccumulator,
): void {
  const profile = currentProfile();
  if (!profile) return;
  for (const { name, durationMs } of checks.getItems()) {
    if (durationMs === undefined) continue;
    profile.metric(
      `governance.${domain}.phase.${name.replaceAll(' ', '-')}`,
      ['invocation'],
      'us',
      Math.round(durationMs * 1000),
    );
  }
}

export interface CheckItemAccumulatorOptions {
  plannedItems?: readonly string[];
  progress?: TaskProgressReporter;
}

interface ActiveCheckItem {
  progressItem?: TaskProgressItem;
}

interface CheckItemAccumulatorState {
  activeItem: ActiveCheckItem | undefined;
  getCheckCount: () => number;
  getIssueCount: () => number;
  items: LiminaCheckRunCheckItemSummary[];
  plannedProgressItems: ReadonlyMap<string, TaskProgressItem | undefined>;
  previousCheckCount: number;
  previousIssueCount: number;
  previousRecordTime: number;
  progress: TaskProgressReporter | undefined;
}

function normalizeOptionalNumber(
  value: number | undefined,
): number | undefined {
  return value === undefined ? undefined : Math.max(0, value);
}

function resolvePassedCount(options: {
  issues: number;
  passed: number | undefined;
  total: number;
}): number {
  if (options.passed !== undefined) {
    return Math.max(0, options.passed);
  }

  return options.issues === 0 ? options.total : 0;
}

function hasPassed(total: number, issues: number, passed: number): boolean {
  return issues === 0 && passed >= total;
}

export function createCheckItemStats(
  options: CreateCheckItemStatsOptions,
): ValidationCheckItemSnapshot {
  const total = Math.max(0, options.total);
  const issues = Math.max(0, options.issues ?? 0);
  const passed = resolvePassedCount({
    issues,
    passed: options.passed,
    total,
  });

  return {
    checksPassed: passed,
    checksTotal: total,
    durationMs: normalizeOptionalNumber(options.durationMs),
    issues,
    itemKind: 'check',
    name: options.name,
    status: hasPassed(total, issues, passed) ? 'passed' : 'failed',
    ...(options.unit !== undefined && { unit: options.unit }),
  };
}

export function createSkippedCheckItemStats(options: {
  durationMs?: number;
  name: string;
  unit?: LiminaCheckItemUnit;
}): ValidationCheckItemSnapshot {
  return {
    checksPassed: 0,
    checksTotal: 0,
    durationMs: normalizeOptionalNumber(options.durationMs),
    issues: 0,
    itemKind: 'check',
    name: options.name,
    status: 'skipped',
    ...(options.unit !== undefined && { unit: options.unit }),
  };
}

export function createPhaseItemStats(options: {
  durationMs?: number;
  name: string;
  status?: LiminaCheckRunPhaseStatus;
}): ExecutionPhaseItemSnapshot {
  return {
    ...(options.durationMs !== undefined && {
      durationMs: normalizeOptionalNumber(options.durationMs),
    }),
    itemKind: 'phase',
    name: options.name,
    status: options.status ?? 'passed',
  };
}

function getPlannedNames(
  options: CheckItemAccumulatorOptions,
): readonly string[] {
  return options.plannedItems === undefined ? [] : options.plannedItems;
}

function getPlannedItems(
  options: CheckItemAccumulatorOptions,
  plannedNames: readonly string[],
): readonly TaskProgressItem[] {
  return options.progress === undefined
    ? []
    : options.progress.planItems(plannedNames);
}

function createPlannedProgressItems(
  options: CheckItemAccumulatorOptions,
): ReadonlyMap<string, TaskProgressItem | undefined> {
  const plannedNames = getPlannedNames(options);
  const plannedItems = getPlannedItems(options, plannedNames);

  return new Map(
    plannedNames.map((name, index) => [name, plannedItems[index]]),
  );
}

function startProgressItem(
  state: CheckItemAccumulatorState,
  name: string,
): TaskProgressItem | undefined {
  const plannedItem = state.plannedProgressItems.get(name);

  if (plannedItem !== undefined) {
    plannedItem.start();
    return plannedItem;
  }

  return state.progress?.startItem(name);
}

function captureCurrentCounts(state: CheckItemAccumulatorState): void {
  state.previousIssueCount = state.getIssueCount();
  state.previousCheckCount = state.getCheckCount();
  state.previousRecordTime = performance.now();
}

function startItem(state: CheckItemAccumulatorState, name: string): void {
  state.activeItem = {
    progressItem: startProgressItem(state, name),
  };
  captureCurrentCounts(state);
}

function ensureActiveItem(
  state: CheckItemAccumulatorState,
  name: string,
): ActiveCheckItem {
  if (state.activeItem === undefined) {
    startItem(state, name);
  }

  if (state.activeItem === undefined) {
    throw new Error(`Failed to start check item: ${name}`);
  }

  return state.activeItem;
}

function finishProgressItem(
  activeItem: ActiveCheckItem,
  outcome: 'pass' | 'fail',
  elapsedTimeMs: number | undefined,
  isCacheHit?: boolean,
): void {
  activeItem.progressItem?.[outcome](undefined, { elapsedTimeMs, isCacheHit });
}

function finishItem(state: CheckItemAccumulatorState): void {
  state.activeItem = undefined;
  captureCurrentCounts(state);
}

function failActiveItem(
  state: CheckItemAccumulatorState,
  error: unknown,
): never {
  try {
    const activeItem = state.activeItem;
    if (activeItem !== undefined) {
      const elapsedTimeMs = performance.now() - state.previousRecordTime;
      finishItem(state);
      finishProgressItem(activeItem, 'fail', elapsedTimeMs);
    }
  } catch {
    // Preserve the check failure if the progress reporter also fails.
  }
  throw error;
}

async function observeItem<T>(
  state: CheckItemAccumulatorState,
  name: string,
  operation: () => Promise<T>,
): Promise<T> {
  const startedAt = performance.now();
  const progressItem =
    state.plannedProgressItems.get(name) ?? state.progress?.planItem(name);
  const finish = startTaskProgressTiming(progressItem, startedAt);
  try {
    const result = await operation();
    const durationMs = performance.now() - startedAt;
    state.items.push(
      createPhaseItemStats({ durationMs, name, status: 'passed' }),
    );
    finish?.('pass');
    return result;
  } catch (error) {
    const durationMs = performance.now() - startedAt;
    state.items.push(
      createPhaseItemStats({ durationMs, name, status: 'failed' }),
    );
    finish?.('fail');
    throw error;
  }
}

function recordItem(
  state: CheckItemAccumulatorState,
  name: string,
  options?: RecordCheckItemOptions,
): void {
  const activeItem = ensureActiveItem(state, name);
  const now = performance.now();
  const nextIssueCount = state.getIssueCount();
  const nextCheckCount = state.getCheckCount();
  const item = createCheckItemStats({
    durationMs: options?.durationMs ?? now - state.previousRecordTime,
    issues: nextIssueCount - state.previousIssueCount,
    name,
    total: nextCheckCount - state.previousCheckCount,
    unit: options?.unit,
  });

  if (options?.isCacheHit && item.status === 'passed')
    item[CHECK_ITEM_CACHE_HIT] = true;
  state.items.push(item);
  finishItem(state);
  finishProgressItem(
    activeItem,
    item.status === 'passed' ? 'pass' : 'fail',
    item.durationMs,
    item[CHECK_ITEM_CACHE_HIT],
  );
}

function skipItem(
  state: CheckItemAccumulatorState,
  name: string,
  message: string | undefined,
  options?: RecordCheckItemOptions,
): void {
  const activeItem = state.activeItem;
  const progressItem =
    activeItem?.progressItem ??
    state.plannedProgressItems.get(name) ??
    state.progress?.planItem(name);
  const item = createSkippedCheckItemStats({
    durationMs:
      activeItem === undefined
        ? undefined
        : performance.now() - state.previousRecordTime,
    name,
    unit: options?.unit,
  });

  state.items.push(item);
  finishItem(state);
  progressItem?.skip(message);
}

function cloneItems(
  items: readonly LiminaCheckRunCheckItemSummary[],
): LiminaCheckRunCheckItemSummary[] {
  return items.map((item) => ({ ...item }));
}

export function createCheckItemAccumulator(
  getIssueCount: () => number,
  getCheckCount: () => number,
  options: CheckItemAccumulatorOptions = {},
): CheckItemAccumulator {
  const state: CheckItemAccumulatorState = {
    activeItem: undefined,
    getCheckCount,
    getIssueCount,
    items: [],
    plannedProgressItems: createPlannedProgressItems(options),
    previousCheckCount: getCheckCount(),
    previousIssueCount: getIssueCount(),
    previousRecordTime: performance.now(),
    progress: options.progress,
  };

  return {
    failActive: (error) => failActiveItem(state, error),
    getItems: () => cloneItems(state.items),
    observe: (name, operation) => observeItem(state, name, operation),
    record: (name, itemOptions) => recordItem(state, name, itemOptions),
    recordPhase: (phase) => {
      state.items.push({ ...phase });
    },
    skip: (name, message, itemOptions) =>
      skipItem(state, name, message, itemOptions),
    start: (name) => startItem(state, name),
  };
}
