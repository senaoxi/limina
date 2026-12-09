import { reserveEvidenceBytes } from '#utils/evidence-budget';
import { workflowMode } from '#utils/workflow-mode';
import { type ChildProcess, execFile } from 'node:child_process';

const unsampled = 512 * 1024 ** 2;
const minimum = process.platform === 'win32' ? unsampled : 128 * 1024 ** 2;
const groups = new Map<number, (bytes: number) => void>();
const state = { isSampling: false };

function sample() {
  if (groups.size === 0) {
    state.isSampling = false;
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
      setTimeout(sample, 250).unref();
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
    if (group !== undefined && groups.get(group) === report)
      groups.delete(group);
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
      setTimeout(sample, 250).unref();
    },
    release() {
      forget();
      reservation.release();
    },
  };
}
