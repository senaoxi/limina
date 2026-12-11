import type { PreparedTsconfigGraph } from '#core/build-graph/runner';
import type { ExecutionPhaseItemSnapshot } from '../check-reporting/snapshot';
import type {
  MaterializationAccess,
  MaterializationAccessObserver,
} from '../preflight/materialization';
import { startTaskProgressTiming, type TaskProgressReporter } from './progress';

type ProgressOutcome = 'pass' | 'fail';
type FinishProgress = (outcome: ProgressOutcome) => void;

const accessLabels: Record<MaterializationAccess, string> = {
  join: 'wait for',
  reuse: 'reuse',
  start: 'materialize',
};

function observeGraphProgress<T>(report: () => T): T | undefined {
  try {
    return report();
  } catch {
    return undefined;
  }
}

function formatGraphProgressLabel(
  access: MaterializationAccess,
  purpose: PreparedTsconfigGraph['purpose'],
): string {
  const graph = purpose === 'complete' ? 'complete' : 'producer';
  return `${accessLabels[access]} ${graph} reference graph`;
}

function startGraphProgress(options: {
  access: MaterializationAccess;
  progress: TaskProgressReporter;
  purpose: PreparedTsconfigGraph['purpose'];
  startedAt: number;
}): FinishProgress | undefined {
  const { access, progress, purpose, startedAt } = options;
  return observeGraphProgress(() => {
    const item = progress.planItem(formatGraphProgressLabel(access, purpose));
    return access === 'reuse'
      ? (outcome: ProgressOutcome) =>
          item[outcome](undefined, { elapsedTimeMs: null })
      : startTaskProgressTiming(item, startedAt);
  });
}

function reportGraphPhase(options: {
  access: MaterializationAccess;
  onPhase: ((phase: ExecutionPhaseItemSnapshot) => void) | undefined;
  outcome: ProgressOutcome;
  purpose: PreparedTsconfigGraph['purpose'];
  startedAt: number;
}): void {
  if (options.onPhase === undefined || options.access === 'reuse') return;
  options.onPhase({
    durationMs: Math.max(0, performance.now() - options.startedAt),
    itemKind: 'phase',
    name: formatGraphProgressLabel(options.access, options.purpose),
    status: options.outcome === 'pass' ? 'passed' : 'failed',
  });
}

export async function measureGraphMaterialization<T>(options: {
  materialize: (onAccess?: MaterializationAccessObserver) => Promise<T>;
  onPhase?: (phase: ExecutionPhaseItemSnapshot) => void;
  progress: TaskProgressReporter | undefined;
  purpose: PreparedTsconfigGraph['purpose'];
}): Promise<T> {
  const { materialize, onPhase, progress, purpose } = options;
  if (progress === undefined && onPhase === undefined) return materialize();

  let finish: FinishProgress | undefined;
  let observed:
    | { access: MaterializationAccess; startedAt: number }
    | undefined;
  let receipt: T;
  try {
    receipt = await materialize((access, startedAt) => {
      observed = { access, startedAt };
      if (progress !== undefined) {
        finish = startGraphProgress({ access, progress, purpose, startedAt });
      }
    });
  } catch (error) {
    observeGraphProgress(() => finish?.('fail'));
    if (observed !== undefined) {
      reportGraphPhase({ ...observed, onPhase, outcome: 'fail', purpose });
    }
    throw error;
  }
  observeGraphProgress(() => finish?.('pass'));
  if (observed !== undefined) {
    reportGraphPhase({ ...observed, onPhase, outcome: 'pass', purpose });
  }
  return receipt;
}
