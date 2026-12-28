import { compareCodeUnits } from '#utils/collections';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import type { IncrementalEvent } from '../../src/application/analysis/incremental-trace';
import { isWorkTraceEvent } from '../../src/profiling/incremental-work';
import type { Recording, StepRecord } from './record';
import {
  type CheckedStep,
  type CheckedTrace,
  events,
  type RuleExecution,
  TraceHistory,
} from './trace-contract';

export interface Difference {
  suite: string;
  step: string;
  facet: string;
  removed: string[];
  added: string[];
}

function comparisonKey(event: IncrementalEvent) {
  // Journal multiplicity and absolute version IDs depend on watcher delivery.
  // The contract validates links before we drop those run-local identities.
  return JSON.stringify(event, (key, value: unknown) => {
    const isOmit =
      (event.kind === 'journal' && key === 'event') ||
      // Durations in the measured frames also change the encoded lengths.
      (event.kind === 'client-summary' && key === 'ipcBytes') ||
      key.endsWith('Us') ||
      (key === 'from' && event.kind === 'batch-start') ||
      [
        'request',
        'invocation',
        'generation',
        'commitId',
        'previousCommitId',
        'version',
        'consumedThrough',
        'changeVersion',
        'journal',
      ].includes(key);
    if (
      event.kind === 'config-dependencies' &&
      (key === 'extended' || key === 'references')
    )
      return value;
    return isOmit
      ? undefined
      : Array.isArray(value) && value.every((item) => typeof item === 'string')
        ? [...value].sort(compareCodeUnits)
        : value;
  });
}

function ruleKey({
  rule,
  target,
  memo,
  delivery,
  callback,
  validation,
  report,
  publication,
}: RuleExecution) {
  const inputs =
    memo.kind === 'memo'
      ? memo.versions.map((version) => {
          const prior = memo.previous?.find(
            (p) => p.kind === version.kind && p.target === version.target,
          );
          return {
            kind: version.kind,
            target: version.target,
            state: prior
              ? prior.commitId === version.commitId
                ? 'same'
                : 'changed'
              : 'new',
          };
        })
      : undefined;
  return JSON.stringify({
    rule,
    target,
    inputs,
    decision: memo.kind === 'memo' ? memo.decision : 'error',
    reason: memo.kind === 'memo' ? memo.reason : memo.stage,
    clientHasPrimary: memo.kind === 'memo' ? memo.clientHasPrimary : undefined,
    payload: memo.kind === 'memo' ? memo.payload : undefined,
    policy:
      memo.kind === 'memo' && memo.policy
        ? memo.policy === memo.previousPolicy
          ? 'same'
          : memo.previousPolicy
            ? 'changed'
            : 'new'
        : undefined,
    delivery: comparisonKey(delivery),
    callback: comparisonKey(callback),
    validation: validation && comparisonKey(validation),
    receipt: report && comparisonKey(report),
    publication: publication && comparisonKey(publication),
  });
}

// A save can produce a delete/create pair, a single creation or an update.
// Only collapse a replacement scripted within this step when the watcher
// also saw the file return. In particular, a final deletion remains visible.
function replacements({ step, daemon }: Pick<CheckedStep, 'step' | 'daemon'>) {
  const result = new Set<string>();
  const removed = new Set<string>();
  for (const change of step.changes) {
    if (change.action === 'delete') {
      removed.add(change.file);
      result.delete(change.file);
    } else if (change.action === 'add' && removed.has(change.file))
      result.add(change.file);
  }
  if (result.size > 0) {
    const journal = events(daemon, 'journal');
    for (const file of result) {
      const last = journal.findLast(
        (entry) => entry.file === file && !entry.viaExtends,
      );
      if (last?.effective !== 'created' && last?.effective !== 'updated')
        result.delete(file);
    }
  }
  return result;
}

// A write alone cannot establish creation. Require an independent root
// arrival in the consuming batch, or a reset that retired the entire range
// before any work. Only apply this to a single successful foreground batch.
function additionEvidence(rows: CheckedStep['daemon']) {
  const admission = rows.find((row) => row.event.kind !== 'journal')?.event;
  if (admission?.kind !== 'command-admitted') return null;
  const [start, another] = events(rows, 'batch-start');
  if (
    !start ||
    another ||
    start.trigger !== 'foreground' ||
    events(rows, 'batch-end')[0]?.status !== 'committed'
  )
    return null;

  const isReset = events(rows, 'workspace-bound')[0]?.reset;
  const isRetired =
    isReset && start.baseline && start.from >= admission.version;
  const arrivals = events(rows, 'project-probes').flatMap(
    (probe) => probe.ownership,
  );
  return (file: string, version: number) =>
    version <= admission.version &&
    (isRetired ||
      (!isReset &&
        !start.baseline &&
        !start.contentOnly &&
        !start.overflow &&
        version > start.from &&
        version <= start.version &&
        start.files.includes(file) &&
        arrivals.some(
          (owner) =>
            owner.path === file &&
            owner.previous.length === 0 &&
            owner.current.length > 0,
        )));
}

// A single create can arrive as create followed by write before any other
// activity. Keep both deliveries for sequence validation and watcher diffs.
export function comparisonRows(
  rows: CheckedStep['daemon'],
  changes: StepRecord['changes'],
) {
  let previous: (typeof rows)[number] | undefined;
  const filtered = rows.filter((row) => {
    const first = previous?.event;
    const next = row.event;
    if (
      first?.kind === 'journal' &&
      first.event === 'created' &&
      first.effective === 'created' &&
      !first.observed &&
      !first.viaExtends &&
      next.kind === 'journal' &&
      next.event === 'updated' &&
      next.effective === 'updated' &&
      !next.observed &&
      !next.viaExtends &&
      next.file === first.file &&
      row.batch === previous?.batch
    ) {
      const writes = changes.filter((change) => change.file === next.file);
      if (writes.length === 1 && writes[0]!.action === 'add') return false;
    }
    previous = row;
    return true;
  });

  const confirmsAdd = additionEvidence(rows);
  if (!confirmsAdd) return filtered;
  const journal = events(rows, 'journal');
  return filtered.map((row) => {
    const { event } = row;
    if (
      event.kind !== 'journal' ||
      event.event !== 'updated' ||
      event.effective !== 'updated' ||
      event.observed ||
      event.viaExtends ||
      !event.file ||
      !confirmsAdd(event.file, event.version)
    )
      return row;
    const writes = changes.filter((change) => change.file === event.file);
    return writes.length === 1 &&
      writes[0]!.action === 'add' &&
      journal.filter((entry) => entry.file === event.file).length === 1
      ? { ...row, event: { ...event, effective: 'created' as const } }
      : row;
  });
}

// Preserve raw deliveries and probe costs in the evidence. Some watchers
// classify a write to an existing file as creation. A first-hit set probe
// can also exit earlier if the same batch arrived in a different order.
function facets(
  { step, local, daemon, requests }: CheckedStep,
  deleted: Set<string>,
) {
  const recreated = replacements({ step, daemon });
  const restored = new Set<string>();
  const journal = events(daemon, 'journal');
  for (const change of step.changes) {
    const { file } = change;
    if (change.action === 'add' && deleted.has(file)) restored.add(file);
    if (
      change.action === 'delete' &&
      journal.findLast((entry) => entry.file === file && !entry.viaExtends)
        ?.effective === 'deleted'
    )
      deleted.add(file);
    else deleted.delete(file);
  }
  const result = new Map<string, string[]>([
    [
      'input',
      [
        JSON.stringify([
          step.history,
          step.changes,
          step.mode,
          step.lane,
          step.force,
        ]),
      ],
    ],
    ['verdict', [JSON.stringify(step.verdict)]],
    ['cold', step.cold ? [JSON.stringify(step.cold)] : []],
    ['tasks', step.profile.tasks.map((t) => JSON.stringify(t))],
    ['memo', requests.map(ruleKey)],
  ]);
  for (const [side, rows] of [
    // Work-only events still participate in the trace sequence, but only
    // the performance gate judges their quantities, timing and targets.
    ['client', local.filter(({ event }) => !isWorkTraceEvent(event))],
    [
      'daemon',
      comparisonRows(
        daemon.filter(({ event }) => !isWorkTraceEvent(event)),
        step.changes,
      ),
    ],
  ] as const) {
    let batchFiles: string[] = [];
    let variableChecks = 0;
    for (const row of rows) {
      const { batch } = row;
      let { event } = row;
      if (event.kind === 'batch-start') {
        batchFiles = event.contentOnly ? [] : event.files;
        variableChecks = 0;
      } else if (event.kind === 'project-plan' && event.lookup) {
        const hit = event.evidence.find((item) => item.reason === 'lookup');
        if (hit && batchFiles.includes(hit.path)) {
          // TraceHistory verifies the exact probe ordinal and the sum.
          variableChecks += event.lookup.checked - 1;
          event = { ...event, lookup: { ...event.lookup, checked: 1 } };
        }
      } else if (event.kind === 'batch-end' && event.summary) {
        event = {
          ...event,
          summary: {
            ...event.summary,
            lookups: event.summary.lookups - variableChecks,
          },
        };
      } else if (event.kind === 'journal') {
        const { file } = event;
        if (
          file &&
          !event.viaExtends &&
          (((event.effective === 'created' || event.effective === 'deleted') &&
            recreated.has(file)) ||
            (event.effective === 'created' &&
              step.changes.some(
                (change) => change.file === file && change.action === 'edit',
              )))
        )
          event = { ...event, effective: 'updated' };
        // Re-creating a watched file after an earlier, observed deletion may
        // arrive as an update. Keep a misclassified creation distinguishable.
        else if (
          file &&
          !event.viaExtends &&
          restored.has(file) &&
          event.event === 'updated' &&
          event.effective === 'updated'
        )
          event = { ...event, effective: 'created' };
      }
      if (
        event.kind.startsWith('memo') ||
        (event.kind === 'governance-validation' && event.request) ||
        ['client-request', 'client-delivery', 'client-callback'].includes(
          event.kind,
        )
      )
        continue;
      const key = `${side}.${event.kind}`;
      const values = result.get(key) ?? [];
      const entry = `${batch ?? '-'} ${comparisonKey(event)}`;
      if (event.kind !== 'journal' || !values.includes(entry))
        values.push(entry);
      result.set(key, values);
    }
  }
  return result;
}

function verifyHistory(history: TraceHistory, step: StepRecord, side: string) {
  try {
    return history.check(step);
  } catch (error) {
    throw new Error(
      `${side}/${step.id}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

// Keep multiplicities. An extra identical request is still extra work.
function minus(left: string[], right: string[]) {
  const remaining = new Map<string, number>();
  for (const value of right)
    remaining.set(value, (remaining.get(value) ?? 0) + 1);
  return left.filter((value) => {
    const count = remaining.get(value) ?? 0;
    if (count === 0) return true;
    remaining.set(value, count - 1);
    return false;
  });
}

export function compareRecordings(
  before: Recording,
  after: Recording,
  variations?: Difference[],
): Difference[] {
  assert.equal(before.suite, after.suite, 'different workloads');
  assert.ok(
    before.steps.length > 0 &&
      isDeepStrictEqual(
        before.steps.map((step) => step.id),
        after.steps.map((step) => step.id),
      ),
    'missing or reordered steps',
  );
  const left = new TraceHistory();
  const right = new TraceHistory();
  const removedBefore = new Set<string>();
  const removedAfter = new Set<string>();
  const changes: Difference[] = [];
  for (const [index, step] of before.steps.entries()) {
    const other = after.steps[index]!;
    assert.equal(
      other.history,
      step.history,
      `different edit history for ${step.id}`,
    );
    const previous = verifyHistory(left, step, 'before');
    const currentStep = verifyHistory(right, other, 'after');
    const a = facets(previous, removedBefore);
    const b = facets(currentStep, removedAfter);
    if (variations) {
      const deliveries = (record: CheckedStep) =>
        events(record.daemon, 'journal').map(
          ({ file, event, effective, observed, viaExtends }) =>
            JSON.stringify({ file, event, effective, observed, viaExtends }),
        );
      const probes = (record: CheckedStep) =>
        events(record.daemon, 'batch-end').map((event) =>
          String(event.summary?.lookups),
        );
      for (const [facet, read] of [
        ['watcher', deliveries],
        ['lookupChecks', probes],
      ] as const) {
        const old = read(previous);
        const current = read(currentStep);
        const removed = minus(old, current);
        const added = minus(current, old);
        if (removed.length > 0 || added.length > 0)
          variations.push({
            suite: before.suite,
            step: step.id,
            facet,
            removed,
            added,
          });
      }
    }
    const keys = new Set([...a.keys(), ...b.keys()]);
    for (const facet of keys) {
      const old = a.get(facet) ?? [];
      const current = b.get(facet) ?? [];
      const removed = minus(old, current);
      const added = minus(current, old);
      if (removed.length > 0 || added.length > 0)
        changes.push({
          suite: before.suite,
          step: step.id,
          facet,
          removed,
          added,
        });
    }
  }
  return changes;
}

export function summarize({ step, ...trace }: CheckedStep) {
  return {
    id: step.id,
    mode: step.mode,
    lane: step.lane,
    changes: step.changes,
    exit: step.verdict.exit,
    checkerExits: step.verdict.checkerExits,
    coldCheckerExits: step.cold?.checkerExits,
    wallUs: step.wallUs,
    capture: step.capture,
    resources: {
      local: step.profile.incremental.local.usage,
      daemon: step.profile.incremental.daemon?.usage,
    },
    commandUs: step.profile.invocation.commandInvocationUs,
    ...summarizeTrace(trace),
  };
}

export function summarizeTrace({
  daemon,
  local,
  requests,
  cancelled,
}: CheckedTrace) {
  const all = [...daemon, ...local];
  const cells = events(daemon, 'project-result');
  const attempts = events(daemon, 'batch-end');
  const decisions = requests.map(
    ({ rule, target, memo, delivery, callback, report, publication }) => ({
      rule,
      target,
      decision: memo.kind === 'memo' ? memo.decision : 'error',
      reason: memo.kind === 'memo' ? memo.reason : memo.stage,
      request: memo.request,
      outcome: callback.outcome,
      hitFiles: callback.hitFiles,
      dirtyFiles: callback.dirtyFiles,
      receipt: report?.status,
      accepted: report?.accepted,
      reportReason: report?.reason,
      pending: report?.pending,
      inputs: memo.kind === 'memo' ? memo.versions : undefined,
      previous: memo.kind === 'memo' ? memo.previous : undefined,
      publication: publication?.action,
      lookupUs: memo.kind === 'memo' ? memo.lookupUs : undefined,
      serviceUs: memo.durationUs,
      rpcUs: delivery.rpcUs,
      callbackUs: callback.durationUs,
    }),
  );
  return {
    measuredWork: {
      local: local.flatMap(({ event }) =>
        isWorkTraceEvent(event) ? [event] : [],
      ),
      daemon: daemon.flatMap(({ event }) =>
        isWorkTraceEvent(event) ? [event] : [],
      ),
    },
    transport: events(local, 'client-summary')[0],
    fallback: events(local, 'daemon-fallback')[0],
    journal: events(daemon, 'journal'),
    binding: events(daemon, 'workspace-bound'),
    starts: events(daemon, 'batch-start'),
    attempts,
    publication: events(daemon, 'command-ended'),
    aborted: events(daemon, 'command-aborted'),
    cancelled,
    members: events(daemon, 'workspace-members'),
    dependencies: events(all, 'config-dependencies'),
    consumption: events(daemon, 'batch-consumed'),
    phases: events(daemon, 'analysis-phase'),
    projects: cells.map((cell) => ({
      config: cell.config,
      plan: cell.planned,
      actual: cell.action,
      sameSnapshot: cell.sameSnapshot,
      producer: cell.producer,
    })),
    probes: events(daemon, 'project-probes'),
    plans: events(daemon, 'project-plan'),
    checkpoints: events(daemon, 'source-checkpoint'),
    expansions: events(daemon, 'source-expansion'),
    programs: events(all, 'program-create').length,
    creations: events(all, 'program-create').map(
      ({ roots: _roots, ...program }) => program,
    ),
    referenceFacts: events(all, 'reference-facts'),
    cache: {
      local: events(local, 'cache-decision'),
      daemon: events(daemon, 'cache-decision'),
    },
    configParses: events(all, 'config-parse').length,
    callbacks: events(all, 'resolution-callback').length,
    reusedCallbacks: events(all, 'resolution-callback').filter(
      (r) => r.answer === 'receipt',
    ).length,
    typescriptCalls: events(all, 'native-module-resolution').reduce(
      (n, r) => n + r.typescriptCalls,
      0,
    ),
    edges: events(daemon, 'project-edges'),
    selections: events(daemon, 'facts-selection'),
    facts: events(daemon, 'facts'),
    factProjects: events(daemon, 'facts-project'),
    waves: events(daemon, 'facts-wave'),
    proof: events(daemon, 'proof-membership'),
    knip: events(daemon, 'knip-select'),
    knipPackages: events(daemon, 'knip-package'),
    knipClient: events(local, 'client-knip-package'),
    knipReports: events(daemon, 'knip-report'),
    knipPublications: events(daemon, 'knip-publication'),
    validations: events(daemon, 'governance-validation'),
    retirements: events(daemon, 'governance-retirement'),
    decisions,
  };
}
