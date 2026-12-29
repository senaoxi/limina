import { digestFile } from '#utils/file-digest';
import { normalizedBaseName } from '#utils/path';
import { lstatSync, readdirSync } from 'node:fs';
import path from 'pathe';
import { currentIncrementalTrace } from '../application/analysis/incremental-trace';
import {
  isIgnoredWatchPath,
  type WorkspaceWatchScope,
} from '../core/workspace/validated-context';
import type { WorkspaceChangeKind } from './change-journal';
import { statStamp } from './governance-data';

export interface PublishedInputs {
  readonly changeVersion: number;
  readonly stamps: ReadonlyMap<string, string>;
}

type RecordChange = (file: string, kind: WorkspaceChangeKind) => void;

function notificationIdentity(file: string): string | undefined {
  try {
    const stamp = statStamp(file);
    if (stamp === 'missing') {
      return lstatSync(file, { throwIfNoEntry: false }) === undefined
        ? stamp
        : undefined;
    }
    if (stamp.startsWith('d:') || stamp.startsWith('l:')) return stamp;
    if (!stamp.startsWith('f:')) return undefined;
    const { hash } = digestFile(file);
    return statStamp(file) === stamp ? `${stamp}|${hash}` : undefined;
  } catch {
    return undefined;
  }
}

export class CommandNotifications {
  readonly #changes = new Map<string, string>();
  readonly #members = new Map<string, string>();
  #admitted: readonly PublishedInputs[] = [];

  admit(entries: readonly PublishedInputs[], version: number): void {
    this.#admitted = entries.filter((entry) => entry.changeVersion === version);
  }

  changed(file: string): void {
    const identity = notificationIdentity(file);
    if (identity) this.#changes.set(file, identity);
  }

  member(file: string, stamp: string): void {
    this.#members.set(file, stamp);
  }

  matches(file: string): boolean {
    const expected = this.#changes.get(file);
    const member = this.#members.get(file);
    if (expected !== undefined) return notificationIdentity(file) === expected;
    if (member !== undefined) return statStamp(file) === member;
    for (const entry of this.#admitted) {
      const stamp = entry.stamps.get(file);
      if (stamp === undefined || stamp.startsWith('b:')) continue;
      return stamp !== 'missing' && statStamp(file, stamp) === stamp;
    }
    return false;
  }
}

// A changed parent can mean several edits, including one already delivered.
function didCompareListing(
  scope: WorkspaceWatchScope,
  directory: string,
  record: RecordChange,
): boolean {
  const previous = scope.listings?.get(directory);
  if (!previous) {
    record(directory, 'directory');
    return false;
  }
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    record(directory, 'directory');
    return true;
  }
  const { children, configs, markers, sources } = previous.listing;
  const files = new Set([
    ...configs,
    ...markers,
    ...sources.map(normalizedBaseName),
    ...(previous.watchFiles ?? []),
  ]);
  const directories = new Set(children);
  for (const entry of entries) {
    const { name } = entry;
    if (entry.isDirectory()) {
      if (!directories.delete(name))
        record(path.join(directory, name), 'directory');
    } else if (!files.delete(name) && scope.acceptsChild(directory, name)) {
      record(path.join(directory, name), 'created');
    }
  }
  for (const name of files) {
    if (scope.acceptsChild(directory, name))
      record(path.join(directory, name), 'deleted');
  }
  for (const name of directories)
    record(path.join(directory, name), 'directory');
  return true;
}

function latestContentOrBinding(
  entries: readonly PublishedInputs[],
  pending: ReadonlySet<string>,
): Map<string, string> {
  const expected = new Map<string, string>();
  const observed = new Set<ReadonlyMap<string, string>>();
  const latestFirst = entries.toSorted(
    (a, b) => b.changeVersion - a.changeVersion,
  );
  for (const entry of latestFirst) {
    if (observed.has(entry.stamps)) continue;
    observed.add(entry.stamps);
    for (const [file, stamp] of entry.stamps) {
      const prior = expected.get(file);
      if (prior !== undefined && !prior.startsWith('b:')) continue;
      if (pending.has(file) || isIgnoredWatchPath(file)) continue;
      expected.set(file, stamp);
    }
  }
  return expected;
}

// A native notification may still be queued when the next command binds.
export function checkCommandInputs(
  scope: WorkspaceWatchScope,
  entries: readonly PublishedInputs[],
  changes: {
    readonly files: readonly string[];
    readonly directories: readonly string[];
  },
  record: RecordChange,
): CommandNotifications {
  const notifications = new CommandNotifications();
  const trace = currentIncrementalTrace();
  const started = trace?.now();
  let listings = 0;
  const pending = new Set(changes.files);
  for (const file of pending) notifications.changed(file);
  for (const directory of changes.directories) {
    const manifest = path.join(directory, 'package.json');
    if (!pending.has(manifest)) notifications.changed(manifest);
  }
  const report: RecordChange = (file, kind) => {
    if (pending.has(file) || isIgnoredWatchPath(file) || scope.ignores(file))
      return;
    pending.add(file);
    notifications.changed(file);
    record(file, kind);
  };
  const expected = latestContentOrBinding(entries, pending);
  for (const { logical, stamp } of scope.directories.values()) {
    if (!stamp || expected.has(logical) || pending.has(logical)) continue;
    const [device, inode, mtime, ctime] = stamp.split(':', 4);
    expected.set(logical, `d:${device}:${inode}|${mtime}:${ctime}|`);
  }
  for (const [file, stamp] of expected) {
    if (stamp.startsWith('d:') && scope.directory(file)) {
      let stat;
      try {
        stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      } catch {
        report(file, 'directory');
        continue;
      }
      if (
        !stat?.isDirectory() ||
        !stamp.startsWith(`d:${stat.dev}:${stat.ino}|`)
      ) {
        report(file, 'directory');
        continue;
      }
      const times = `${stat.mtimeNs}:${stat.ctimeNs}`;
      const listing = scope.listings?.get(file);
      if (
        listing
          ? listing.stamp !== `${stat.dev}:${stat.ino}:${times}`
          : !stamp.startsWith(`d:${stat.dev}:${stat.ino}|${times}|`)
      ) {
        if (didCompareListing(scope, file, report)) listings++;
      }
      continue;
    }
    const current = statStamp(file, stamp.startsWith('b:') ? undefined : stamp);
    if (stamp.startsWith('b:') && current.startsWith(`f:${stamp.slice(2)}:`)) {
      notifications.member(file, current);
      continue;
    }
    if (current !== stamp) {
      report(
        file,
        current === 'missing'
          ? 'deleted'
          : stamp === 'missing'
            ? 'created'
            : 'updated',
      );
    }
  }
  trace?.emit({
    kind: 'command-inputs',
    visited: expected.size + changes.files.length,
    listings,
    changes: pending.size - changes.files.length,
    durationUs: trace.elapsed(started),
  });
  return notifications;
}
