import { compareCodeUnits } from '#utils/collections';
import assert from 'node:assert/strict';
import {
  a,
  app,
  b,
  c,
  d,
  initial,
  library,
  nested,
  tools,
  typedCompilation,
  withTools,
} from './fixture-projects';
import { type CheckedStep, events } from './trace-contract';

// A read-only Graph process recreates its view, including a second Program
// per importer for reference checks. Failed routes stop before that pass.
function diskGraph(suite: string, id: string) {
  if (suite === 'runtime-graph')
    return id === 'bad-import'
      ? { projects: initial, calls: 2 }
      : { projects: [a, a, b, c], calls: 4 };
  if (suite === 'chain-graph') {
    if (id === 'cycle') return { projects: initial, calls: 3 };
    if (id !== 'cut-edge' && id !== 'unlinked-change')
      return { projects: [a, a, b, b, c], calls: 4 };
  }
  switch (id) {
    case 'package-syntax': {
      return { projects: [], calls: 0 };
    }
    case 'config-syntax': {
      return { projects: [a, b], calls: 1 };
    }
    case 'ancestor-syntax':
    case 'extend-missing':
    case 'extend-cycle':
    case 'extend-deleted': {
      return { projects: [c], calls: 0 };
    }
    case 'mixed-failed': {
      return { projects: [d], calls: 0 };
    }
    case 'own-config-removed': {
      return { projects: [a, a, b], calls: 2 };
    }
    case 'broken-winner-added':
    case 'broken-winner-repeated':
    case 'ancestor-redirected':
    case 'nested-package': {
      return { projects: [a, b], calls: 1 };
    }
    case 'bad-import':
    case 'bad-specifier':
    case 'target-removed':
    case 'manifest-export':
    case 'manifest-removed':
    case 'own-config-excludes':
    case 'member-invalid-arrives':
    case 'member-invalid-repeated':
    case 'member-parent-missing':
    case 'preset-delete': {
      return { projects: initial, calls: 1 };
    }
    case 'batch-expand':
    case 'member-first-repair':
    case 'member-arrives':
    case 'member-rebound':
    case 'member-repaired':
    case 'mixed-add': {
      return { projects: [a, a, b, c, d], calls: 2 };
    }
    case 'nested-config-added':
    case 'nested-config-restored': {
      return { projects: [a, a, b, c, nested], calls: 2 };
    }
    case 'reference-missing': {
      return { projects: [a, b, app], calls: 1 };
    }
    case 'solution-enter':
    case 'reference-pruned': {
      return { projects: [a, a, b, app], calls: 2 };
    }
    case 'reference-appended':
    case 'reference-replaced': {
      return { projects: [a, a, b, app, library], calls: 2 };
    }
    default: {
      return { projects: [a, a, b, c], calls: 2 };
    }
  }
}

// Complete and Source reads can adopt the persisted compiler inventory.
// Removing a root may only retire rows. Count native calls separately from
// Programs, including the requests answered by restored receipts.
function diskCompilation(suite: string, step: CheckedStep['step']) {
  if (suite.startsWith('typed-')) return typedCompilation(step);
  const { lane, id } = step;
  if (lane === 'proof') return { projects: [], calls: 0 };
  if (lane === 'graph') return diskGraph(suite, id);
  switch (id) {
    case 'baseline': {
      const hasTwoRequests =
        suite.startsWith('chain-') || suite.startsWith('runtime-');
      return { projects: initial, calls: hasTwoRequests ? 2 : 1 };
    }
    case 'source-after-graph':
    case 'check-after-graph':
    case 'check-force':
    case 'same-parent':
    case 'config-recreated':
    case 'burst-repaired':
    case 'base-option':
    case 'extend-repaired':
    case 'policy-on':
    case 'policy-via-import':
    case 'policy-import-edit':
    case 'policy-restored':
    case 'cache-off':
    case 'cache-off-body':
    case 'cache-off-repeat':
    case 'batch-contract':
    case 'member-invalid-arrives':
    case 'member-invalid-repeated':
    case 'member-parent-missing':
    case 'mixed-repair': {
      return { projects: initial, calls: 1 };
    }
    case 'batch-expand':
    case 'member-rebound':
    case 'mixed-add': {
      const isRestored = id === 'member-rebound' && lane === 'source';
      return { projects: [...initial, d], calls: isRestored ? 0 : 1 };
    }
    case 'member-first-repair':
    case 'member-arrives':
    case 'member-repaired':
    case 'mixed-failed': {
      return { projects: [d], calls: 0 };
    }
    case 'config-corrected':
    case 'ancestor-syntax':
    case 'body':
    case 'source-added':
    case 'source-renamed':
    case 'own-config-added':
    case 'own-config-excludes':
    case 'leaf-body':
    case 'unlinked-change':
    case 'higher-priority-added':
    case 'higher-priority-removed':
    case 'ancestor-created':
    case 'ancestor-restored':
    case 'owner-returned':
    case 'preset-redirect':
    case 'preset-restore':
    case 'preset-delete':
    case 'cache-on':
    case 'same-config':
    case 'different-bytes':
    case 'function-created':
    case 'console-log':
    case 'log-removed':
    case 'ambient-created':
    case 'ambient-incompatible':
    case 'ambient-recreated':
    case 'ambient-detached':
    case 'source-recreated':
    case 'solution-exit':
    case 'extend-missing':
    case 'extend-cycle':
    case 'extend-deleted': {
      return { projects: [c], calls: 0 };
    }
    case 'solution-enter': {
      return { projects: [app], calls: 0 };
    }
    case 'reference-appended':
    case 'reference-replaced': {
      return { projects: [library], calls: 0 };
    }
    case 'reference-missing': {
      return lane === 'check'
        ? { projects: [], calls: 0 }
        : { projects: [a, b, app], calls: 1 };
    }
    case 'nested-config-added': {
      return { projects: [c, nested], calls: 0 };
    }
    case 'nested-config-restored': {
      return { projects: [nested], calls: 0 };
    }
    case 'dependency-body':
    case 'other-dependency':
    case 'cut-edge':
    case 'restore-edge':
    case 'source-after-check':
    case 'source-moved': {
      return { projects: [b], calls: id === 'restore-edge' ? 1 : 0 };
    }
    case 'cycle': {
      return { projects: [a, c], calls: 1 };
    }
    case 'repair': {
      if (suite.startsWith('chain-'))
        return { projects: lane === 'check' ? [a, c] : [c], calls: 0 };
      return { projects: [a, b], calls: 1 };
    }
    case 'importer-body':
    case 'same-query':
    case 'unrelated-root': {
      return { projects: [a], calls: 0 };
    }
    case 'path-redirect':
    case 'path-parent-edited':
    case 'path-overridden':
    case 'path-reordered':
    case 'inactive-path-edited':
    case 'path-detached':
    case 'bad-import':
    case 'bad-specifier':
    case 'relative-cross':
    case 'import-repaired':
    case 'target-removed':
    case 'dependency-redirected':
    case 'dependency-removed':
    case 'dependency-restored': {
      return { projects: [a], calls: 1 };
    }
    case 'config-syntax':
    case 'ancestor-corrected':
    case 'package-corrected':
    case 'extend-created':
    case 'extend-list':
    case 'extend-redirect':
    case 'provider-renamed':
    case 'provider-restored':
    case 'manifest-export':
    case 'manifest-repaired':
    case 'manifest-removed':
    case 'manifest-added':
    case 'broken-winner-added':
    case 'broken-winner-repeated':
    case 'ancestor-redirected':
    case 'same-package':
    case 'new-target': {
      return { projects: [a, b], calls: 1 };
    }
    case 'package-syntax':
    case 'source-deleted':
    case 'own-config-removed':
    case 'nested-config-removed':
    case 'nested-package':
    case 'nested-removed':
    case 'preset-recreate':
    case 'ambient-removed':
    case 'retired-ancestor-deleted':
    case 'broken-winner-removed':
    case 'member-departed':
    case 'delete-unrelated-root':
    case 'policy-added':
    case 'reference-pruned':
    case 'same-policy':
    case 'same-source':
    case 'check-hot':
    case 'recovery-hot':
    case 'hot': {
      return { projects: [], calls: 0 };
    }
    default: {
      return assert.fail(`No disk compilation contract for ${suite}/${id}`);
    }
  }
}

// Disk adoption of a parsed tsconfig is independent of Program creation.
// A body edit can keep all three projections. Adding a root or redirecting
// a parent can drop just one, even if no module needs to be resolved.
function diskProjections(
  suite: string,
  { lane, id }: CheckedStep['step'],
): {
  adopted: string[];
  rejected?: string[];
} {
  if (lane === 'graph') return { adopted: [] };
  if (suite.startsWith('typed-')) {
    if (id === 'baseline') return { adopted: [] };
    if (id === 'typed-drop-owner' || id === 'typed-restore-owner')
      return { adopted: initial };
    if (lane === 'proof')
      return id === 'typed-enable' || id === 'typed-repair'
        ? { adopted: initial, rejected: [tools] }
        : { adopted: withTools };
    return {
      adopted: [
        'hot',
        'relative-cross',
        'typed-edit-detached',
        'recovery-hot',
      ].includes(id)
        ? withTools
        : [],
    };
  }
  switch (id) {
    case 'baseline':
    case 'source-after-graph':
    case 'proof-after-source':
    case 'check-after-graph':
    case 'check-force':
    case 'proof-after-add':
    case 'cache-off':
    case 'cache-off-body':
    case 'cache-off-repeat':
    case 'package-syntax': {
      return { adopted: [] };
    }
    case 'base-option':
    case 'extend-repaired':
    case 'config-recreated': {
      return { adopted: [], rejected: initial };
    }
    case 'burst-repaired':
    case 'batch-expand':
    case 'batch-contract': {
      return { adopted: [], rejected: [a, c] };
    }
    case 'mixed-add':
    case 'mixed-failed':
    case 'mixed-repair': {
      if (lane === 'check') return { adopted: [] };
      const rejected =
        id === 'mixed-add' ? initial : [a, id === 'mixed-failed' ? d : c];
      return { adopted: [], rejected };
    }
    case 'policy-on': {
      return { adopted: lane === 'check' ? [] : initial };
    }
    case 'policy-via-import':
    case 'policy-import-edit':
    case 'policy-restored': {
      return { adopted: lane === 'proof' ? initial : [] };
    }
    case 'member-parent-missing': {
      return { adopted: initial, rejected: [d] };
    }
    case 'member-rebound':
    case 'member-repaired': {
      return {
        adopted:
          id === 'member-rebound' && lane === 'check' ? [] : [...initial, d],
      };
    }
    case 'reference-appended':
    case 'reference-pruned':
    case 'reference-replaced':
    case 'reference-missing': {
      return {
        adopted:
          id === 'reference-missing' && lane === 'check' ? [] : [a, b, app],
      };
    }
    case 'source-moved': {
      return { adopted: [a], rejected: [b, c] };
    }
    case 'ancestor-syntax':
    case 'extend-missing':
    case 'extend-created':
    case 'extend-list':
    case 'extend-cycle':
    case 'extend-redirect':
    case 'extend-deleted': {
      return { adopted: [c], rejected: [a, b] };
    }
    case 'unrelated-root':
    case 'delete-unrelated-root':
    case 'path-redirect':
    case 'path-parent-edited':
    case 'path-overridden':
    case 'path-reordered':
    case 'inactive-path-edited':
    case 'path-detached': {
      return { adopted: [b, c], rejected: [a] };
    }
    case 'dependency-removed':
    case 'dependency-redirected':
    case 'dependency-restored': {
      return { adopted: [b, c] };
    }
    case 'repair': {
      return { adopted: suite.startsWith('chain-') ? initial : [a, c] };
    }
    case 'target-removed': {
      return { adopted: [a, c], rejected: [b] };
    }
    case 'new-target':
    case 'manifest-export':
    case 'manifest-repaired':
    case 'manifest-removed':
    case 'manifest-added':
    case 'provider-renamed':
    case 'provider-restored':
    case 'same-package':
    case 'package-corrected': {
      return { adopted: [a, c] };
    }
    case 'higher-priority-added':
    case 'higher-priority-removed':
    case 'broken-winner-added':
    case 'broken-winner-repeated':
    case 'ancestor-redirected':
    case 'ancestor-created':
    case 'ancestor-restored':
    case 'source-added':
    case 'source-renamed':
    case 'source-deleted':
    case 'own-config-excludes':
    case 'nested-config-added':
    case 'owner-returned':
    case 'preset-redirect':
    case 'preset-restore':
    case 'preset-delete':
    case 'ambient-created':
    case 'ambient-removed':
    case 'ambient-recreated':
    case 'ambient-detached': {
      return { adopted: [a, b], rejected: [c] };
    }
    case 'own-config-removed':
    case 'own-config-added':
    case 'nested-package':
    case 'solution-enter':
    case 'solution-exit':
    case 'config-syntax': {
      return { adopted: [a, b] };
    }
    default: {
      return { adopted: initial };
    }
  }
}

export function expectDisk(
  suite: string,
  { step, local, requests }: CheckedStep,
) {
  const { lane, id } = step;
  assert.equal(requests.length, 0, 'cross-process replay used Daemon Memo');
  const decisions = events(local, 'cache-decision');
  const { adopted, rejected = [] } = diskProjections(suite, step);
  const histories = Map.groupBy(
    decisions.filter((event) => event.layer === 'resolved-config-projection'),
    (event) => event.subject,
  );
  assert.deepEqual(
    new Set(histories.keys()),
    new Set([...adopted, ...rejected]),
    'wrong persisted config projection scope',
  );
  // A missing lookup and a rejection can both cause a live parse. Only
  // rejection proves the old projection was found and its inputs checked.
  for (const [config, history] of histories) {
    assert.ok(config);
    const isAdopted = adopted.includes(config);
    assert.deepEqual(
      history.map(({ stage, outcome }) => [stage, outcome]),
      [
        ['lookup', 'found'],
        ['admission', isAdopted ? 'admitted' : 'rejected'],
        ['adoption', isAdopted ? 'adopted' : 'not-adopted'],
      ],
      `wrong projection decision for ${config}`,
    );
    if (isAdopted) assert.equal(history[2]!.origin, 'prior-disk', config);
    else
      assert.deepEqual(
        history[1]!.causes,
        ['projection-input-changed'],
        `wrong projection rejection for ${config}`,
      );
  }
  const files = events(local, 'client-source-file');
  const graphProjects = events(local, 'client-graph-project');
  const programs = events(local, 'program-create');
  if (lane !== 'check' && lane !== 'source')
    assert.equal(files.length, 0, 'unrelated source file checks');
  if (lane !== 'check' && lane !== 'graph')
    assert.equal(graphProjects.length, 0, 'unrelated Graph checks');
  if (lane !== 'check' && lane !== 'proof')
    assert.equal(
      events(local, 'client-proof-coverage').length,
      0,
      'unrelated coverage checks',
    );
  if (id === 'member-arrives')
    assert.ok(
      events(local, 'config-parse').some((event) => event.config === d),
      'fresh process missed workspace member',
    );
  if (
    (id === 'importer-body' || id === 'same-query') &&
    (lane === 'source' || lane === 'check')
  ) {
    assert.deepEqual(
      events(local, 'resolution-callback')
        .filter((event) => event.channel === 'module')
        .map((event) => [event.answer, event.calls]),
      [['receipt', 0]],
      'lost restored query receipt',
    );
    assert.equal(events(local, 'native-module-resolution').length, 0);
  }
  const { projects, calls } = diskCompilation(suite, step);
  assert.deepEqual(
    programs.map((program) => program.config).sort(compareCodeUnits),
    [...projects].sort(compareCodeUnits),
    'wrong persisted Program scope',
  );
  assert.equal(
    events(local, 'native-module-resolution').reduce(
      (sum, event) => sum + event.typescriptCalls,
      0,
    ),
    calls,
    'wrong number of native resolutions',
  );
  if (id !== 'hot') return;
  if (lane === 'check' || lane === 'source')
    assert.ok(
      decisions.some(
        (event) =>
          event.layer === 'analysis-snapshot' && event.outcome === 'adopted',
      ),
      'no disk adoption',
    );
  if (lane === 'graph' || lane === 'check') {
    assert.equal(
      graphProjects.length,
      suite.startsWith('typed-') ? 8 : 6,
      'incomplete Graph project inventory',
    );
    assert.ok(
      graphProjects.every((event) => event.outcome === 'local-reuse'),
      'lost local Graph reuse',
    );
  }
  if (lane === 'source' || lane === 'check') {
    assert.ok(
      files.length > 0 && files.every((event) => event.outcome === 'hit'),
      'lost local Source reuse',
    );
  }
}
