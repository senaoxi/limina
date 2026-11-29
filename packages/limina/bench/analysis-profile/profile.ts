import assert from 'node:assert/strict';
import type { AnalysisProfile } from '../../src/application/analysis/observability';
import { isSemanticFactLayer } from '../../src/application/analysis/observability-summary';
import { firstPreparation } from '../cli-benchmark';
import type { Scenario } from './fixture';

function hasWarmAdoption(
  profile: AnalysisProfile,
  basis: readonly string[],
  isRestored: boolean,
) {
  const decisions = new Map(profile.decisions.map((d) => [d.id, d]));
  const roots = basis
    .map((id) => decisions.get(id))
    .filter(
      (d) =>
        d?.layer === (isRestored ? 'analysis-graph' : 'native-context') &&
        d.outcome === 'adopted',
    );
  if (isRestored) return roots.some((d) => d?.origin === 'prior-disk');
  const pending = roots.flatMap((d) => (d ? [d.id] : []));
  const seen = new Set<string>();
  while (pending.length > 0) {
    const id = pending.pop()!;
    const decision = decisions.get(id);
    if (!decision || seen.has(id)) continue;
    seen.add(id);
    if (
      isSemanticFactLayer(decision.layer) &&
      decision.outcome === 'adopted' &&
      (decision.origin === 'prior-disk' || decision.origin === 'mixed')
    )
      return true;
    pending.push(...(decision.basis ?? []));
    const causes = decision.causes ?? [];
    for (const cause of causes)
      if (cause.decision) pending.push(cause.decision);
  }
  return false;
}

export function checkedProfile(profile: AnalysisProfile, scenario: Scenario) {
  assert.ok(
    profile.schemaVersion === 2 &&
      profile.invocation.result === 'passed' &&
      profile.projects.length > 0,
    'expected a successful version 2 analysis profile',
  );
  const { summary, invocation } = profile;
  const {
    firstCompleteGraphPrepared: prepared,
    firstCompleteReceiptCommittedUs: receipt,
  } = summary;
  assert.ok(
    prepared &&
      receipt != null &&
      prepared.atUs >= 0 &&
      prepared.atUs <= receipt &&
      receipt <= invocation.commandInvocationUs,
    'missing or invalid complete materialization receipt timing',
  );
  assert.deepEqual(
    prepared,
    firstPreparation(profile),
    'first complete preparation does not match the recorded graph gate and time',
  );
  const matches = profile.graphs.filter(
    (g) =>
      g.purpose === 'complete' &&
      (g.source === 'computed' || g.source === 'restored') &&
      g.receipt?.atUs === receipt,
  );
  assert.equal(
    matches.length,
    1,
    'expected a complete graph for the first materialization receipt',
  );
  const [graph] = matches;
  const row = summary.graphModes.find((g) => g.graph === graph.id);
  const states = new Map(summary.projectRows.map((p) => [p.project, p.state]));
  const projectStates = Object.fromEntries(
    profile.projects
      .filter((p) => p.role === 'source')
      .map((p) => {
        const state = states.get(p.id);
        assert.ok(state, `missing project state for ${p.path}`);
        return [p.path, state];
      }),
  );
  const isRestored = graph.source === 'restored';
  if (scenario === 'warm' || scenario === 'concurrent') {
    assert.ok(
      row?.mode === 'warm' && hasWarmAdoption(profile, row.basis, isRestored),
      'missing prior-disk semantic adoption',
    );
    const state = isRestored ? 'covered-by-graph' : 'restored';
    assert.deepEqual(projectStates, {
      'a/tsconfig.json': state,
      'b/tsconfig.json': state,
    });
  } else {
    assert.equal(graph.source, 'computed');
    if (scenario === 'cold') {
      assert.equal(row?.mode, 'cold');
      assert.deepEqual(projectStates, {
        'a/tsconfig.json': 'rebuilt',
        'b/tsconfig.json': 'rebuilt',
      });
    } else if (scenario === 'changed') {
      assert.equal(projectStates['b/tsconfig.json'], 'rebuilt');
    } else {
      assert.ok(
        profile.work.some(
          (w) =>
            w.op === 'vue-program-create' &&
            (w.end === 'performed' || w.end === 'computed'),
        ),
        'framework revalidation did not perform a Vue Program operation',
      );
    }
  }
  return {
    id: invocation.id,
    mode: summary.mode,
    commandUs: invocation.commandInvocationUs,
    firstPrepared: prepared,
    firstReceiptUs: receipt,
    projects: profile.projects.length,
    graphs: profile.graphs.map((g) => ({
      purpose: g.purpose ?? null,
      source: g.source ?? null,
    })),
  };
}
