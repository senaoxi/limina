import assert from 'node:assert/strict';
import type {
  IncrementalEvent,
  IncrementalRow,
  IncrementalStream,
} from '../../src/application/analysis/incremental-trace';
import {
  isTargetedDependency,
  ruleDependencies,
} from '../../src/governance/subscriptions';
import { assertCheckerExits, type StepRecord } from './record';

export type EventOf<K extends IncrementalEvent['kind']> = Extract<
  IncrementalEvent,
  { kind: K }
>;

export function events<K extends IncrementalEvent['kind']>(
  rows: readonly IncrementalRow[],
  kind: K,
): EventOf<K>[] {
  return rows.flatMap(({ event }) =>
    event.kind === kind ? [event as EventOf<K>] : [],
  );
}

export function only<K extends IncrementalEvent['kind']>(
  rows: readonly IncrementalRow[],
  kind: K,
): EventOf<K> {
  const values = events(rows, kind);
  assert.equal(values.length, 1, `expected one ${kind}, saw ${values.length}`);
  return values[0]!;
}

// The CLI snapshots before end-command, excludes the optional timing frame,
// and attributes acquire to queue time. A failed main reply counts in full.
function checkTransport(
  ipc: NonNullable<StepRecord['profile']['ipc']>,
  summary: EventOf<'client-summary'>,
) {
  let calls = 0;
  let bytes = 0;
  let codecUs = 0;
  let workUs = 0;
  for (const group of ipc) {
    const read = (key: string) => {
      const value = group[key];
      assert.ok(value !== undefined, `missing IPC measurement ${key}`);
      return value;
    };
    const outcomes = Object.keys(group).filter((key) =>
      /^[\w-]+\.(?:success|failed|fallback|cancelled|disconnected)$/u.test(key),
    );
    assert.equal(outcomes.length, 1, 'missing or duplicate IPC outcome');
    assert.equal(read(outcomes[0]!), 1, 'repeated IPC outcome');
    const [request, outcome] = outcomes[0]!.split('.', 2);
    if (request === 'end-command') continue;
    calls++;
    assert.equal(read(`${request}.frames`), 1);
    bytes += read(`${request}.bytes`);
    codecUs += read(`${request}.encode`);
    const replies = Object.keys(group).filter(
      (key) =>
        key.endsWith('.frames') &&
        key !== `${request}.frames` &&
        key !== 'response-timing.frames',
    );
    if (outcome === 'cancelled' || outcome === 'disconnected') {
      assert.equal(replies.length, 0, 'unexpected reply after disconnect');
      continue;
    }
    assert.equal(replies.length, 1, 'missing or duplicate IPC reply');
    const reply = replies[0]!.slice(0, -'.frames'.length);
    assert.equal(read(replies[0]!), 1);
    if (outcome === 'failed') assert.equal(reply, 'failed');
    else if (outcome === 'fallback') assert.equal(reply, 'foreground-required');
    bytes += read(`${reply}.bytes`);
    codecUs += read(`${reply}.decode`);
    if (request === 'acquire') continue;
    codecUs += read(`${request}.server.decode`);
    workUs += read(`${request}.reply.work`);
  }
  assert.equal(summary.ipcCalls, calls, 'IPC call count');
  assert.equal(summary.ipcBytes, bytes, 'IPC request and reply bytes');
  assert.equal(summary.codecUs, codecUs, 'IPC codec time');
  assert.equal(summary.workUs, workUs, 'IPC main reply work');
}

function identity({ rule, target }: { rule: string; target?: string }) {
  return target ? `${rule}@${target}` : rule;
}

function checkSequence(stream: IncrementalStream, after: number) {
  assert.equal(stream.omitted, 0, 'incomplete trace: observations omitted');
  let sequence = after;
  let last = 0;
  for (const row of stream.events) {
    assert.equal(row.seq, ++sequence, 'missing or duplicate sequence number');
    assert.ok(row.atUs >= last, 'stream clock moved backwards');
    last = row.atUs;
    if (row.event.kind === 'program-create')
      assert.equal(
        row.event.rootCount,
        row.event.roots.length,
        `missing Program roots: ${row.event.config}`,
      );
  }
  return sequence;
}

export interface RuleExecution {
  rule: string;
  target?: string;
  memo: EventOf<'memo' | 'memo-error'>;
  delivery: EventOf<'client-delivery'>;
  callback: EventOf<'client-callback'>;
  validation?: EventOf<'governance-validation'>;
  report?: EventOf<'memo-report'>;
  publication?: EventOf<'memo-publication'>;
}

export interface CheckedStep extends CheckedTrace {
  step: StepRecord;
  initialBatch?: number;
  previousCapabilities?: readonly string[];
}

export interface CheckedTrace {
  local: readonly IncrementalRow[];
  daemon: readonly IncrementalRow[];
  requests: RuleExecution[];
  cancelled?: EventOf<'client-request'>[];
  // Source advanced these owners before the current graph was published.
  priorSourceUpdates?: ReadonlySet<string>;
}

function byRequest(rows: readonly IncrementalRow[]) {
  const grouped = new Map<string, IncrementalRow[]>();
  for (const row of rows) {
    const { event } = row;
    if (!('request' in event) || !event.request) continue;
    const group = grouped.get(event.request) ?? [];
    group.push(row);
    grouped.set(event.request, group);
  }
  return grouped;
}

// Use the recording host's equivalence classes. Ownership can add probes
// for untouched files, including when the journal contains only a config.
export function probeOrder(
  start: Pick<EventOf<'batch-start'>, 'files' | 'contentOnly'>,
  {
    candidates,
    inputIndices,
    ownership,
  }: Pick<
    EventOf<'project-probes'>,
    'candidates' | 'inputIndices' | 'ownership'
  >,
) {
  const files = start.contentOnly ? [] : start.files;
  if (inputIndices) {
    assert.ok(
      inputIndices.length < files.length &&
        inputIndices[0] === 0 &&
        inputIndices.every(
          (index, position) =>
            index < files.length &&
            (position === 0 || index > inputIndices[position - 1]!),
        ),
      'invalid lookup input order',
    );
  }
  const order = new Set(inputIndices?.map((index) => files[index]!) ?? files);
  const changed = new Set<string>();
  for (const { path, previous, current } of ownership) {
    assert.ok(!changed.has(path), 'duplicate ownership probe');
    assert.notDeepEqual(
      new Set(previous),
      new Set(current),
      'unchanged ownership probe',
    );
    changed.add(path);
    order.add(path);
  }
  assert.equal(candidates, order.size, 'inconsistent lookup candidate count');
  return [...order];
}

// Program creation can be limited to a subset of changed roots. Use the
// discovery's complete project plans to check ownership transitions.
function checkOwners(
  probe: EventOf<'project-probes'>,
  plans: EventOf<'project-plan'>[],
) {
  if (probe.ownership.length === 0) return;
  const byConfig = new Map(
    plans
      .filter((item) => item.discovery === probe.discovery)
      .map((item) => [item.config, item]),
  );
  for (const { path, previous, current } of probe.ownership) {
    const before = new Set(previous);
    const after = new Set(current);
    assert.ok(
      before.size === previous.length && after.size === current.length,
      'duplicate file owner',
    );
    for (const config of before.union(after)) {
      const plan = byConfig.get(config);
      assert.ok(plan, `unplanned owner of ${path}: ${config}`);
      if (before.has(config))
        assert.notEqual(
          plan.priorComplete,
          undefined,
          `unknown previous owner of ${path}`,
        );
      if (after.has(config))
        assert.notEqual(plan.action, 'removed', `removed project owns ${path}`);
      if (before.has(config) === after.has(config)) continue;
      assert.notEqual(
        plan.action,
        'reused',
        `reused project changed ownership of ${path}: ${config}`,
      );
      if (plan.action !== 'incremental') continue;
      const reason = before.has(config) ? 'root-removed' : 'root-added';
      assert.ok(
        plan.evidence.some(
          (item) => item.reason === reason && item.path === path,
        ),
        `missing ${reason} for ${path} in ${config}`,
      );
    }
  }
}

export function checkLookup(
  order: string[],
  { candidates, checked }: NonNullable<EventOf<'project-plan'>['lookup']>,
  hit: string | undefined,
) {
  assert.equal(candidates, order.length, 'inconsistent lookup candidate count');
  if (hit === undefined) {
    assert.equal(checked, candidates, 'incomplete lookup without a hit');
    return;
  }
  assert.ok(
    checked > 0 && checked <= candidates,
    'inconsistent lookup evidence',
  );
  assert.equal(order[checked - 1], hit, 'wrong early exit from lookup probes');
}

// Apply producer evidence in stream order. A matching version array alone
// cannot prove a skip if its author never published a successful result.
export class TraceHistory {
  #stream?: string;
  #sequence = 0;
  #lastAtUs = 0;
  #journal = 0;
  #unlocated = 0;
  readonly #pending = new Map<
    string,
    { version: number; directory?: number }
  >();
  #lastAttempt = 0;
  #initialBatch?: number;
  #previousCapabilities?: readonly string[];
  readonly #producers = new Map<string, number>();
  readonly #sourceOwners = new Map<string, string>();
  readonly #sourceUpdates = new Set<string>();
  #lastBatch?: { id: number; version: number; capabilities: readonly string[] };
  readonly #inputs = new Map<string, number>();
  readonly #edgeTotals = new Map<string, number>();
  readonly #published = new Map<string, EventOf<'memo'>>();

  #verifyBatchInputs(start: EventOf<'batch-start'>) {
    if (!start.baseline && this.#lastBatch)
      assert.equal(
        start.from,
        this.#lastBatch.version,
        'batch skipped pending changes',
      );
    if (start.overflow) {
      assert.ok(
        !start.contentOnly,
        'unlocated edit classified as content only',
      );
      return;
    }
    assert.ok(
      start.from >= this.#unlocated,
      'unlocated edit treated as a complete journal',
    );
    const files = new Set<string>();
    const directories = new Set<string>();
    for (const [file, change] of this.#pending) {
      if (change.version > start.from) files.add(file);
      if (change.directory !== undefined && change.directory > start.from)
        directories.add(file);
    }
    assert.equal(start.files.length, files.size, 'wrong batch file count');
    assert.deepEqual(new Set(start.files), files, 'batch lost a journal path');
    assert.deepEqual(
      new Set(start.directories),
      directories,
      'batch lost a directory change',
    );
  }

  #verifyRows(daemon: IncrementalRow[], isReset: boolean) {
    let origin: string | undefined;
    let active: IncrementalRow[] | undefined;
    const decisions = new Map<string, EventOf<'memo'>>();
    const priorSourceUpdates = new Set<string>();
    for (const row of daemon) {
      const { event, batch } = row;
      if (event.kind === 'journal') {
        this.#journal++;
        if (event.viaExtends === undefined) {
          origin = event.file;
        } else {
          assert.equal(
            event.viaExtends,
            origin,
            'wrong extends invalidation source',
          );
          assert.ok(
            event.file && event.effective === 'updated' && event.observed,
            'invalid dependent configuration notification',
          );
        }
        if (event.effective === 'unknown' || event.file === undefined)
          this.#unlocated = event.version;
        if (event.file !== undefined) {
          this.#pending.set(event.file, {
            version: event.version,
            directory:
              event.effective === 'directory'
                ? event.version
                : this.#pending.get(event.file)?.directory,
          });
        }
      }
      // A batch end or checkpoint describes a captured input range. Newer
      // work can already be pending when those observations arrive.
      if (
        'version' in event &&
        event.kind !== 'batch-end' &&
        event.kind !== 'source-checkpoint'
      ) {
        assert.equal(
          event.version,
          this.#journal,
          `journal gap at ${event.kind}`,
        );
      }
      // Idle work before admission still belongs to the old configuration.
      if (isReset && event.kind === 'workspace-inputs') {
        this.#lastBatch = undefined;
        this.#producers.clear();
        this.#sourceOwners.clear();
        this.#sourceUpdates.clear();
        priorSourceUpdates.clear();
        this.#published.clear();
        this.#inputs.clear();
        this.#edgeTotals.clear();
      }
      if (event.kind === 'batch-start') {
        assert.ok(batch && !active, 'overlapping or unidentified batch');
        assert.ok(batch > this.#lastAttempt, 'duplicate or reordered batch');
        this.#lastAttempt = batch;
        assert.ok(event.from <= event.version, 'backwards journal range');
        this.#verifyBatchInputs(event);
        active = [];
      }
      if (batch !== undefined) {
        assert.ok(active, 'event references an absent batch');
        assert.equal(batch, active[0]?.batch ?? batch, 'event in wrong batch');
        active.push(row);
      }
      switch (event.kind) {
        case 'batch-end': {
          assert.ok(active && batch, 'batch never started');
          const start = only(active, 'batch-start');
          assert.equal(
            start.version,
            event.version,
            'commit uses wrong journal version',
          );
          if (event.status === 'committed') {
            assert.equal(
              event.consumedThrough,
              start.version,
              'committed batch did not advance',
            );
            assert.ok(event.summary, 'missing committed counters');
            this.#lastBatch = {
              id: batch,
              version: event.version,
              capabilities: start.capabilities,
            };
            for (const [file, change] of this.#pending)
              if (change.version <= event.version) this.#pending.delete(file);
            const created = events(active, 'program-create').filter(
              (p) => p.countedInBatch,
            );
            const expansion = active.findIndex(
              (row) => row.event.kind === 'source-expansion',
            );
            let discarded = 0;
            if (expansion !== -1) {
              const probe = only(active, 'source-expansion');
              assert.ok(
                probe.outcome === 'declined' || probe.outcome === 'drift',
                'failed Source probe committed',
              );
              discarded = events(
                active.slice(0, expansion),
                'program-create',
              ).filter((program) => program.countedInBatch).length;
              assert.equal(
                discarded,
                probe.programs,
                'missing discarded Source Programs',
              );
              assert.equal(
                events(active, 'source-checkpoint').length,
                0,
                'declined checkpoint committed',
              );
            }
            assert.equal(
              created.length - discarded,
              event.summary.programs,
              'actual Programs disagree with batch',
            );
            const projects = events(active, 'project-result');
            const plans = events(active, 'project-plan');
            const orders = events(active, 'project-probes').map(
              (probe, index) => {
                assert.equal(
                  probe.discovery,
                  index + 1,
                  'wrong probe discovery',
                );
                checkOwners(probe, plans);
                return probeOrder(start, probe);
              },
            );
            assert.equal(
              orders.length,
              event.summary.discoveries,
              'missing probe discovery',
            );
            let probes = 0;
            for (const plan of plans) {
              const order = orders[plan.discovery - 1];
              assert.ok(order, 'project plan without probe discovery');
              const hits = plan.evidence.filter(
                (item) => item.reason === 'lookup',
              );
              assert.equal(
                hits.length,
                Number(plan.reasons.includes('lookup')),
                'inconsistent lookup hit',
              );
              if (!plan.lookup) {
                assert.equal(hits.length, 0, 'missing lookup checks');
                continue;
              }
              checkLookup(order, plan.lookup, hits[0]?.path);
              probes += plan.lookup.checked;
            }
            assert.equal(
              probes,
              event.summary.lookups,
              'missing project lookup probes',
            );
            const checkpoints = events(active, 'source-checkpoint');
            if (checkpoints.length > 0) {
              for (const owner of only(active, 'source-checkpoint').affected)
                this.#sourceUpdates.add(owner);
              assert.equal(
                projects.length,
                0,
                'Source delta cannot claim a new graph',
              );
            } else {
              if (projects.length > 0) {
                if (!start.baseline)
                  for (const owner of this.#sourceUpdates)
                    priorSourceUpdates.add(owner);
                this.#sourceUpdates.clear();
              }
              const summary = event.summary;
              for (const action of [
                'full',
                'incremental',
                'reused',
                'removed',
              ] as const) {
                assert.equal(
                  projects.filter((p) => p.action === action).length,
                  summary[action],
                  `missing project result: ${action}`,
                );
              }
              for (const project of projects) {
                assert.equal(
                  project.sameSnapshot,
                  project.action === 'reused',
                  `snapshot identity: ${project.config}`,
                );
                if (project.action === 'removed') {
                  assert.equal(
                    project.producer,
                    undefined,
                    'removed snapshot has a producer',
                  );
                  this.#producers.delete(project.config);
                } else {
                  const expected = project.sameSnapshot
                    ? this.#producers.get(project.config)
                    : batch;
                  assert.ok(
                    expected && project.producer === expected,
                    `unobserved or stale snapshot: ${project.config}`,
                  );
                  this.#producers.set(project.config, expected);
                }
                assert.ok(
                  plans.some(
                    (p) =>
                      p.config === project.config &&
                      p.discovery === project.discovery &&
                      p.action === project.planned,
                  ),
                  `missing project plan: ${project.config}`,
                );
              }
              const edges = only(active, 'project-edges');
              if (edges.baseline === 'available') {
                assert.equal(
                  edges.changes?.filter((c) => c.action === 'added').length,
                  edges.added,
                  'missing added edges',
                );
                assert.equal(
                  edges.changes?.filter((c) => c.action === 'removed').length,
                  edges.removed,
                  'missing removed edges',
                );
                const previous = this.#edgeTotals.get(edges.purpose);
                assert.ok(previous !== undefined, 'unobserved graph baseline');
                assert.equal(
                  edges.total,
                  previous + edges.added - edges.removed,
                  'edge total disagrees with delta',
                );
              } else
                assert.equal(
                  edges.changes,
                  undefined,
                  'cannot diff without a baseline',
                );
              this.#edgeTotals.set(edges.purpose, edges.total);
            }
          } else {
            assert.equal(
              event.consumedThrough,
              start.from,
              'failed batch consumed edits',
            );
            assert.ok(
              !event.summary && events(active, 'project-edges').length === 0,
              'failed batch published a result',
            );
          }
          active = undefined;
          continue;
        }
        case 'batch-consumed': {
          assert.ok(
            this.#lastBatch && event.producer === this.#lastBatch.id,
            'command used an unobserved or stale batch',
          );
          for (const capability of event.capabilities)
            assert.ok(
              this.#lastBatch.capabilities.includes(capability),
              `producer did not cover ${capability}`,
            );
          assert.equal(
            event.consumedThrough,
            this.#lastBatch.version,
            'command consumed wrong version',
          );
          assert.equal(
            event.version,
            event.consumedThrough,
            'command missed a journal change',
          );
          continue;
        }
        case 'facts-project': {
          if (event.domain === 'source' && event.sourceConfig)
            this.#sourceOwners.set(event.config, event.sourceConfig);
          continue;
        }
        case 'governance-input': {
          assert.equal(
            event.retained,
            event.previousCommitId === event.commitId,
            'incorrect input reuse',
          );
          const input = identity({ rule: event.input, target: event.target });
          if (event.previousCommitId !== undefined)
            assert.equal(
              event.previousCommitId,
              this.#inputs.get(input),
              `wrong prior input: ${input}`,
            );
          this.#inputs.set(input, event.commitId);
          continue;
        }
        case 'governance-retirement': {
          const key = identity(event);
          assert.deepEqual(
            this.#published.get(key)?.versions,
            event.versions,
            `retirement without a published producer: ${key}`,
          );
          this.#published.delete(key);
          continue;
        }
        case 'memo': {
          const key = identity(event);
          decisions.set(event.request, event);
          assert.equal(
            new Set(event.versions.map((v) => v.kind)).size,
            event.versions.length,
            `duplicate Memo input: ${key}`,
          );
          for (const input of event.versions) {
            assert.equal(
              input.target,
              isTargetedDependency(input.kind) ? event.target : undefined,
              `wrong input target: ${key}`,
            );
            const name = identity({ rule: input.kind, target: input.target });
            assert.equal(
              input.commitId,
              this.#inputs.get(name),
              `${key} used an unobserved or stale ${name}`,
            );
          }
          assert.equal(
            event.journal,
            this.#journal,
            `stale command journal: ${key}`,
          );
          const dependencies = ruleDependencies[event.rule];
          for (const input of dependencies) {
            assert.ok(
              event.versions.some((v) => v.kind === input),
              `${key} missing input ${input}`,
            );
          }
          assert.equal(
            event.journal,
            event.changeVersion,
            `stale journal: ${key}`,
          );
          if (event.decision === 'skip') {
            const published = this.#published.get(key);
            assert.deepEqual(
              published?.versions,
              event.versions,
              `skip without a published producer: ${key}`,
            );
            assert.deepEqual(
              event.previous,
              event.versions,
              `skip with changed versions: ${key}`,
            );
            assert.equal(
              published?.policy,
              event.policy,
              `skip without a published policy: ${key}`,
            );
            assert.equal(
              event.previousPolicy,
              event.policy,
              `skip with changed policy: ${key}`,
            );
          }
          continue;
        }
        case 'memo-publication': {
          if (event.action === 'write') {
            const decision = decisions.get(event.request);
            assert.ok(decision, 'publication without a Memo');
            this.#published.set(identity(event), decision);
          } else if (event.action === 'evict')
            this.#published.delete(identity(event));
          continue;
        }
      }
    }
    assert.ok(!active, 'unfinished batch');
    return priorSourceUpdates;
  }

  check(step: StepRecord): CheckedStep {
    assertCheckerExits(step.verdict);
    if (step.cold) assertCheckerExits(step.cold);
    const { invocation } = step.profile;
    const label =
      step.lane === 'check' ? 'limina check' : `limina ${step.lane} check`;
    assert.equal(invocation.command, label, 'wrong command');
    assert.equal(
      invocation.result,
      step.verdict.exit === 0 ? 'passed' : 'failed',
      'profile result disagrees with exit',
    );
    const fallback = events(
      step.profile.incremental.local.events,
      'daemon-fallback',
    )[0];
    if (fallback)
      throw new Error(
        `unexpected local fallback at ${fallback.stage} (${fallback.code})`,
      );
    if (step.capture?.retirement)
      throw new Error(
        `Daemon retired (${step.capture.retirement}), background evidence may be incomplete`,
      );
    const checked = this.checkProfile(step.profile);
    assert.equal(
      events(checked.daemon, 'command-aborted').length,
      0,
      'aborted command cannot certify a scripted step',
    );
    const config = only(checked.local, 'limina-config');
    assert.equal(
      config.outcome,
      step.verdict.rejection ? 'failed' : 'loaded',
      'configuration outcome',
    );
    if (step.mode === 'disk' || step.verdict.rejection) {
      assert.equal(
        step.profile.incremental.daemonStatus,
        'not-requested',
        'unexpected Daemon lease',
      );
    } else {
      assert.equal(
        step.profile.incremental.daemonStatus,
        'received',
        'Daemon evidence missing',
      );
      assert.equal(
        only(checked.daemon, 'workspace-bound').force,
        step.force,
        'force propagation',
      );
    }
    if (step.id === 'baseline') this.#initialBatch = this.#lastBatch?.id;
    const previousCapabilities = this.#previousCapabilities;
    this.#previousCapabilities = events(
      checked.daemon,
      'workspace-bound',
    )[0]?.capabilities;
    return {
      step,
      initialBatch: this.#initialBatch,
      previousCapabilities,
      ...checked,
    };
  }

  checkProfile({
    invocation,
    incremental,
    ipc,
    cancelledGovernance = [],
  }: StepRecord['profile']): CheckedTrace {
    const { local, daemon } = incremental;
    assert.equal(local.id, invocation.id, 'profile and trace IDs differ');
    checkSequence(local, 0);
    assert.ok(
      local.events.every((row) => row.batch === undefined),
      'local event in Daemon batch',
    );
    const config = only(local.events, 'limina-config');
    if (incremental.daemonStatus === 'not-requested') {
      assert.equal(daemon, undefined, 'unexpected Daemon evidence');
      assert.equal(
        cancelledGovernance.length,
        0,
        'cancellation without a Daemon',
      );
      assert.equal(
        events(local.events, 'client-summary').length,
        0,
        'transport without a Daemon',
      );
      assert.equal(byRequest(local.events).size, 0, 'requests without Daemon');
      return { local: local.events, daemon: [], requests: [] };
    }
    assert.ok(daemon, 'Daemon evidence missing');
    assert.equal(incremental.daemonStatus, 'received');
    const begin = only(daemon.events, 'command-admitted');
    const end = only(daemon.events, 'command-ended');
    assert.equal(begin.invocation, invocation.id, 'wrong Daemon invocation');
    assert.equal(end.invocation, invocation.id, 'mismatched command end');
    assert.equal(
      daemon.events.at(-1)?.event.kind,
      'command-ended',
      'late events after command',
    );
    if (this.#stream) {
      assert.equal(begin.history, 'continuation', 'unexpected Daemon restart');
      assert.equal(daemon.id, this.#stream, 'different Daemon sequence');
    } else {
      assert.equal(begin.history, 'start', 'missing previous Daemon trace');
      this.#stream = daemon.id;
    }
    assert.ok(
      daemon.events[0]!.atUs >= this.#lastAtUs,
      'Daemon clock moved backwards between commands',
    );
    this.#sequence = checkSequence(daemon, this.#sequence);
    this.#lastAtUs = daemon.events.at(-1)!.atUs;
    const bound = only(daemon.events, 'workspace-bound');
    assert.equal(
      events(local.events, 'daemon-fallback').length,
      0,
      'fallback with a completed lease',
    );
    const summaries = events(local.events, 'client-summary');
    assert.ok(summaries.length <= 1, 'duplicate transport summary');
    if (summaries[0]) {
      if (ipc) checkTransport(ipc, summaries[0]);
      assert.equal(
        summaries[0].mode,
        bound.mode ?? 'warm',
        'wrong summary analysis mode',
      );
      assert.ok(
        summaries[0].ipcCalls >= events(local.events, 'client-request').length,
        'missing governance calls in transport summary',
      );
    }
    const inputs = only(daemon.events, 'workspace-inputs');
    assert.equal(config.outcome, 'loaded');
    assert.equal(
      config.config,
      inputs.config,
      'different client and Daemon config',
    );
    assert.ok(inputs.files.includes(inputs.config), 'untracked Limina config');
    if (end.publishRequested) {
      assert.ok(
        only(daemon.events, 'command-finish').approved,
        'unapproved publication',
      );
      assert.equal(
        events(daemon.events, 'command-aborted').length,
        0,
        'aborted publication',
      );
    }
    verifyKnip(daemon.events, local.events, end.publishRequested);
    const priorSourceUpdates = this.#verifyRows(daemon.events, bound.reset);
    const clients = byRequest(local.events);
    const servers = byRequest(daemon.events);
    const cancelled: EventOf<'client-request'>[] = [];
    if (cancelledGovernance.length > 0) {
      assert.ok(ipc && summaries[0], 'missing cancellation transport evidence');
      assert.equal(
        invocation.result,
        'failed',
        'cancellation without a failed command',
      );
      assert.equal(end.publishRequested, false, 'cancelled command published');
      only(daemon.events, 'command-aborted');
      assert.equal(
        ipc.filter((group) => group['request-governance-task.cancelled'] === 1)
          .length,
        cancelledGovernance.length,
        'wrong cancellation count',
      );
      for (const id of cancelledGovernance) {
        const rows = clients.get(id);
        assert.ok(rows, 'unknown cancelled request');
        // A Memo recorded before interruption must still pass normal checks.
        if (servers.has(id)) continue;
        assert.deepEqual(
          rows.map(({ event }) => event.kind),
          ['client-request', 'client-delivery', 'client-callback'],
          'interrupted request has unexpected work',
        );
        const callback = only(rows, 'client-callback');
        assert.equal(only(rows, 'client-delivery').delivery, 'failed');
        assert.ok(
          callback.outcome === 'omitted' &&
            callback.durationUs === undefined &&
            callback.hitFiles === undefined &&
            callback.dirtyFiles === undefined,
          'cancelled request executed a callback',
        );
        cancelled.push(only(rows, 'client-request'));
        clients.delete(id);
      }
    }
    assert.deepEqual(
      new Set(clients.keys()),
      new Set(servers.keys()),
      'unpaired request IDs',
    );
    const requests = [...clients].map(([id, client]) =>
      verifyRequest(
        client,
        servers.get(id)!,
        end.publishRequested,
        this.#sourceOwners,
      ),
    );
    return {
      local: local.events,
      daemon: daemon.events,
      requests,
      cancelled,
      priorSourceUpdates,
    };
  }
}

// Invalidations can repeat and can precede an unrelated command. Selection
// is per package. Plans can be suppressed by diagnostics and a package with
// findings can refresh its cache without publishing a completed check.
function verifyKnip(
  daemon: IncrementalRow[],
  local: IncrementalRow[],
  isPublicationRequested: boolean,
) {
  const pending = new Set<string>();
  const reused = new Set<string>();
  for (const item of events(daemon, 'knip-package')) {
    if (item.action !== 'reused' && item.action !== 'pending') continue;
    const directory = item.packageDirectory;
    assert.ok(
      !pending.has(directory) && !reused.has(directory),
      `duplicate Knip selection: ${directory}`,
    );
    (item.action === 'reused' ? reused : pending).add(directory);
  }
  const reports = events(daemon, 'knip-report');
  const published = events(daemon, 'knip-publication');
  const clients = events(local, 'client-knip-package');
  if (
    pending.size > 0 ||
    reused.size > 0 ||
    clients.length > 0 ||
    reports.length > 0 ||
    events(daemon, 'knip-select').length > 0
  ) {
    const selection = only(daemon, 'knip-select');
    assert.equal(selection.pending, pending.size, 'Knip pending count');
    assert.equal(selection.reused, reused.size, 'Knip reused count');
    assert.equal(
      selection.total,
      pending.size + reused.size,
      'Knip target count',
    );
  }
  const attempted = new Set<string>();
  const executed = new Set<string>();
  for (const { directory, outcome } of clients) {
    assert.ok(
      pending.has(directory) && outcome !== 'local-reuse',
      `Knip execution outside pending packages: ${directory}`,
    );
    assert.ok(
      !attempted.has(directory),
      `duplicate Knip execution: ${directory}`,
    );
    attempted.add(directory);
    if (outcome === 'executed') executed.add(directory);
  }
  assert.equal(
    published.length,
    isPublicationRequested
      ? reports.filter((event) => event.accepted).length
      : 0,
    'Knip publication mismatch',
  );
  for (const { completed, cacheRefreshed } of published)
    for (const paths of [completed, cacheRefreshed]) {
      assert.equal(
        new Set(paths).size,
        paths.length,
        'duplicate Knip publication',
      );
      for (const directory of paths)
        assert.ok(
          executed.has(directory),
          `Knip publication without execution: ${directory}`,
        );
    }
}

function verifyRequest(
  client: IncrementalRow[],
  server: IncrementalRow[],
  isPublished: boolean,
  owners: ReadonlyMap<string, string>,
): RuleExecution {
  const request = only(client, 'client-request');
  const delivery = only(client, 'client-delivery');
  const callback = only(client, 'client-callback');
  const decisions = server.filter(
    (r) => r.event.kind === 'memo' || r.event.kind === 'memo-error',
  );
  assert.equal(decisions.length, 1, 'missing or duplicate Memo decision');
  const memo = decisions[0]!.event as RuleExecution['memo'];
  const validation = events(server, 'governance-validation')[0];
  const report = events(server, 'memo-report')[0];
  const publication = events(server, 'memo-publication')[0];
  const key = identity(request);
  assert.deepEqual(
    client
      .filter((r) =>
        ['client-request', 'client-delivery', 'client-callback'].includes(
          r.event.kind,
        ),
      )
      .map((r) => r.event.kind),
    ['client-request', 'client-delivery', 'client-callback'],
    `client order: ${key}`,
  );
  assert.deepEqual(
    server.map((r) => r.event.kind),
    [
      memo.kind,
      ...(validation ? ['governance-validation'] : []),
      ...(report ? ['memo-report'] : []),
      ...(publication ? ['memo-publication'] : []),
    ],
    `receipt order: ${key}`,
  );
  if (validation) {
    assert.equal(
      validation.purpose,
      'receipt',
      `wrong validation purpose: ${key}`,
    );
    assert.ok(report, `orphaned receipt validation: ${key}`);
    assert.equal(
      report.reason === 'stale-inputs',
      validation.outcome !== 'stamps-current',
      `stale input evidence: ${key}`,
    );
  }
  if (report?.reason === 'stale-inputs')
    assert.ok(validation, `missing validation: ${key}`);
  for (const event of [memo, report, publication])
    if (event) assert.equal(identity(event), key, 'wrong Memo target');
  for (const file of events(client, 'client-source-file')) {
    assert.equal(
      request.rule,
      'source:import-authority',
      'file attached to wrong rule',
    );
    assert.equal(
      request.target,
      owners.get(file.config) ?? file.config,
      'file attached to wrong project',
    );
  }
  for (const proof of events(client, 'client-proof-coverage'))
    assert.equal(
      request.rule,
      'proof:source-coverage',
      `wrong rule for ${proof.kind}`,
    );
  for (const proof of events(client, 'client-proof-ancestor'))
    assert.equal(
      request.rule,
      'proof:ancestor-entry',
      `wrong rule for ${proof.kind}`,
    );
  const isSkip = callback.outcome === 'skip';
  const isOmitted = callback.outcome === 'omitted';
  if (callback.hitFiles !== undefined || callback.dirtyFiles !== undefined) {
    const files = events(client, 'client-source-file');
    assert.equal(
      files.filter((f) => f.outcome === 'dirty').length,
      callback.dirtyFiles,
      'unexplained dirty imports',
    );
    assert.equal(
      files.filter((f) => f.outcome === 'hit').length,
      callback.hitFiles,
      'unexplained reused imports',
    );
  }
  assert.equal(
    callback.durationUs === undefined,
    isSkip || isOmitted,
    `callback measurement: ${key}`,
  );
  if (memo.kind === 'memo-error') {
    assert.ok(
      delivery.delivery === 'failed' && isOmitted && !report && !publication,
      `failed lookup executed: ${key}`,
    );
  } else {
    assert.equal(
      delivery.delivery,
      memo.decision,
      `client and server decisions differ: ${key}`,
    );
    assert.equal(
      isSkip,
      memo.decision === 'skip',
      `client did not honor skip: ${key}`,
    );
    assert.equal(
      isSkip,
      memo.reason === 'same',
      `incorrect reuse reason: ${key}`,
    );
    assert.ok(
      memo.lookupUs <= memo.durationUs,
      `lookup outlasted service: ${key}`,
    );
    if (isSkip || isOmitted || memo.reason === 'request-disabled') {
      assert.ok(!report && !publication, `unexpected receipt: ${key}`);
    } else {
      assert.ok(report, `missing receipt: ${key}`);
      assert.equal(
        report.accepted,
        report.reason === 'accepted',
        `inconsistent receipt: ${key}`,
      );
      if (!report.accepted)
        assert.equal(
          report.pending,
          'unchanged',
          `rejected receipt altered Memo: ${key}`,
        );
      if (report.pending === 'write' || report.pending === 'evict') {
        assert.ok(publication, `missing publication: ${key}`);
        assert.equal(
          publication.action,
          isPublished ? report.pending : 'discard',
          `publication mismatch: ${key}`,
        );
        if (publication.action === 'write')
          assert.deepEqual(
            publication.versions,
            memo.versions,
            `published wrong versions: ${key}`,
          );
      } else assert.ok(!publication, `unearned publication: ${key}`);
    }
  }
  return {
    rule: request.rule,
    target: request.target,
    memo,
    delivery,
    callback,
    validation,
    report,
    publication,
  };
}
