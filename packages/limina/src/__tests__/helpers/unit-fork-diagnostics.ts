import { ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { freemem, totalmem } from 'node:os';

// Vitest can report a passing file before its worker acknowledges completion.
// Preserve the exit details that the pool's generic error omits.
function observeChild(event: unknown): void {
  if (
    !event ||
    typeof event !== 'object' ||
    !('process' in event) ||
    !(event.process instanceof ChildProcess)
  ) {
    return;
  }
  const child = event.process;
  child.once('spawn', () => {
    if (!child.connected) return;
    const started = performance.now();
    child.once('exit', (code, signal) => {
      if (child.killed) return;
      const details = {
        pid: child.pid,
        code,
        signal,
        elapsedMs: Math.round(performance.now() - started),
        freeBytes: freemem(),
        totalBytes: totalmem(),
      };
      process.stderr.write(
        `[limina-unit] fork exit ${JSON.stringify(details)}\n`,
      );
    });
  });
}

export default function setup(): (() => void) | undefined {
  if (process.env.CI_JOB !== 'limina-unit') return undefined;
  subscribe('child_process', observeChild);
  return () => {
    unsubscribe('child_process', observeChild);
  };
}
