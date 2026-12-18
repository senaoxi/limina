import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import type { Endpoint } from './endpoint';

const reasons = ['idle', 'stop', 'incompatible', 'error'] as const;
export type ExitReason = (typeof reasons)[number];

const triggers = [
  'node',
  'limina',
  'toolchain',
  'config',
  'env',
  'lockfile',
] as const;
export type IncompatibleTrigger = (typeof triggers)[number];

interface ExitRecord {
  reason: ExitReason;
  trigger?: IncompatibleTrigger;
  pid: number;
  at: number;
  rss: number;
}

export function lastExit(location: Endpoint): ExitRecord | undefined {
  try {
    const { reason, trigger, pid, at, rss } = JSON.parse(
      readFileSync(`${location.file}.exit`, 'utf8'),
    ) as ExitRecord;
    if (
      !reasons.includes(reason) ||
      (trigger !== undefined && !triggers.includes(trigger)) ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !Number.isSafeInteger(at) ||
      at <= 0 ||
      at > Date.now() ||
      !Number.isSafeInteger(rss) ||
      rss < 0
    )
      return undefined;
    return {
      reason,
      ...(trigger !== undefined && { trigger }),
      pid,
      at,
      rss,
    };
  } catch {
    // Missing or damaged diagnostics cannot prevent a new workspace session.
    return undefined;
  }
}

// Only the current owner writes, before releasing its endpoint. Never persist
// configuration, environment variables, command arguments or socket tokens.
export function recordExit(
  location: Endpoint,
  token: string,
  reason: ExitReason,
  trigger?: IncompatibleTrigger,
): void {
  const file = `${location.file}.exit`;
  const candidate = `${file}.${token}`;
  try {
    writeFileSync(
      candidate,
      JSON.stringify({
        reason,
        ...(reason === 'incompatible' && trigger !== undefined && { trigger }),
        pid: process.pid,
        at: Date.now(),
        rss: process.memoryUsage.rss(),
      }),
      { flag: 'wx', mode: 0o600 },
    );
    try {
      renameSync(candidate, file);
    } catch {
      unlinkSync(candidate);
    }
  } catch {
    // The owner must still release its socket if the runtime directory is full.
  }
}
