import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { ClientTraceEvent } from '../../profiling/incremental-client';
import type { CompilerTraceEvent } from '../../profiling/incremental-compiler';
import type { CoreTraceEvent } from '../../profiling/incremental-core';
import type { FactsTraceEvent } from '../../profiling/incremental-facts';
import type { LifecycleTraceEvent } from '../../profiling/incremental-lifecycle';
import type { MemoTraceEvent } from '../../profiling/incremental-memo';
import { ProfileInventory } from './observability-inventory';

export type IncrementalEvent =
  | LifecycleTraceEvent
  | CoreTraceEvent
  | CompilerTraceEvent
  | FactsTraceEvent
  | MemoTraceEvent
  | ClientTraceEvent;

export interface IncrementalRow {
  seq: number;
  atUs: number;
  batch?: number;
  event: IncrementalEvent;
}

// A stream has its own monotonic clock. The Daemon retains its sequence across
// consecutive traced leases so idle batches are attributed to their producer.
export interface IncrementalStream {
  id: string;
  omitted: number;
  events: IncrementalRow[];
}

export interface IncrementalReport {
  version: 1;
  local: IncrementalStream;
  daemonStatus: 'not-requested' | 'missing' | 'received';
  daemon?: IncrementalStream;
}

interface TraceContext {
  trace: IncrementalTrace;
  batch?: number;
}

const context: { storage?: AsyncLocalStorage<TraceContext | undefined> } = {};
export function currentIncrementalTrace(): IncrementalTrace | undefined {
  return context.storage?.getStore()?.trace;
}

export function runWithIncrementalTrace<T>(
  trace: IncrementalTrace | undefined,
  run: () => T,
  batch?: number,
): T {
  if (!trace && !context.storage?.getStore()) return run();
  context.storage ??= new AsyncLocalStorage();
  return context.storage.run(trace && { trace, batch }, run);
}

const maxEvents = 32_768;
const maxBytes = 8 * 1024 * 1024;
const maxPaths = 256;

export class IncrementalTrace {
  readonly #origin = performance.now();
  readonly #producers = new WeakMap<object, number>();
  #inventory = new ProfileInventory();
  #canonicalRoot?: string;
  #events: IncrementalRow[] = [];
  #omitted = 0;
  #bytes = 0;
  #sequence = 0;
  #requested = false;
  #daemon?: IncrementalStream;
  readonly id: string;

  constructor(id: string, root: string) {
    this.id = id;
    this.setRoot(root);
  }

  get #full(): boolean {
    return this.#events.length >= maxEvents || this.#bytes >= maxBytes;
  }

  setRoot(root: string): void {
    this.#inventory.setRoot(root);
    this.#canonicalRoot = undefined;
    // TypeScript may supply folded keys on macOS. A distinct directory
    // on a case-sensitive volume must still get an external alias.
    if (process.platform !== 'darwin') return;
    const folded = path.resolve(root).toLowerCase();
    if (folded === this.#inventory.root) return;
    try {
      if (realpathSync.native(folded) === realpathSync.native(root))
        this.#canonicalRoot = folded + path.sep;
    } catch {
      // Unproven spelling. Keep the original workspace boundary.
    }
  }

  now(): number {
    return Math.round((performance.now() - this.#origin) * 1000);
  }

  elapsed(startUs: number | undefined): number {
    return startUs === undefined ? 0 : Math.max(0, this.now() - startUs);
  }

  path(file: string): string {
    if (this.#full) return 'omitted';
    const { root } = this.#inventory;
    return root && this.#canonicalRoot && file.startsWith(this.#canonicalRoot)
      ? this.#inventory.path(root + file.slice(root.length))
      : this.#inventory.path(file);
  }

  paths(files: Iterable<string>, limit: number = maxPaths): string[] {
    const paths: string[] = [];
    for (const file of files) {
      if (paths.length === limit) {
        this.truncate();
        break;
      }
      paths.push(this.path(file));
    }
    return paths;
  }

  // Project versions can outlive an invocation. Attribute only observed
  // creations and never retain the snapshots in the trace.
  snapshotProducer(snapshot: object, isReused: boolean): number | undefined {
    const scope = context.storage?.getStore();
    if (!isReused && scope?.trace === this && scope.batch !== undefined)
      this.#producers.set(snapshot, scope.batch);
    return this.#producers.get(snapshot);
  }

  key(value: string): string {
    return createHash('sha256').update(value).digest('hex').slice(0, 16);
  }

  truncate(count = 1): void {
    this.#omitted += count;
  }

  emit(event: IncrementalEvent): void {
    if (this.#full) {
      this.truncate();
      return;
    }
    const scope = context.storage?.getStore();
    const row: IncrementalRow = {
      seq: this.#sequence + 1,
      atUs: this.now(),
      batch: scope?.trace === this ? scope.batch : undefined,
      event,
    };
    this.#bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (this.#bytes > maxBytes) {
      this.truncate();
      return;
    }
    this.#sequence++;
    this.#events.push(row);
  }

  drain(): IncrementalStream {
    const stream = {
      id: this.id,
      omitted: this.#omitted,
      events: this.#events,
    };
    this.#events = [];
    this.#bytes = 0;
    this.#omitted = 0;
    const { root } = this.#inventory;
    this.#inventory = new ProfileInventory();
    if (root) this.#inventory.setRoot(root);
    return stream;
  }

  expectDaemon(): void {
    this.#requested = true;
  }

  receiveDaemon(stream: IncrementalStream): void {
    // A partial stream can still explain earlier work. A reply for another
    // lease must not masquerade as this command's producer.
    if (
      Array.isArray(stream.events) &&
      stream.events.some(
        (row) =>
          row?.event?.kind === 'command-admitted' &&
          row.event.invocation === this.id,
      )
    ) {
      this.#daemon = stream;
    }
  }

  report(): IncrementalReport {
    return {
      version: 1,
      local: this.drain(),
      daemonStatus: this.#daemon
        ? 'received'
        : this.#requested
          ? 'missing'
          : 'not-requested',
      daemon: this.#daemon,
    };
  }
}
