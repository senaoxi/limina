import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { summarizeTrace } from './compare';
import { profileMetrics } from './performance-metrics';
import {
  type measurement,
  projectProfile,
  rawProfile,
  type StepRecord,
} from './record';
import { TraceHistory } from './trace-contract';

type Profile = StepRecord['profile'];

interface MessageMeasurement {
  message: string;
  calls: number;
  bytes: number;
  roundtripUs: number;
}

// Each request has its own metrics and also contributes to the invocation
// counters. Use only the latter. A frame count, validation batch size or
// merged peer count is not a new RPC. Timings can include parallel work.
export function ipcByMessage(metrics: readonly z.infer<typeof measurement>[]) {
  const result = new Map<string, MessageMeasurement>();
  for (const { key, scope, value, unit } of metrics) {
    if (scope.length !== 1 || scope[0] !== 'invocation') continue;
    const match =
      /^daemon\.ipc\.([\w-]+)\.(bytes|roundtrip|success|failed|fallback|cancelled|disconnected)$/u.exec(
        key,
      );
    if (!match) continue;
    const message = match[1]!;
    const row = result.get(message) ?? {
      message,
      calls: 0,
      bytes: 0,
      roundtripUs: 0,
    };
    result.set(message, row);
    switch (match[2]) {
      case 'bytes': {
        assert.equal(unit, 'bytes', key);
        row.bytes += value;
        continue;
      }
      case 'roundtrip': {
        assert.equal(unit, 'us', key);
        row.roundtripUs += value;
        continue;
      }
      default: {
        assert.equal(unit, 'calls', key);
        row.calls += value;
      }
    }
  }
  return result
    .values()
    .toArray()
    .sort((left, right) => right.bytes - left.bytes);
}

// Invocation UUIDs and filesystem times cannot order background work. Only
// sequence numbers within a single Daemon stream provide this ordering.
export function inspectProfiles(profiles: readonly Profile[]) {
  const groups = new Map<string, Profile[]>();
  const seen = new Set<string>();
  for (const profile of profiles) {
    const { id } = profile.invocation;
    if (seen.has(id)) throw new Error(`Duplicate profile: ${id}`);
    seen.add(id);
    const key = profile.incremental.daemon?.id ?? id;
    const group = groups.get(key) ?? [];
    group.push(profile);
    groups.set(key, group);
  }
  const firstSequence = (profile: Profile) =>
    profile.incremental.daemon?.events[0]?.seq ?? 0;
  return groups
    .values()
    .flatMap((group) => {
      const history = new TraceHistory();
      let gap: string | undefined;
      group.sort((a, b) => firstSequence(a) - firstSequence(b));
      return group.map((profile) => {
        const {
          invocation,
          incremental: { daemonStatus, daemon, local },
        } = profile;
        const observation = {
          ...invocation,
          daemonStatus,
          stream: daemon?.id,
          first: daemon?.events[0]?.seq,
          last: daemon?.events.at(-1)?.seq,
          omitted: local.omitted + (daemon?.omitted ?? 0),
        };
        if (gap)
          return { ...observation, error: `Incomplete history since ${gap}` };
        try {
          const trace = history.checkProfile(profile);
          const work = summarizeTrace(trace);
          // Old profiles can still prove a behavior contract. Keep missing
          // performance evidence visible without losing a valid stream.
          try {
            return {
              ...observation,
              work,
              performance: profileMetrics(profile),
            };
          } catch (error) {
            return {
              ...observation,
              work,
              performanceError:
                error instanceof Error ? error.message : String(error),
            };
          }
        } catch (error) {
          gap = invocation.id;
          return {
            ...observation,
            fallback: local.events.find(
              (row) => row.event.kind === 'daemon-fallback',
            )?.event,
            error: error instanceof Error ? error.message : String(error),
            hint:
              daemon && !observation.omitted
                ? 'Include all profiles from this stream. If a producer predates tracing, capture from the first check of a fresh Daemon with --trace-incremental on every check.'
                : undefined,
          };
        }
      });
    })
    .toArray();
}

export async function inspect(inputs: string[]) {
  const profiles: Profile[] = [];
  const messages = new Map<string, MessageMeasurement[]>();
  for (const input of inputs) {
    const names = (await stat(input)).isDirectory()
      ? (await readdir(input))
          .filter((file) => file.endsWith('.json'))
          .map((file) => path.join(input, file))
      : [input];
    if (names.length === 0) throw new Error(`No profiles in ${input}`);
    for (const name of names) {
      const parsed = rawProfile.safeParse(
        JSON.parse(await readFile(name, 'utf8')),
      );
      if (!parsed.success)
        throw new Error(
          `Expected a --trace-incremental profile in ${name} at ${parsed.error.issues[0]?.path.join('.')}`,
        );
      const profile = projectProfile(parsed.data);
      messages.set(profile.invocation.id, ipcByMessage(parsed.data.metrics));
      profiles.push(profile);
    }
  }
  const reports = inspectProfiles(profiles).map((report) => ({
    ...report,
    ipcByMessage: messages.get(report.id),
  }));
  console.log(JSON.stringify(reports));
  if (reports.some((report) => 'error' in report)) process.exitCode = 1;
}
