import assert from 'node:assert/strict';
import type { IncrementalStream } from '../../src/application/analysis/incremental-trace';
import { intervalUnionUs } from '../../src/application/analysis/observability-summary';
import type { Interval } from '../../src/application/analysis/observability-types';
import { isWorkTraceEvent } from '../../src/profiling/incremental-work';
import type { StepRecord } from './record';

interface FileDetail {
  file: string;
  query?: string;
  resolutionMode?: 'import' | 'require' | 'default';
}

interface MetricAddress extends Partial<FileDetail> {
  key: string;
  target?: string;
}

export interface PerformanceMetric extends MetricAddress {
  unit: 'count' | 'bytes' | 'us';
  value: number;
}

// Preserve the caller, query hash and resolver mode when several queries
// share one project. Use the same identity for accumulation and pairing.
export function metricIdentity({
  key,
  target,
  file,
  query,
  resolutionMode,
}: MetricAddress): string {
  return JSON.stringify([key, target, file, query, resolutionMode]);
}

type Profile = StepRecord['profile'];

// A missing gauge or optional timer cannot be inferred from a quiet step.
// Complete activity streams, on the other hand, can have no calls of a kind.
export function isActivityMetric({ key, unit }: PerformanceMetric): boolean {
  if (key.startsWith('command.phase.') || key.startsWith('disk.snapshot.'))
    return true;
  if (key.startsWith('task.')) return !key.endsWith('.overlap');
  if (
    key.includes('.resource.') ||
    key.startsWith('command.') ||
    key.startsWith('disk.cache.')
  )
    return false;
  if (unit === 'count' || key.startsWith('tool.')) return true;
  return key.startsWith('ipc.')
    ? /^ipc\.[a-z-]+\./u.test(key)
    : /^(?:local|daemon)\./u.test(key);
}

export function isKnipReuseMetric({ key }: PerformanceMetric): boolean {
  return key === 'daemon.knip.checks' || key === 'local.knip.checks';
}

// Only budget increases in work or cost. A larger coverage set, more reuse
// or a different graph is useful context, but is not itself wasted work.
export function isCostMetric(metric: PerformanceMetric): boolean {
  if (isKnipReuseMetric(metric)) return false;
  const { key, unit } = metric;
  if (
    key === 'disk.cache.files' ||
    key === 'daemon.execution.replay.unique' ||
    (key.startsWith('ipc.') && key.endsWith('.targets')) ||
    key.endsWith('.managed-writes.registered') ||
    key.endsWith('.workspace.discovery.candidates')
  )
    return true;
  return unit === 'count'
    ? /\.(?:calls|checks|compared|collections|file-slots|direct-evidence|preparation-misses|visited|repeated|repeat-visits|typescript-calls|probes|executed|execute|evaluated|dirty|collected|lookups|parsed|outputs|rejected|duplicate|roots|full|incremental|fallbacks|preemptions)$/u.test(
        key,
      )
    : key !== 'command.save-to-launch' &&
        !key.endsWith('.overlap') &&
        !key.endsWith('.ambient.wall');
}

class Metrics {
  readonly #values = new Map<string, PerformanceMetric>();

  add(
    key: string,
    unit: PerformanceMetric['unit'],
    value: number,
    target?: string,
    detail?: FileDetail,
  ) {
    const id = metricIdentity({ key, target, ...detail });
    const row = this.#values.get(id);
    if (row) {
      assert.equal(row.unit, unit, key);
      row.value += value;
    } else
      this.#values.set(id, {
        key,
        unit,
        value,
        ...(target !== undefined && { target }),
        ...detail,
      });
  }

  results(): PerformanceMetric[] {
    return this.#values
      .entries()
      .toArray()
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, row]) => {
        assert.match(row.key, /^[a-z][a-z0-9.-]*$/u);
        assert.ok(Number.isSafeInteger(row.value) && row.value >= 0, row.key);
        return row;
      });
  }
}

function workIntervals(metrics: Metrics, profile: Profile) {
  const evidence = profile.performance;
  assert.ok(evidence, 'missing performance evidence, record a new history');
  assert.equal(evidence.workDetail, 'complete', 'partial work intervals');
  assert.equal(
    evidence.tasks.length,
    profile.tasks.length,
    'missing task timings',
  );
  const spans = new Map<string, Interval[]>();
  for (const [index, task] of evidence.tasks.entries()) {
    const { name, state } = profile.tasks[index]!;
    if (!name) continue; // Failure before a standalone task was selected.
    const key = `task.${name.replaceAll(':', '.')}`;
    if (state === 'passed' || state === 'disabled')
      assert.ok(task.time, `missing started task interval for ${name}`);
    if (task.runnerUs !== undefined) {
      assert.ok(task.time, `missing task interval for ${name}`);
      metrics.add(`${key}.runner`, 'us', task.runnerUs);
    }
    if (task.time) {
      assert.ok(
        task.runnerUs !== undefined || state === 'failed',
        `missing runner time for ${name}`,
      );
      if (profile.invocation.command === 'limina check')
        assert.ok(
          task.queueWaitUs !== undefined &&
            task.readyQueueUs !== undefined &&
            task.dispatchToRunnerUs !== undefined,
          `missing scheduled task timing for ${name}`,
        );
      metrics.add(`${key}.calls`, 'count', 1);
      const intervals = spans.get(name) ?? [];
      intervals.push(task.time);
      spans.set(name, intervals);
    }
    if (task.queueWaitUs !== undefined)
      metrics.add(`${key}.queue-wait`, 'us', task.queueWaitUs);
    if (task.readyQueueUs !== undefined)
      metrics.add(`${key}.ready-queue`, 'us', task.readyQueueUs);
    if (task.dispatchToRunnerUs !== undefined)
      metrics.add(`${key}.dispatch-to-runner`, 'us', task.dispatchToRunnerUs);
  }
  const checker = spans.get('checker:build');
  if (checker) {
    for (const domain of ['graph', 'source', 'proof']) {
      const other = spans.get(`${domain}:check`);
      if (other)
        metrics.add(
          `task.checker.build.${domain}.overlap`,
          'us',
          intervalUnionUs(checker) +
            intervalUnionUs(other) -
            intervalUnionUs([...checker, ...other]),
        );
    }
  }
  const phases = Map.groupBy(evidence.phases, (item) => item.op);
  for (const [op, intervals] of phases) {
    metrics.add(
      `command.phase.${op}`,
      'us',
      intervalUnionUs(intervals.map((item) => item.time)),
    );
  }
  const tools = Map.groupBy(evidence.tools, (item) => item.op);
  for (const [op, intervals] of tools) {
    const key = `tool.${op.slice(0, -'-process'.length)}`;
    metrics.add(`${key}.calls`, 'count', intervals.length);
    metrics.add(
      `${key}.union`,
      'us',
      intervalUnionUs(intervals.map((item) => item.time)),
    );
  }
  metrics.add(
    'tool.union',
    'us',
    intervalUnionUs(evidence.tools.map((item) => item.time)),
  );
  for (const [key, value] of Object.entries(evidence.counters)) {
    if (key.startsWith('daemon.')) metrics.add(key, 'count', value);
    else {
      const operation = key.slice(0, key.lastIndexOf('.'));
      for (const field of ['calls', 'elapsed-sum', 'bytes'])
        assert.ok(
          Object.hasOwn(evidence.counters, `${operation}.${field}`),
          `missing ${operation}.${field}`,
        );
      const unit = key.endsWith('.elapsed-sum')
        ? 'us'
        : key.endsWith('.bytes')
          ? 'bytes'
          : 'count';
      metrics.add(`disk.${key}`, unit, value);
    }
  }
}

function transport(metrics: Metrics, profile: Profile) {
  const {
    ipc,
    incremental: { local, daemon },
  } = profile;
  if (!daemon) return;
  assert.ok(ipc?.length, 'missing per-request IPC evidence');
  let calls = 0;
  let bytes = 0;
  let work = 0;
  let finalReplies = 0;
  // The main reply stamp precedes the optional profiling frame. The last
  // exchange carries the trace itself and happens after the CLI summary.
  for (const group of ipc) {
    const read = (key: string) => {
      const value = group[key];
      assert.ok(value !== undefined, `missing IPC measurement ${key}`);
      return value;
    };
    const outcomes = Object.keys(group).filter((key) =>
      /^[a-z-]+\.(?:success|failed|fallback|cancelled|disconnected)$/u.test(
        key,
      ),
    );
    assert.equal(outcomes.length, 1, 'missing or duplicate IPC outcome');
    const [request, outcome] = outcomes[0]!.split('.', 2);
    assert.equal(read(outcomes[0]!), 1, 'invalid IPC outcome count');
    assert.equal(read(`${request}.frames`), 1, 'invalid IPC request count');
    const key = `ipc.${request}`;
    const isDisconnected =
      outcome === 'disconnected' || outcome === 'cancelled';
    const replies = Object.keys(group).filter(
      (item) =>
        item.endsWith('.frames') &&
        item !== `${request}.frames` &&
        item !== 'response-timing.frames',
    );
    assert.equal(
      replies.length,
      isDisconnected ? 0 : 1,
      'invalid IPC reply count',
    );
    if (!isDisconnected)
      assert.equal(read(replies[0]!), 1, 'invalid IPC frame count');
    const size =
      read(`${request}.bytes`) +
      (isDisconnected ? 0 : read(replies[0]!.replace(/\.frames$/u, '.bytes')));
    metrics.add(`${key}.calls`, 'count', 1);
    if (outcome !== 'success') metrics.add(`${key}.${outcome}`, 'count', 1);
    // A smaller response can hide a larger request. Keep each direction
    // and the server's timing frame separate from the primary CLI totals.
    const sent = read(`${request}.bytes`);
    metrics.add(`${key}.request.bytes`, 'bytes', sent);
    metrics.add(`${key}.request.encode`, 'us', read(`${request}.encode`));
    if (!isDisconnected) {
      metrics.add(`${key}.reply.bytes`, 'bytes', size - sent);
      metrics.add(
        `${key}.reply.decode`,
        'us',
        read(replies[0]!.replace(/\.frames$/u, '.decode')),
      );
    }
    metrics.add(`${key}.bytes`, 'bytes', size);
    metrics.add(`${key}.roundtrip`, 'us', read(`${request}.roundtrip`));
    const hasTiming = Object.keys(group).some(
      (name) =>
        name.startsWith('response-timing.') ||
        name.startsWith(`${request}.server.`),
    );
    if (hasTiming) {
      assert.equal(read('response-timing.frames'), 1);
      metrics.add(
        'ipc.response-timing.bytes',
        'bytes',
        read('response-timing.bytes'),
      );
      metrics.add(
        'ipc.response-timing.decode',
        'us',
        read('response-timing.decode'),
      );
      // A timing frame can precede disconnection. The client only exports
      // server measurements when it also receives the main reply.
      if (!isDisconnected) {
        for (const field of ['decode', 'work', 'encode'])
          metrics.add(
            `${key}.server.${field}`,
            'us',
            read(`${request}.server.${field}`),
          );
        const queue = group[`${request}.server.queue`];
        if (queue !== undefined)
          metrics.add(`${key}.server.queue`, 'us', queue);
      }
    }
    if (request === 'end-command') {
      assert.equal(
        replies[0],
        'command-ended.frames',
        'missing final trace reply',
      );
      metrics.add('ipc.end-command.work', 'us', read('end-command.reply.work'));
      finalReplies++;
      continue;
    }
    calls++;
    bytes += size;
    if (request !== 'acquire' && !isDisconnected) {
      const elapsed = read(`${request}.reply.work`);
      metrics.add(`${key}.work`, 'us', elapsed);
      work += elapsed;
    }
    for (const suffix of ['queue', 'merged', 'targets']) {
      const value = group[`${request}.${suffix}`];
      if (value !== undefined)
        metrics.add(
          `${key}.${suffix}`,
          suffix.endsWith('queue') ? 'us' : 'count',
          value,
        );
    }
  }
  assert.equal(finalReplies, 1, 'missing or duplicate final trace reply');
  metrics.add('ipc.calls', 'count', calls);
  metrics.add('ipc.bytes', 'bytes', bytes);
  metrics.add('ipc.work', 'us', work);
  for (const { event } of local.events) {
    if (event.kind !== 'client-summary') continue;
    assert.equal(calls, event.ipcCalls, 'IPC calls');
    assert.equal(bytes, event.ipcBytes, 'IPC main bytes');
    assert.equal(work, event.workUs, 'IPC main reply work');
    metrics.add('ipc.queue', 'us', event.queueUs);
    metrics.add('ipc.codec', 'us', event.codecUs);
    metrics.add('ipc.connect', 'us', event.connectUs);
    metrics.add('ipc.bind', 'us', event.bindUs);
    metrics.add('ipc.overhead', 'us', event.ipcUs);
    metrics.add('ipc.analysis', 'us', event.analysisUs);
  }
}

function resources(
  metrics: Metrics,
  name: 'local' | 'daemon',
  stream: IncrementalStream,
) {
  const { usage } = stream;
  assert.ok(usage, `missing ${name} process usage`);
  const key = `${name}.resource`;
  if (name === 'daemon') {
    assert.ok(
      usage.background &&
        usage.ambient &&
        usage.residentCacheBytes !== undefined,
      'missing daemon background, ambient or resident cache evidence',
    );
    metrics.add(`${key}.resident-cache`, 'bytes', usage.residentCacheBytes);
  }
  for (const period of ['command', 'background', 'ambient'] as const) {
    const window = usage[period];
    if (!window) continue;
    metrics.add(`${key}.${period}.wall`, 'us', window.wallUs);
    metrics.add(`${key}.${period}.user`, 'us', window.userUs);
    metrics.add(`${key}.${period}.system`, 'us', window.systemUs);
    metrics.add(`${key}.${period}.cpu`, 'us', window.userUs + window.systemUs);
  }
  metrics.add(`${key}.end.rss`, 'bytes', usage.end.rssBytes);
  metrics.add(`${key}.end.heap-used`, 'bytes', usage.end.heapUsedBytes);
  metrics.add(`${key}.end.external`, 'bytes', usage.end.externalBytes);
}

function streamMetrics(
  metrics: Metrics,
  name: 'local' | 'daemon',
  stream: IncrementalStream,
) {
  const { workCounts, events } = stream;
  assert.equal(stream.omitted, 0, `incomplete ${name} stream`);
  assert.ok(workCounts, `missing ${name} work counts, record a new history`);
  const remaining = {
    ...workCounts,
    'vue-worker': workCounts['vue-worker'] ?? 0,
  };
  resources(metrics, name, stream);
  const count = (key: string, value = 1, target?: string) => {
    metrics.add(`${name}.${key}`, 'count', value);
    if (target !== undefined)
      metrics.add(`${name}.${key}`, 'count', value, target);
  };
  const elapsed = (key: string, value: number, target?: string) => {
    metrics.add(`${name}.${key}`, 'us', value);
    if (target !== undefined)
      metrics.add(`${name}.${key}`, 'us', value, target);
  };
  if (workCounts['vue-worker'] === undefined) count('vue-worker.unmeasured');
  const revisions = new Set<string>();
  const traversed = new Set<number>();
  // A result can follow runtime work. Join within the producing batch only.
  const retained = new Set<string>();
  for (const { event, batch } of events)
    if (
      batch !== undefined &&
      event.kind === 'project-result' &&
      event.action === 'reused'
    )
      retained.add(`${batch}:${event.config}`);
  const requests = new Map<string, { rule: string; target?: string }>();
  const background = new Set<number>();
  for (const { event, batch } of events) {
    if (isWorkTraceEvent(event)) remaining[event.kind]--;
    switch (event.kind) {
      case 'vue-worker': {
        const { config, programs, purpose } = event;
        // Process time includes Program creation. Keep both counters separate
        // so moving work between a worker and the host remains visible.
        for (const key of ['vue-worker', `vue-worker.${purpose}`]) {
          count(`${key}.calls`, 1, config);
          elapsed(`${key}.duration`, event.durationUs, config);
          if (event.outcome === 'failed')
            count(`${key}.failed.calls`, 1, config);
          if (!programs) {
            count(`${key}.program.unmeasured`, 1, config);
            continue;
          }
          count(`${key}.program.calls`, programs.attempts, config);
          count(`${key}.program.created.calls`, programs.created, config);
          count(`${key}.program.failed.calls`, programs.failed, config);
          elapsed(`${key}.program.duration`, programs.elapsedUs, config);
        }
        continue;
      }
      case 'runtime-collection': {
        const { config } = event;
        if (event.hit) {
          assert.equal(
            event.fileSlots +
              event.preparationHits +
              event.preparationMisses +
              event.directEvidence,
            0,
            'runtime hit includes collection work',
          );
          count('runtime.hits', 1, config);
          elapsed('runtime.hit-duration', event.durationUs, config);
          continue;
        }
        count('runtime.collections', 1, config);
        count('runtime.file-slots', event.fileSlots, config);
        count('runtime.direct-evidence', event.directEvidence, config);
        count('runtime.preparation-hits', event.preparationHits);
        count('runtime.preparation-misses', event.preparationMisses, config);
        count('runtime.dependencies', event.dependencies);
        elapsed('runtime.duration', event.durationUs, config);
        if (batch !== undefined && retained.has(`${batch}:${config}`)) {
          count('runtime.retained.collections');
          count('runtime.retained.file-slots', event.fileSlots);
          count('runtime.retained.direct-evidence', event.directEvidence);
          elapsed('runtime.retained.duration', event.durationUs);
        }
        continue;
      }
      case 'epoch-validation': {
        assert.ok(
          event.hits <= event.visited &&
            event.visited <= event.entries &&
            (event.outcome !== 'reused' || event.visited === 0),
          'invalid epoch visits',
        );
        const revision = `${event.epoch}:${event.revision}:${event.entries}`;
        if (revisions.has(revision)) {
          count('epoch.repeated');
          count('epoch.repeat-visits', event.visited);
          elapsed('epoch.repeat-duration', event.durationUs);
        }
        revisions.add(revision);
        if (event.visited > 0) {
          if (traversed.has(event.epoch)) {
            count('epoch.revisit.calls');
            count('epoch.revisit.visited', event.visited);
            count('epoch.revisit.checks', event.visited - event.hits);
            elapsed('epoch.revisit.duration', event.durationUs);
          }
          traversed.add(event.epoch);
        }
        count('epoch.calls');
        count('epoch.entries', event.entries);
        count('epoch.visited', event.visited);
        count('epoch.hits', event.hits);
        count('epoch.revalidation.checks', event.visited - event.hits);
        count(`epoch.${event.outcome}`);
        elapsed('epoch.duration', event.durationUs);
        continue;
      }
      case 'execution-input-list': {
        const { action, visited, paths, target } = event;
        assert.ok(
          action === 'fallback' || action === 'changed'
            ? visited <= paths
            : visited === paths,
          'invalid execution input list',
        );
        const key =
          action === 'scope' || action === 'closure'
            ? 'execution.inputs.copy'
            : action === 'reused' || action === 'changed'
              ? 'execution.inputs.replay'
              : 'execution.inputs.compare';
        count(`${key}.calls`, 1, target);
        count(`${key}.visited`, visited, target);
        count(
          `${key}.${action === 'fallback' || action === 'changed' ? 'fallbacks' : action}`,
          1,
          target,
        );
        elapsed(`${key}.duration`, event.durationUs, target);
        continue;
      }
      case 'knip-probe-capture': {
        assert.ok(
          event.directories <= event.visited && event.retained <= event.visited,
          'invalid Knip probe capture',
        );
        count('knip.probes.capture.calls');
        count('knip.probes.capture.visited', event.visited);
        count('knip.probes.capture.directory.lookups', event.directories);
        count('knip.probes.capture.retained', event.retained);
        elapsed('knip.probes.capture.duration', event.durationUs);
        continue;
      }
      case 'knip-probe-check': {
        const key = `knip.probes.${event.phase}`;
        count(`${key}.calls`);
        count(`${key}.visited`, event.visited);
        if (event.changed) count(`${key}.changes`);
        elapsed(`${key}.duration`, event.durationUs);
        continue;
      }
      case 'command-inputs': {
        assert.ok(event.listings <= event.visited, 'invalid directory checks');
        count('admission.inputs.calls');
        count('admission.inputs.visited', event.visited);
        count('admission.listings.checks', event.listings);
        count('admission.changes', event.changes);
        elapsed('admission.inputs.duration', event.durationUs);
        continue;
      }
      case 'checkpoint-validation': {
        assert.ok(
          event.visited <= event.stamps &&
            (!event.hit || event.visited === event.stamps),
          'invalid checkpoint visits',
        );
        count('checkpoint.checks');
        count('checkpoint.stamps', event.stamps);
        count('checkpoint.visited', event.visited);
        count(event.hit ? 'checkpoint.hits' : 'checkpoint.misses');
        elapsed('checkpoint.duration', event.durationUs);
        continue;
      }
      case 'workspace-discovery': {
        count('workspace.discovery.calls');
        count('workspace.discovery.candidates', event.candidates);
        count('workspace.discovery.members', event.members);
        elapsed('workspace.discovery.duration', event.durationUs);
        continue;
      }
      case 'managed-writes': {
        count('managed-writes.calls');
        count('managed-writes.outputs', event.outputs);
        count('managed-writes.registered', event.registered);
        elapsed('managed-writes.duration', event.durationUs);
        continue;
      }
      case 'command-admitted': {
        elapsed('admission.queue', event.queueUs);
        continue;
      }
      case 'batch-start': {
        if (batch !== undefined && event.trigger === 'background')
          background.add(batch);
        continue;
      }
      case 'batch-end': {
        const key =
          batch !== undefined && background.has(batch)
            ? 'batch.background'
            : 'batch.foreground';
        count(`${key}.calls`);
        count(`${key}.${event.status}`);
        elapsed(`${key}.duration`, event.durationUs);
        count(`${key}.preemptions`, event.preemptions);
        if (event.summary) {
          count(`${key}.lookups`, event.summary.lookups);
          count(`${key}.fallbacks`, event.summary.fallbacks);
        }
        continue;
      }
      case 'workspace-bound': {
        count(`workspace.bound.${event.mode ?? 'unspecified'}.uses`);
        continue;
      }
      case 'batch-consumed': {
        elapsed('batch.consumed', event.durationUs);
        continue;
      }
      case 'source-checkpoint': {
        count('source.checkpoint.calls');
        count('source.checkpoint.affected', event.affected.length);
        count('source.checkpoint.moved', event.moved.length);
        elapsed('source.checkpoint.duration', event.durationUs);
        continue;
      }
      case 'source-expansion': {
        count('source.expansion.calls');
        count('source.expansion.fallbacks', event.fallbacks);
        elapsed('source.expansion.duration', event.durationUs);
        continue;
      }
      case 'analysis-phase': {
        elapsed(`phase.${event.phase}`, event.durationUs);
        continue;
      }
      case 'limina-config': {
        elapsed('config.load', event.durationUs);
        continue;
      }
      case 'config-parse': {
        count(`config.${event.role}.calls`, 1, event.config);
        count(`config.${event.role}.${event.outcome}`, 1, event.config);
        elapsed(
          `config.${event.role}.duration`,
          event.durationUs,
          event.config,
        );
        continue;
      }
      case 'config-dependencies': {
        count('config.dependencies.calls', 1, event.config);
        count('config.dependencies.extended', event.extended.length);
        count('config.dependencies.missing', event.missing.length);
        elapsed('config.dependencies.duration', event.durationUs, event.config);
        continue;
      }
      case 'cache-decision': {
        if (event.stage === 'lookup')
          count(`cache.${event.layer}.lookup.calls`);
        count(`cache.${event.layer}.${event.stage}.${event.outcome}`);
        continue;
      }
      case 'project-probes': {
        // The candidate set is only a bound. The plan below records the
        // actual prefix checked for each project.
        count('project.candidates', event.candidates);
        count('project.ownership-changes', event.ownership.length);
        continue;
      }
      case 'project-plan': {
        if (event.lookup) {
          count('project.lookup.candidates', event.lookup.candidates);
          count('project.lookup.probes', event.lookup.checked, event.config);
        }
        continue;
      }
      case 'project-result': {
        count(`project.${event.action}`, 1, event.config);
        continue;
      }
      case 'project-edges': {
        if (event.baseline === 'available') {
          count('edges.added', event.added);
          count('edges.removed', event.removed);
        }
        continue;
      }
      case 'core-collect':
      case 'core-select':
      case 'reference-facts': {
        count(`${event.kind}.calls`, 1, event.config);
        elapsed(`${event.kind}.duration`, event.durationUs, event.config);
        continue;
      }
      case 'program-create': {
        count('program.calls', 1, event.config);
        count('program.roots', event.rootCount);
        count(`program.${event.category}.${event.outcome}`);
        elapsed('program.duration', event.durationUs, event.config);
        continue;
      }
      case 'native-module-resolution': {
        const prefix = `${name}.resolution.${event.origin}.query`;
        const detail = {
          file: event.importer,
          query: event.query,
          resolutionMode: event.mode,
        };
        metrics.add(
          `${prefix}.typescript-calls`,
          'count',
          event.typescriptCalls,
          event.config,
          detail,
        );
        metrics.add(
          `${prefix}.duration`,
          'us',
          event.durationUs,
          event.config,
          detail,
        );
        count(
          'resolution.typescript-calls',
          event.typescriptCalls,
          event.config,
        );
        count(
          `resolution.${event.origin}.typescript-calls`,
          event.typescriptCalls,
        );
        elapsed(
          `resolution.${event.origin}.duration`,
          event.durationUs,
          event.config,
        );
        continue;
      }
      case 'resolution-callback': {
        // A callback can use a receipt without calling TypeScript at all.
        const prefix = `${name}.callback.${event.channel}.query`;
        const detail = {
          file: event.importer,
          query: event.query,
          resolutionMode: event.mode,
        };
        metrics.add(`${prefix}.lookups`, 'count', 1, event.config, detail);
        metrics.add(
          `${prefix}.calls`,
          'count',
          event.calls,
          event.config,
          detail,
        );
        metrics.add(
          `${prefix}.duration`,
          'us',
          event.durationUs,
          event.config,
          detail,
        );
        count(`callback.${event.channel}.${event.answer}`);
        count(`callback.${event.channel}.calls`, event.calls, event.config);
        elapsed(`callback.${event.channel}.duration`, event.durationUs);
        continue;
      }
      case 'facts-selection': {
        count(`facts.${event.domain}.selection.calls`);
        elapsed(`facts.${event.domain}.selection.duration`, event.durationUs);
        continue;
      }
      case 'facts-project': {
        // The facts summary owns the domain total. Keep the individual
        // project actions without adding each one to that total again.
        metrics.add(
          `${name}.facts.${event.domain}.${event.action}`,
          'count',
          1,
          event.config,
        );
        continue;
      }
      case 'facts': {
        const key = `facts.${event.domain}`;
        for (const field of [
          'visited',
          'collected',
          'reused',
          'adopted',
          'retained',
          'payloads',
        ] as const)
          count(`${key}.${field}`, event[field]);
        elapsed(`${key}.validation`, event.validationUs);
        elapsed(`${key}.collection`, event.collectionUs);
        elapsed(`${key}.duration`, event.durationUs);
        continue;
      }
      case 'facts-wave': {
        count(`facts.${event.domain}.wave.${event.stop}`);
        count(`facts.${event.domain}.propagated`, event.to.length);
        elapsed(`facts.${event.domain}.wave.duration`, event.durationUs);
        continue;
      }
      case 'proof-membership': {
        count('proof.membership.compared', event.compared);
        elapsed('proof.membership.duration', event.durationUs);
        continue;
      }
      case 'governance-validation': {
        count(`governance.validation.${event.outcome}`);
        count(`governance.validation.${event.purpose}.calls`);
        continue;
      }
      case 'governance-input': {
        count(event.retained ? 'governance.retained' : 'governance.changed');
        continue;
      }
      case 'memo':
      case 'memo-error': {
        const key = `memo.${event.rule.replaceAll(':', '.')}`;
        const decision = event.kind === 'memo' ? event.decision : 'error';
        count('memo.calls');
        count(`${key}.calls`, 1, event.target);
        count(`memo.${decision}`);
        count(`${key}.${decision}`, 1, event.target);
        elapsed('memo.duration', event.durationUs);
        elapsed(`${key}.duration`, event.durationUs, event.target);
        if (event.kind === 'memo') {
          elapsed('memo.lookup', event.lookupUs);
          elapsed(`${key}.lookup`, event.lookupUs, event.target);
        }
        continue;
      }
      case 'memo-report': {
        count(
          event.accepted ? 'memo.reports.accepted' : 'memo.reports.rejected',
          1,
          event.target,
        );
        continue;
      }
      case 'client-request': {
        requests.set(event.request, event);
        count(`rule.${event.rule.replaceAll(':', '.')}.calls`, 1, event.target);
        continue;
      }
      case 'client-delivery': {
        const request = requests.get(event.request);
        assert.ok(request, 'unmatched client delivery');
        elapsed(
          `rule.${request.rule.replaceAll(':', '.')}.rpc`,
          event.rpcUs,
          request.target,
        );
        continue;
      }
      case 'client-callback': {
        const request = requests.get(event.request);
        assert.ok(request, 'unmatched client callback');
        if (event.outcome !== 'skip' && event.outcome !== 'omitted')
          assert.ok(
            event.durationUs !== undefined,
            'missing rule callback duration',
          );
        const key = `rule.${request.rule.replaceAll(':', '.')}`;
        if (event.outcome !== 'skip' && event.outcome !== 'omitted')
          count(`${key}.callback.calls`, 1, request.target);
        count(`${key}.${event.outcome}`, 1, request.target);
        if (event.durationUs !== undefined)
          elapsed(`${key}.duration`, event.durationUs, request.target);
        continue;
      }
      case 'client-graph-pass': {
        count('graph.pass.calls');
        elapsed('graph.pass.duration', event.durationUs);
        continue;
      }
      case 'client-source-file': {
        metrics.add(
          `${name}.source.file.${event.outcome}`,
          'count',
          1,
          event.config,
          { file: event.file },
        );
        count(`source.files.${event.outcome}`, 1, event.config);
        continue;
      }
      case 'client-graph-project':
      case 'client-source-project': {
        const key = `project-rule.${event.rule.replaceAll(':', '.')}`;
        count(`${key}.${event.outcome}`, 1, event.config);
        if (
          event.kind === 'client-graph-project' &&
          event.durationUs !== undefined
        )
          elapsed(`${key}.duration`, event.durationUs, event.config);
        continue;
      }
      case 'client-proof-coverage': {
        // The producer increments checked only for a real allowlist evaluation.
        count('proof.coverage.checks', event.checked);
        continue;
      }
      case 'client-proof-ancestor': {
        count(`proof.ancestor.${event.outcome}`, 1, event.config);
        continue;
      }
      case 'knip-package': {
        count(`knip.${event.action}`, 1, event.packageDirectory);
        if (event.checks !== undefined) {
          assert.equal(event.action, 'reused', 'Knip checks require reuse');
          count('knip.checks', event.checks, event.packageDirectory);
        }
        if (
          event.input?.via === 'stamp' &&
          event.input.before === 'missing' &&
          event.input.after === 'untracked'
        )
          count('knip.missing-untracked', 1, event.packageDirectory);
        continue;
      }
      case 'knip-select': {
        elapsed('knip.selection', event.durationUs);
        continue;
      }
      case 'client-knip-package': {
        count(`knip.${event.outcome}`, 1, event.directory);
        if (event.outcome !== 'local-reuse') {
          count('knip.calls', 1, event.directory);
          assert.ok(event.durationUs !== undefined, 'missing Knip duration');
          elapsed('knip.duration-sum', event.durationUs, event.directory);
        }
        continue;
      }
    }
  }
  for (const [kind, missing] of Object.entries(remaining))
    assert.equal(missing, 0, `inconsistent ${name} work counts for ${kind}`);
}

function project(metrics: Metrics, profile: Profile) {
  const { local, daemonStatus, daemon } = profile.incremental;
  assert.equal(
    daemonStatus,
    daemon ? 'received' : 'not-requested',
    'missing daemon stream',
  );
  metrics.add(
    'command.invocation',
    'us',
    profile.invocation.commandInvocationUs,
  );
  workIntervals(metrics, profile);
  streamMetrics(metrics, 'local', local);
  if (daemon) streamMetrics(metrics, 'daemon', daemon);
  transport(metrics, profile);
}

export function profileMetrics(profile: Profile): PerformanceMetric[] {
  const metrics = new Metrics();
  project(metrics, profile);
  return metrics.results();
}

export function performanceMetrics(step: StepRecord): PerformanceMetric[] {
  const { capture, profile } = step;
  assert.ok(capture, 'missing command capture, record a new history');
  // Two incomplete sides can otherwise agree and silently drop every
  // save-to-result comparison. Only scripted edits have a save boundary.
  if (step.changes.length > 0)
    assert.ok(capture.saveToLaunchUs !== undefined, 'missing save boundary');
  // Scripted checks always pass --verbose. A command that produced tasks
  // must have feedback, even if both recordings lost the same timestamps.
  if (profile.tasks.length > 0)
    assert.ok(capture.firstResultUs !== undefined, 'missing first result time');
  if (capture.firstOutputUs !== undefined)
    assert.ok(
      capture.firstOutputUs <= step.wallUs,
      'first output after command completion',
    );
  if (capture.firstResultUs !== undefined)
    assert.ok(
      capture.firstOutputUs !== undefined &&
        capture.firstOutputUs <= capture.firstResultUs &&
        capture.firstResultUs <= step.wallUs,
      'invalid first result time',
    );
  const isExpectedDaemon = step.mode === 'daemon' && !step.verdict.rejection;
  assert.equal(
    profile.incremental.daemonStatus,
    isExpectedDaemon ? 'received' : 'not-requested',
    'unexpected daemon status',
  );
  if (isExpectedDaemon)
    assert.ok(
      profile.incremental.local.events.some(
        ({ event }) => event.kind === 'client-summary',
      ),
      'missing CLI transport summary',
    );
  const metrics = new Metrics();
  project(metrics, profile);
  metrics.add('command.wall', 'us', step.wallUs);
  if (capture.firstOutputUs !== undefined)
    metrics.add('command.first-output', 'us', capture.firstOutputUs);
  if (capture.firstResultUs !== undefined)
    metrics.add('command.first-result', 'us', capture.firstResultUs);
  if (capture.saveToLaunchUs !== undefined) {
    assert.ok(step.changes.length > 0, 'unexpected save boundary');
    const gap = capture.saveToLaunchUs;
    metrics.add('command.save-to-launch', 'us', gap);
    metrics.add('command.save-to-exit', 'us', gap + step.wallUs);
    if (capture.firstOutputUs !== undefined)
      metrics.add('command.save-to-output', 'us', gap + capture.firstOutputUs);
    if (capture.firstResultUs !== undefined)
      metrics.add('command.save-to-result', 'us', gap + capture.firstResultUs);
  }
  metrics.add('disk.cache.files', 'count', capture.cacheFiles);
  metrics.add('disk.cache.bytes', 'bytes', capture.cacheBytes);
  return metrics.results();
}
