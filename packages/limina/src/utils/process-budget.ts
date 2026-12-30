import { reserveEvidenceBytes } from '#utils/evidence-budget';
import { workflowMode } from '#utils/workflow-mode';
import { type ChildProcess, execFile } from 'node:child_process';

const unsampled = 512 * 1024 ** 2;
const minimum = process.platform === 'win32' ? unsampled : 128 * 1024 ** 2;
const initialSampleDelayMs = 250;
const steadySampleDelayMs = 1000;
const groups = new Map<number, (bytes: number) => void>();
const state: {
  isSampling: boolean;
  sampleCount: number;
  timer: ReturnType<typeof setTimeout> | undefined;
} = {
  isSampling: false,
  sampleCount: 0,
  timer: undefined,
};

function stopSampling(): void {
  if (state.timer !== undefined) {
    clearTimeout(state.timer);
    state.timer = undefined;
  }
  state.isSampling = false;
  state.sampleCount = 0;
}

function scheduleNextSample(): void {
  if (groups.size === 0) {
    stopSampling();
    return;
  }
  const delay =
    state.sampleCount === 0 ? initialSampleDelayMs : steadySampleDelayMs;
  state.timer = setTimeout(sample, delay);
  state.timer.unref();
}

function sample(): void {
  state.timer = undefined;
  if (groups.size === 0) {
    stopSampling();
    return;
  }
  const selected = new Map(groups);
  execFile(
    '/bin/ps',
    ['-eo', 'pgid=,rss='],
    { timeout: 1000 },
    (error, output) => {
      const sizes = new Map<number, number>();
      if (!error)
        for (const line of output.split('\n')) {
          const [group, rss] = line.trim().split(/\s+/u, 2);
          const pid = Number(group);
          const bytes = Math.floor(Number(rss)) * 1024;
          if (selected.has(pid) && Number.isSafeInteger(bytes) && bytes >= 0)
            sizes.set(pid, (sizes.get(pid) ?? 0) + bytes);
        }
      for (const [pid, report] of selected)
        if (groups.get(pid) === report)
          report(error ? unsampled : (sizes.get(pid) ?? 0));
      state.sampleCount += 1;
      scheduleNextSample();
    },
  );
}

export function reserveProcessTree(
  signal: AbortSignal | undefined,
):
  | { signal: AbortSignal; onChild(child: ChildProcess): void; release(): void }
  | undefined {
  if (workflowMode() !== 'active') return undefined;
  const controller = new AbortController();
  const reservation = reserveEvidenceBytes('process', minimum);
  let group: number | undefined;
  let peak = minimum;
  const report = (bytes: number) => {
    if (bytes === 0) return;
    try {
      peak = Math.max(peak, bytes);
      reservation.resize(peak);
    } catch (error) {
      controller.abort(error);
    }
  };
  const forget = () => {
    if (group === undefined || groups.get(group) !== report) return;
    groups.delete(group);
    if (groups.size === 0) stopSampling();
  };
  return {
    signal:
      signal === undefined
        ? controller.signal
        : AbortSignal.any([signal, controller.signal]),
    onChild(child: ChildProcess) {
      forget();
      group = child.pid;
      if (group === undefined || process.platform === 'win32') return;
      groups.set(group, report);
      if (state.isSampling) return;
      state.isSampling = true;
      state.sampleCount = 0;
      scheduleNextSample();
    },
    release() {
      forget();
      reservation.release();
    },
  };
}
