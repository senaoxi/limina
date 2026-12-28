import { compareCodeUnits } from '#utils/collections';
import assert from 'node:assert/strict';
import type { GovernanceSubtaskId } from '../../src/governance/subscriptions';
import { expectDisk } from './disk-contract';
import {
  a,
  app,
  b,
  c,
  d,
  hasTypedPolicy,
  initial,
  library,
  nested,
  tools,
  typedCompilation,
  withTools,
} from './fixture-projects';
import type { Verdict } from './record';
import { type CheckedStep, type EventOf, events } from './trace-contract';

const graphRules = [
  'graph:routes',
  'graph:project-references',
  'graph:reference-completeness',
] as const;
const coverage = 'proof:source-coverage';
const targeted = (rule: GovernanceSubtaskId, target: string) =>
  `${rule}@${target}`;
const imports = (target: string) => targeted('source:import-authority', target);
const membership = (target: string) => [
  targeted('source:tsconfig-scope', target),
  targeted('source:project-ownership', target),
];
const sourceInventory = [
  'source:routes',
  'source:import-policy',
  ...initial.map(imports),
];
const uncovered = 'LIMINA_PROOF_UNCOVERED_SOURCE_FILE';
const unresolved = 'LIMINA_GRAPH_WORKSPACE_IMPORT_UNRESOLVED';

export function coldAgreement({
  checkerExits: _checkerExits,
  ...diagnostics
}: Verdict) {
  return diagnostics;
}

function expectVerdict({ step }: CheckedStep) {
  const { cold, verdict, id, lane } = step;
  if (cold)
    assert.deepEqual(
      coldAgreement(verdict),
      coldAgreement(cold),
      'incremental verdict differs from a fresh workspace',
    );
  const expected: string[] = [];
  const isGraph = lane === 'check' || lane === 'graph';
  const isSource = lane === 'check' || lane === 'source';
  const isProof = lane === 'check' || lane === 'proof';
  switch (id) {
    case 'own-config-excludes': {
      if (isGraph) expected.push('LIMINA_GRAPH_CHECK_FAILED', 'TS18003');
      if (isProof) expected.push(uncovered);
      break;
    }
    case 'own-config-removed':
    case 'reference-pruned':
    case 'preset-redirect':
    case 'higher-priority-added':
    case 'ancestor-created':
    case 'nested-config-removed': {
      if (isProof) expected.push(uncovered);
      break;
    }
    case 'reference-missing': {
      expected.push('LIMINA_GRAPH_PREPARE_FAILED');
      assert.ok(
        verdict.issues.some((issue) =>
          issue.includes('reference: ./tsconfig.gone.json'),
        ),
        'missing original solution reference',
      );
      break;
    }
    case 'extend-missing':
    case 'member-parent-missing':
    case 'member-invalid-arrives':
    case 'member-invalid-repeated':
    case 'extend-deleted':
    case 'mixed-failed':
    case 'ancestor-redirected':
    case 'broken-winner-added':
    case 'broken-winner-repeated': {
      expected.push('LIMINA_GRAPH_PREPARE_FAILED', 'TS5083');
      break;
    }
    case 'package-syntax': {
      expected.push(
        lane === 'check'
          ? 'LIMINA_WORKSPACE_VALIDATION_FAILED'
          : `LIMINA_${lane.toUpperCase()}_CHECK_FAILED`,
      );
      break;
    }
    case 'config-syntax':
    case 'ancestor-syntax':
    case 'extend-cycle': {
      expected.push(
        lane === 'check'
          ? 'LIMINA_CORE_ANALYZE_FAILED'
          : `LIMINA_${lane.toUpperCase()}_CHECK_FAILED`,
        id === 'config-syntax'
          ? 'TS1005'
          : id === 'ancestor-syntax'
            ? 'TS1109'
            : 'TS18000',
      );
      break;
    }
    case 'bad-import':
    case 'bad-specifier': {
      if (isGraph) expected.push(unresolved);
      if (isSource) expected.push('LIMINA_SOURCE_PACKAGE_SUBPATH_NOT_EXPORTED');
      if (lane === 'check') expected.push('LIMINA_CHECKER_BUILD_FAILED');
      break;
    }
    case 'manifest-export':
    case 'target-removed': {
      if (isGraph) expected.push(unresolved);
      if (lane === 'check') expected.push('LIMINA_CHECKER_BUILD_FAILED');
      break;
    }
    case 'ambient-incompatible':
    case 'ambient-removed':
    case 'manifest-removed': {
      if (lane === 'check') expected.push('LIMINA_CHECKER_BUILD_FAILED');
      break;
    }
    case 'nested-package':
    case 'preset-delete': {
      expected.push('LIMINA_GRAPH_SOURCE_PACKAGE_SCOPE_MISMATCH');
      break;
    }
    case 'typed-drop-owner': {
      if (isProof) {
        expected.push(uncovered);
        const issues = verdict.issues.filter((issue) =>
          issue.includes(uncovered),
        );
        assert.equal(issues.length, 2, 'typed config coverage count');
        for (const path of ['limina.config.ts', 'shared/policy.ts'])
          assert.ok(
            issues.some((issue) => issue.includes(`"filePath":"${path}"`)),
            `missing coverage issue for ${path}`,
          );
      }
      break;
    }
    case 'typed-edit-loaded':
    case 'typed-reload':
    case 'policy-on':
    case 'policy-import-edit': {
      if (isSource)
        expected.push('LIMINA_SOURCE_RELATIVE_IMPORT_ESCAPES_SCOPE');
      break;
    }
    case 'policy-syntax-error':
    case 'policy-deleted': {
      assert.equal(
        verdict.rejection,
        id === 'policy-deleted' ? 'missing-config' : 'config-syntax',
      );
      assert.equal(verdict.exit, 1);
      return null;
    }
    case 'cycle': {
      if (lane !== 'proof') expected.push('LIMINA_GRAPH_REFERENCE_CYCLE');
      break;
    }
    case 'dependency-removed':
    case 'dependency-redirected': {
      if (isSource) expected.push('LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED');
      if (isGraph)
        expected.push('LIMINA_GRAPH_WORKSPACE_DEPENDENCY_UNDECLARED');
      break;
    }
    case 'path-redirect':
    case 'path-overridden':
    case 'provider-renamed': {
      if (isGraph)
        expected.push('LIMINA_GRAPH_WORKSPACE_DEPENDENCY_UNDECLARED');
      break;
    }
  }
  return expected;
}

type Action = EventOf<'project-result'>['action'];

// These are fixture contracts, independent of the scheduler's reason codes.
// The untouched complement must keep the very same project snapshots.
function projectScope(
  { daemon, step }: CheckedStep,
  changes: Partial<Record<Action, string[]>>,
  prior = initial,
) {
  if (step.lane === 'proof') return;
  const actions = new Map<string, Action>(
    prior.map((config) => [config, 'reused']),
  );
  for (const [action, configs] of Object.entries(changes)) {
    for (const config of configs) actions.set(config, action as Action);
  }
  const actual = events(daemon, 'project-result');
  assert.equal(actual.length, actions.size, 'project result count');
  assert.deepEqual(
    new Map(actual.map((p) => [p.config, p.action])),
    actions,
    'project invalidation scope',
  );
  for (const program of events(daemon, 'program-create')) {
    if (program.countedInBatch)
      assert.notEqual(
        actions.get(program.config),
        'reused',
        `Program created for reused project ${program.config}`,
      );
  }
}

function expectWorkspaceMembers({ daemon, step: { id, lane } }: CheckedStep) {
  const isMemberStep = id.startsWith('member-');
  if (
    !isMemberStep &&
    ![
      'batch-expand',
      'batch-contract',
      'manifest-removed',
      'manifest-added',
    ].includes(id)
  )
    return;
  assert.equal(
    events(daemon, 'workspace-bound')[0]?.reset,
    id === 'member-rebound',
    'unexpected workspace reset',
  );
  const members = events(daemon, 'workspace-members').at(-1);
  // Standalone Proof may reject the same invalid config without another
  // selection. A failed project batch cannot publish a new selection.
  const isRepeatedProof = lane === 'proof' && id === 'member-invalid-repeated';
  if (isRepeatedProof && !members) return;
  assert.ok(members, 'missing workspace membership');
  const wasBound =
    id === 'batch-expand' ||
    id === 'member-repaired' ||
    id === 'member-parent-missing' ||
    (lane === 'proof' && id === 'member-first-repair') ||
    isRepeatedProof;
  assert.equal(members.selection, wasBound ? 'bound' : 'discovered');

  // Without B's manifest the root owns its config. Removing D in the mixed
  // batch also removes its config. Membership and project lists differ.
  const hasD =
    (isMemberStep && id !== 'member-departed') || id === 'batch-expand';
  const packages = ['.', 'packages/a'];
  if (id !== 'manifest-removed') packages.push('packages/b');
  packages.push('packages/c');
  if (hasD) packages.push('packages/d');
  for (const field of ['selected', 'present', 'active'] as const)
    assert.deepEqual(
      members[field].toSorted(compareCodeUnits),
      packages,
      `wrong ${field} members`,
    );
  assert.deepEqual(
    members.configs.toSorted(compareCodeUnits),
    hasD ? [...initial, d] : initial,
    'wrong member configs',
  );
}

function selected(checked: CheckedStep, rules: readonly string[]) {
  return rules
    .filter(
      (rule) =>
        checked.step.lane === 'check' ||
        rule.startsWith(`${checked.step.lane}:`),
    )
    .sort(compareCodeUnits);
}

function requestKey(
  request: Pick<CheckedStep['requests'][number], 'rule' | 'target'>,
) {
  return request.target ? `${request.rule}@${request.target}` : request.rule;
}

function expectExecuted(checked: CheckedStep, rules: readonly string[]) {
  const ran = checked.requests.filter(
    (r) => r.memo.kind === 'memo' && r.memo.decision === 'execute',
  );
  assert.deepEqual(
    ran.map(requestKey).sort(compareCodeUnits),
    selected(checked, rules),
    'unexpected Memo execution scope',
  );
}

function expectRetirement(checked: CheckedStep, ...targets: string[]) {
  const retired = events(checked.daemon, 'governance-retirement');
  assert.deepEqual(
    retired.map(requestKey).sort(compareCodeUnits),
    selected(
      checked,
      targets.flatMap((target) => [...membership(target), imports(target)]),
    ),
    'wrong retired Memo targets',
  );
}

function expectRequests(
  checked: CheckedStep,
  projects: readonly string[],
  hasAncestors = false,
) {
  // A failing route prevents the two dependent graph checks, even when
  // Source and Proof still run in the same command.
  const isRouteFailure = [
    'bad-import',
    'bad-specifier',
    'manifest-export',
    'own-config-excludes',
    'target-removed',
  ].includes(checked.step.id);
  const requests = [
    ...(isRouteFailure ? ['graph:routes'] : graphRules),
    'source:routes',
    'source:import-policy',
    coverage,
    ...projects.flatMap((config) => [...membership(config), imports(config)]),
    ...(hasAncestors ? ['proof:ancestor-entry'] : []),
  ];
  assert.deepEqual(
    checked.requests.map(requestKey).sort(compareCodeUnits),
    selected(checked, requests),
    'wrong rule or target inventory',
  );
}

function expectImportChange(checked: CheckedStep) {
  const { daemon, step } = checked;
  if (step.lane === 'proof') return;
  const callbacks = events(daemon, 'resolution-callback').filter(
    (r) => r.channel === 'module' && r.importer === 'packages/a/src/index.ts',
  );
  const actual = events(daemon, 'native-module-resolution').filter(
    (r) => r.importer === 'packages/a/src/index.ts',
  );
  if (['same-query', 'importer-body'].includes(step.id)) {
    assert.deepEqual(
      callbacks.map((r) => [r.answer, r.calls]),
      [['receipt', 0]],
      'same request was not reused',
    );
    assert.equal(actual.length, 0, 'same query reached the resolver');
    if (step.lane === 'source') {
      const checkpoint = events(daemon, 'source-checkpoint');
      assert.deepEqual(
        checkpoint.map((r) => r.affected),
        [[a]],
        'Source delta affected another project',
      );
      assert.deepEqual(
        checkpoint[0]!.moved,
        step.id === 'same-query' ? [a] : [],
        'relocated occurrences',
      );
    } else projectScope(checked, { incremental: [a] });
    expectExecuted(checked, step.id === 'same-query' ? [imports(a)] : []);
  } else {
    const isResolved = step.id === 'new-target';
    assert.ok(
      callbacks.some(
        (r) =>
          r.answer === 'computed' &&
          r.calls > 0 &&
          r.result.status === (isResolved ? 'resolved' : 'unresolved'),
      ),
      'expected a real resolution callback',
    );
    assert.ok(
      actual.some(
        (r) =>
          r.typescriptCalls > 0 &&
          (isResolved
            ? r.result.status === 'resolved' &&
              r.result.path === 'packages/b/src/alternate.ts'
            : r.result.status === 'unresolved'),
      ),
      'missing TypeScript resolution evidence',
    );
  }
}

function expectSolution(checked: CheckedStep) {
  const {
    daemon,
    step: { id },
  } = checked;
  const isAfter = id === 'solution-exit';
  const isAdded = id === 'reference-appended' || id === 'reference-replaced';
  const owners = isAfter ? [c] : isAdded ? [app, library] : [app];
  const projects = [a, b, ...owners];
  const selection = events(daemon, 'config-dependencies').find(
    (event) => event.config === c,
  );
  assert.equal(
    selection?.role,
    isAfter ? 'source' : 'solution',
    'mistaken solution role',
  );
  assert.deepEqual(
    selection?.references,
    isAfter ? [] : id === 'reference-replaced' ? [library, app] : owners,
    'declared solution reference order',
  );
  expectRequests(checked, projects);
  const policy = [
    ...graphRules,
    'source:import-policy',
    ...projects.map(imports),
  ];
  const scope = [...policy, coverage, 'source:routes'];
  if (isAfter) {
    projectScope(checked, { removed: [app, library], full: [c] }, [
      a,
      b,
      app,
      library,
    ]);
    expectRetirement(checked, app, library);
    expectExecuted(checked, [...scope, ...membership(c)]);
  } else if (id === 'solution-enter') {
    projectScope(checked, { removed: [c], full: [app] });
    expectRetirement(checked, c);
    expectExecuted(checked, [...policy, ...membership(app)]);
  } else if (isAdded) {
    projectScope(checked, { full: [library] }, [a, b, app]);
    expectExecuted(checked, [...scope, ...membership(library)]);
  } else {
    projectScope(checked, { removed: [library] }, projects);
    expectRetirement(checked, library);
    expectExecuted(checked, scope);
  }
}

function expectRouting({ step, daemon, local }: CheckedStep) {
  const { id, lane, mode } = step;
  const isRoutedToC = id === 'path-redirect' || id === 'path-overridden';
  const rows = mode === 'daemon' ? daemon : local;
  if (mode === 'daemon') {
    const route = 'shared/route.json';
    const override = 'shared/override.json';
    const parents =
      id === 'path-detached'
        ? []
        : id === 'path-overridden'
          ? [route, override]
          : id === 'path-reordered' || id === 'inactive-path-edited'
            ? [override, route]
            : [route];
    const dependencies = events(rows, 'config-dependencies').find(
      (event) => event.config === a,
    );
    assert.deepEqual(
      dependencies?.extended,
      ['shared/child.json', 'shared/base.json', ...parents],
      'lost compiler traversal order',
    );
  }
  if (lane === 'proof') return;
  const expected = isRoutedToC
    ? 'packages/c/src/index.ts'
    : 'packages/b/src/index.ts';
  const resolved = events(rows, 'native-module-resolution')
    .filter((event) => event.importer === 'packages/a/src/index.ts')
    .map((event) => event.result);
  assert.deepEqual(
    resolved,
    Array.from({ length: mode === 'disk' && lane === 'graph' ? 2 : 1 }, () => ({
      status: 'resolved',
      path: expected,
    })),
    'compiler paths selected the wrong provider',
  );
  if (mode === 'disk') return;
  const edges = events(rows, 'project-edges')[0];
  const isStable = id === 'inactive-path-edited' || id === 'path-detached';
  assert.deepEqual(
    edges?.changes?.map((edge) => [edge.action, edge.from, edge.to]),
    isStable
      ? []
      : [
          ['added', a, isRoutedToC ? c : b],
          ['removed', a, isRoutedToC ? b : c],
        ],
    'changed paths produced an unexpected edge delta',
  );
}

function expectPropagation(checked: CheckedStep) {
  const { daemon, step } = checked;
  expectExecuted(checked, [...graphRules, imports(b)]);
  if (step.lane === 'proof') return;
  projectScope(checked, { incremental: [b] });
  // B's relationship with C can affect A's facts without replacing the
  // compiler snapshot A produced before any of these edits.
  const consumer = events(daemon, 'project-result').find((p) => p.config === a);
  assert.ok(
    checked.initialBatch && consumer?.producer === checked.initialBatch,
    'A lost its baseline snapshot during B to C propagation',
  );
  const expected = step.id === 'cut-edge' ? 'removed' : 'added';
  const changes = events(daemon, 'project-edges').flatMap(
    (row) => row.changes ?? [],
  );
  assert.equal(changes.length, 1, 'expected just the B to C edge');
  assert.equal(changes[0]!.action, expected);
  assert.ok(
    changes[0]!.from.includes('packages/b/') &&
      changes[0]!.to.includes('packages/c/'),
    'wrong edge endpoints',
  );
  if (step.lane !== 'check') return;
  const waves = events(daemon, 'facts-wave').filter(
    (w) => w.domain === 'source',
  );
  assert.deepEqual(
    waves.map((w) => w.stop),
    ['propagate', 'unchanged'],
    'propagation did not stop at A',
  );
  assert.ok(
    waves[0]!.from.some((file) => file.includes('packages/b/')) &&
      waves[0]!.to.some((file) => file.includes('packages/a/')),
    'missing B to A propagation',
  );
}

function expectTypedPolicy(checked: CheckedStep) {
  const { daemon, step, requests } = checked;
  const { projects, calls } = typedCompilation(step);
  const { id } = step;
  expectRequests(checked, id === 'typed-drop-owner' ? initial : withTools);
  if (
    step.lane !== 'proof' &&
    (id === 'typed-drop-owner' || id === 'typed-restore-owner')
  ) {
    const isRemoved = id === 'typed-drop-owner';
    assert.deepEqual(
      new Set(
        events(daemon, 'project-probes').flatMap((probe) => probe.ownership),
      ),
      new Set(
        ['limina.config.ts', 'shared/policy.ts'].map((path) => ({
          path,
          previous: isRemoved ? [tools] : [],
          current: isRemoved ? [] : [tools],
        })),
      ),
      'wrong TypeScript policy owners',
    );
  }
  assert.deepEqual(
    events(daemon, 'program-create')
      .map((event) => event.config)
      .sort(compareCodeUnits),
    [...projects].sort(compareCodeUnits),
    'typed configuration Program scope',
  );
  assert.equal(
    events(daemon, 'native-module-resolution').reduce(
      (sum, event) => sum + event.typescriptCalls,
      0,
    ),
    calls,
    'typed configuration resolver calls',
  );
  switch (id) {
    case 'hot':
    case 'recovery-hot': {
      assert.equal(
        events(daemon, 'batch-start').length,
        0,
        'unexpected hot batch',
      );
      expectExecuted(checked, []);
      break;
    }
    case 'relative-cross': {
      projectScope(checked, { incremental: [a] }, withTools);
      expectExecuted(checked, [...graphRules, imports(a)]);
      break;
    }
    case 'typed-edit-detached': {
      if (step.lane === 'source')
        assert.deepEqual(
          events(daemon, 'source-checkpoint').map((event) => event.affected),
          [[tools]],
          'detached policy should only refresh the root Source facts',
        );
      else projectScope(checked, { incremental: [tools] }, withTools);
      expectExecuted(checked, []);
      break;
    }
    case 'typed-drop-owner': {
      projectScope(checked, { removed: [tools] }, withTools);
      expectRetirement(checked, tools);
      expectExecuted(checked, [...graphRules, coverage, ...sourceInventory]);
      break;
    }
    case 'typed-restore-owner': {
      projectScope(checked, { full: [tools] });
      expectExecuted(checked, [
        ...graphRules,
        coverage,
        ...sourceInventory,
        ...membership(tools),
        imports(tools),
      ]);
      break;
    }
    default: {
      projectScope(checked, { full: withTools });
      expectExecuted(checked, requests.map(requestKey));
    }
  }
}

export class ReplayInputError extends Error {}

// Only fixture writes can create directories during replay. A detached watch
// can add an independent input even when Proof creates no Program. A real
// profile has no scripted edits, so this check does not belong in TraceHistory.
function expectDirectoryInputs({ step, daemon }: CheckedStep): void {
  for (const { event, file } of events(daemon, 'journal')) {
    if (event !== 'directory') continue;
    if (
      file &&
      step.changes.some(
        (change) =>
          (change.action === 'add' && change.file.startsWith(`${file}/`)) ||
          (change.action === 'delete' &&
            change.file === `${file}/package.json`),
      )
    )
      continue;
    const programs = events(daemon, 'program-create').length;
    throw new ReplayInputError(
      `Unscripted directory event (${file ?? 'unknown path'}). ` +
        `Observed ${programs} Program creations. Repeat the edits in a fresh workspace.`,
    );
  }
}

function expectKnip({ step, local, daemon }: CheckedStep) {
  const { id, changes } = step;
  const targets = ['packages/a', 'packages/b', 'packages/c'];
  const pending =
    id === 'baseline'
      ? targets
      : targets.filter((directory) =>
          changes.some(({ file }) => file.startsWith(`${directory}/`)),
        );
  const reused = targets.filter((directory) => !pending.includes(directory));
  const client = events(local, 'client-knip-package');
  const executions = client.filter((item) => item.outcome === 'executed');
  assert.deepEqual(
    executions.map((item) => item.directory).sort(compareCodeUnits),
    pending,
    'Knip client execution',
  );
  assert.ok(
    client.every((item) => item.outcome !== 'failed'),
    'Knip client failure',
  );
  if (step.mode === 'disk') {
    assert.deepEqual(
      client
        .filter((item) => item.outcome === 'local-reuse')
        .map((item) => item.directory)
        .sort(compareCodeUnits),
      reused,
      'Knip disk reuse',
    );
    return;
  }
  const packages = events(daemon, 'knip-package');
  assert.deepEqual(
    packages
      .filter((item) => item.action === 'reused')
      .map((item) => item.packageDirectory)
      .sort(compareCodeUnits),
    reused,
    'Knip Daemon reuse',
  );
  const inputs = packages.flatMap(({ input, packageDirectory }) =>
    input ? [{ ...input, packageDirectory }] : [],
  );
  // The same file reaches Knip both via the project batch and via the saved
  // stamp set. Repeated invalidations do not imply multiple executions.
  const expectedInputs: typeof inputs = pending.map((packageDirectory) => ({
    via: 'project',
    path: `${packageDirectory}/tsconfig.json`,
    packageDirectory,
  }));
  for (const { file, action } of changes) {
    const packageDirectory = pending.find((directory) =>
      file.startsWith(`${directory}/`),
    )!;
    expectedInputs.push(
      { via: 'batch', path: file, packageDirectory },
      {
        via: 'stamp',
        path: file,
        packageDirectory,
        before: action === 'add' ? 'untracked' : 'stamped',
        after: action === 'delete' ? 'untracked' : 'stamped',
      },
    );
  }
  const byInput = (
    left: (typeof inputs)[number],
    right: (typeof inputs)[number],
  ) =>
    compareCodeUnits(left.path, right.path) ||
    compareCodeUnits(left.via, right.via);
  assert.deepEqual(
    inputs.sort(byInput),
    expectedInputs.sort(byInput),
    'Knip invalidation inputs',
  );
  // Only the two unused modules produce Knip findings. An import diagnostic
  // from another rule still permits publishing the successful Knip result.
  const completed = ['source-added', 'source-renamed'].includes(id)
    ? []
    : pending;
  assert.deepEqual(
    events(daemon, 'knip-publication').map((item) => ({
      completed: item.completed.toSorted(compareCodeUnits),
      refreshed: item.cacheRefreshed.toSorted(compareCodeUnits),
    })),
    pending.length > 0 ? [{ completed, refreshed: pending }] : [],
    'Knip published packages',
  );
}

export function expectBehavior(suite: string, checked: CheckedStep): void {
  const { step, daemon, local, requests } = checked;
  const { id, lane, verdict } = step;
  const expected = expectVerdict(checked);
  expectDirectoryInputs(checked);
  if (step.mode === 'daemon' && !verdict.rejection) {
    assert.ok(
      step.profile.ipc,
      'missing per-request IPC evidence, record a new history',
    );
    assert.equal(
      events(local, 'client-summary').length,
      1,
      'missing CLI transport summary',
    );
    if (
      (suite.startsWith('malformed-') || suite.startsWith('arrival-')) &&
      verdict.exit !== 0
    )
      assert.equal(
        step.profile.ipc.filter((rpc) => rpc['failed.frames'] === 1).length,
        1,
        'missing failed IPC reply',
      );
  }
  for (const { report, rule, validation } of requests) {
    if (report)
      assert.ok(
        report.accepted,
        `unexpected receipt rejection for ${rule}: ${validation?.outcome ?? report.reason}`,
      );
  }
  if (!expected) return;
  if (id === 'policy-via-import' || id === 'policy-import-edit') {
    assert.ok(
      events(local, 'limina-config').some((event) =>
        event.inputs?.includes('shared/policy.mjs'),
      ),
      'CLI did not collect imported policy',
    );
    if (step.mode === 'daemon')
      assert.ok(
        events(daemon, 'workspace-inputs').some((event) =>
          event.files.includes('shared/policy.mjs'),
        ),
        'Daemon did not collect imported policy',
      );
  }
  const isKnip = suite === 'knip-check' || suite === 'knip-source';
  if (isKnip && ['source-added', 'source-renamed'].includes(id))
    expected.push('LIMINA_SOURCE_UNUSED_MODULE');
  assert.equal(
    verdict.exit,
    expected.length > 0 ? 1 : 0,
    'unexpected CLI exit',
  );
  assert.deepEqual(
    verdict.codes,
    expected.sort(compareCodeUnits),
    'unexpected CLI diagnostic codes',
  );
  if (lane !== 'check')
    assert.ok(
      requests.every((r) => r.rule.startsWith(`${lane}:`)),
      'unrelated domain was executed',
    );
  if (lane === 'proof') {
    assert.equal(
      events(daemon, 'batch-start').length,
      0,
      'Proof started a compiler batch',
    );
    assert.equal(
      events([...local, ...daemon], 'program-create').length,
      0,
      'Proof created a Program',
    );
  }
  if (suite.startsWith('typed-')) {
    const isLoaded = hasTypedPolicy(id);
    const policyModule = 'shared/policy.ts';
    assert.equal(
      events(local, 'limina-config').some((event) =>
        event.inputs?.includes(policyModule),
      ),
      isLoaded,
      'wrong CLI config dependency',
    );
    assert.equal(
      events(daemon, 'workspace-inputs').some((event) =>
        event.files.includes(policyModule),
      ),
      isLoaded && step.mode === 'daemon',
      'wrong Daemon config dependency',
    );
    if (step.mode === 'daemon') expectTypedPolicy(checked);
    else expectDisk(suite, checked);
    return;
  }
  if (isKnip) expectKnip(checked);
  if (suite.startsWith('routing-') && id.includes('path-'))
    expectRouting(checked);
  if (step.mode === 'disk') {
    expectDisk(suite, checked);
    return;
  }
  expectWorkspaceMembers(checked);
  if (id === 'base-option' || id === 'same-parent') {
    const dependent = events(daemon, 'journal').filter(
      (event) => event.viaExtends === 'shared/base.json',
    );
    assert.deepEqual(
      new Set(dependent.map((event) => event.file)),
      new Set(initial),
      'shared extends update did not reach every dependent config',
    );
  }
  if (
    [
      'config-syntax',
      'ancestor-syntax',
      'package-syntax',
      'extend-missing',
      'member-parent-missing',
      'member-invalid-arrives',
      'member-invalid-repeated',
      'reference-missing',
      'preset-delete',
      'extend-cycle',
      'extend-deleted',
      'nested-package',
      'mixed-failed',
      'ancestor-redirected',
      'broken-winner-added',
      'broken-winner-repeated',
    ].includes(id)
  ) {
    if (suite.startsWith('malformed-') || suite.startsWith('arrival-')) {
      if (lane === 'proof')
        assert.equal(requests.length, 1, 'missing failed Proof read');
      else {
        // Background attempts can fail or be superseded before admission.
        // The command still owns exactly one failed foreground preparation.
        const starts = events(daemon, 'batch-start');
        const attempts = events(daemon, 'batch-end');
        const foreground =
          suite.startsWith('arrival-') || step.capture?.prewarmMs !== undefined
            ? attempts.filter(
                (_, index) => starts[index]?.trigger === 'foreground',
              )
            : attempts;
        assert.deepEqual(
          foreground.map((event) => event.status),
          ['failed'],
        );
      }
    }
    assert.ok(
      requests.every((r) => r.memo.kind === 'memo-error'),
      'invalid input reused a rule result',
    );
    assert.ok(
      events(daemon, 'batch-end').every(
        (event) => event.status !== 'committed',
      ),
      'invalid batch committed',
    );
    return;
  }
  if (
    [
      'solution-enter',
      'reference-appended',
      'reference-pruned',
      'reference-replaced',
      'solution-exit',
    ].includes(id)
  ) {
    expectSolution(checked);
    return;
  }
  if (id === 'cycle' && lane !== 'proof') {
    // C introduces the cycle. A changes the form of its existing import
    // from B, so that query can still use its receipt on the failed pass.
    assert.deepEqual(
      events(daemon, 'native-module-resolution').map((event) => [
        event.config,
        event.typescriptCalls,
      ]),
      [[c, 1]],
      'only C needs a new resolution while detecting the cycle',
    );
    assert.deepEqual(
      events(daemon, 'resolution-callback')
        .filter((event) => event.channel === 'module')
        .sort((left, right) => compareCodeUnits(left.config, right.config))
        .map((event) => [event.config, event.answer, event.calls]),
      [
        [a, 'receipt', 0],
        [c, 'computed', 1],
      ],
      'wrong query reuse while detecting the cycle',
    );
    assert.ok(
      requests.every((r) => r.memo.kind === 'memo-error'),
      'cycle delivered a rule',
    );
    assert.deepEqual(
      events(daemon, 'batch-end').map((event) => event.status),
      ['failed'],
      'cycle published a graph',
    );
    return;
  }
  if (
    suite.startsWith('imports-') &&
    (lane === 'check' || lane === 'proof') &&
    [
      'unrelated-root',
      'new-target',
      'target-removed',
      'delete-unrelated-root',
    ].includes(id)
  ) {
    // Both a lost Memo and a changed input would execute coverage. Only the
    // latter preserves the previous input versions for this sequence.
    const memo = requests.find((request) => request.rule === coverage)?.memo;
    assert.ok(
      memo?.kind === 'memo' &&
        memo.reason === 'inputs' &&
        memo.previous?.length,
      'coverage must report changed inputs and retain previous versions',
    );
  }
  if (suite !== 'switch') {
    const projects = [
      'mixed-add',
      'batch-expand',
      'member-arrives',
      'member-first-repair',
      'member-rebound',
      'member-repaired',
    ].includes(id)
      ? [...initial, d]
      : id === 'own-config-removed'
        ? [a, b]
        : ['nested-config-added', 'nested-config-restored'].includes(id)
          ? [...initial, nested]
          : initial;
    expectRequests(
      checked,
      projects,
      id === 'policy-on' || id === 'policy-import-edit',
    );
  }
  switch (id) {
    case 'path-redirect':
    case 'path-parent-edited':
    case 'path-overridden':
    case 'path-reordered':
    case 'inactive-path-edited':
    case 'path-detached': {
      projectScope(checked, { full: [a] });
      expectExecuted(
        checked,
        id === 'inactive-path-edited' || id === 'path-detached'
          ? [imports(a)]
          : [...graphRules, imports(a)],
      );
      break;
    }
    case 'config-corrected':
    case 'ancestor-corrected':
    case 'package-corrected': {
      projectScope(
        checked,
        id === 'package-corrected'
          ? { full: [a, b] }
          : { incremental: id === 'config-corrected' ? [c] : [a, b] },
      );
      expectExecuted(checked, []);
      break;
    }
    case 'graph-baseline':
    case 'check-hot':
    case 'baseline':
    case 'cache-on':
    case 'policy-on':
    case 'policy-via-import':
    case 'policy-import-edit':
    case 'policy-restored':
    case 'mixed-add':
    case 'mixed-repair': {
      projectScope(checked, {
        full: id === 'mixed-add' ? [...initial, d] : initial,
      });
      assert.ok(
        requests.every(
          (r) => r.memo.kind === 'memo' && r.memo.decision === 'execute',
        ),
        'unexpected cross-configuration reuse',
      );
      break;
    }
    case 'member-arrives':
    case 'member-first-repair': {
      projectScope(checked, { full: [d] });
      expectExecuted(checked, [
        ...graphRules,
        coverage,
        ...sourceInventory,
        ...membership(d),
        imports(d),
      ]);
      break;
    }
    case 'member-rebound': {
      projectScope(checked, { full: [...initial, d] });
      expectExecuted(checked, checked.requests.map(requestKey));
      break;
    }
    case 'member-repaired': {
      projectScope(checked, { incremental: [d] });
      expectExecuted(checked, []);
      break;
    }
    case 'member-departed': {
      projectScope(checked, { removed: [d] });
      expectRetirement(checked, d);
      expectExecuted(checked, [...graphRules, coverage, ...sourceInventory]);
      break;
    }
    case 'batch-expand':
    case 'batch-contract': {
      const isAdd = id === 'batch-expand';
      if (!isAdd) expectRetirement(checked, d);
      projectScope(checked, {
        full: isAdd ? [a, b, d] : [a, b],
        incremental: [c],
        removed: isAdd ? [] : [d],
      });
      expectExecuted(checked, [
        ...graphRules,
        coverage,
        'source:routes',
        'source:import-policy',
        ...membership(b),
        ...membership(c),
        ...initial.map(imports),
        ...(isAdd ? [...membership(d), imports(d)] : []),
      ]);
      if (lane === 'proof' || lane === 'check') {
        const changed = new Set(
          events(daemon, 'proof-membership').flatMap((m) => m.changed),
        );
        for (const file of [
          'packages/b/src/renamed.ts',
          'packages/c/src/second.ts',
          'packages/d/src/index.ts',
        ])
          assert.ok(changed.has(file), `missing Proof delta: ${file}`);
      }
      break;
    }
    case 'preset-redirect':
    case 'preset-restore': {
      projectScope(checked, { full: [c] });
      if (lane !== 'proof') {
        const isRemoved = id === 'preset-redirect';
        assert.deepEqual(
          events(daemon, 'project-probes').flatMap((probe) => probe.ownership),
          [
            {
              path: 'packages/c/src/second.ts',
              previous: isRemoved ? [c] : [],
              current: isRemoved ? [] : [c],
            },
          ],
          'preset did not re-evaluate the untouched source',
        );
      }
      expectExecuted(checked, [coverage, ...membership(c), imports(c)]);
      assert.ok(
        events(daemon, 'journal').some(
          (event) => event.file === 'shared/preset/package.json',
        ),
        'preset package manifest missed',
      );
      break;
    }
    case 'check-after-graph':
    case 'nested-removed':
    case 'preset-recreate':
    case 'broken-winner-removed': {
      projectScope(checked, {});
      expectExecuted(checked, []);
      break;
    }
    case 'source-after-graph':
    case 'graph-dependency-body': {
      projectScope(checked, { incremental: initial });
      expectExecuted(
        checked,
        id === 'source-after-graph' ? checked.requests.map(requestKey) : [],
      );
      break;
    }
    case 'proof-after-source':
    case 'proof-after-add': {
      expectExecuted(checked, [coverage]);
      break;
    }
    case 'cycle': {
      expectExecuted(checked, []);
      break;
    }
    case 'same-config':
    case 'same-package':
    case 'same-parent': {
      projectScope(
        checked,
        id === 'same-package'
          ? { full: [a, b] }
          : { incremental: id === 'same-parent' ? initial : [c] },
      );
      expectExecuted(checked, []);
      break;
    }
    case 'same-source':
    case 'same-policy':
    case 'retired-ancestor-deleted':
    case 'hot':
    case 'recovery-hot':
    case 'policy-added':
    case 'graph-hot':
    case 'source-after-check': {
      assert.equal(
        events(daemon, 'batch-start').length,
        0,
        'hot command created a batch',
      );
      assert.equal(
        events([...daemon, ...local], 'program-create').length,
        0,
        'hot command created a Program',
      );
      assert.equal(
        events(daemon, 'core-collect').length,
        0,
        'hot command recollected Core',
      );
      expectExecuted(checked, []);
      break;
    }
    case 'config-recreated':
    case 'burst-repaired': {
      assert.equal(
        events(daemon, 'workspace-bound')[0]?.reset,
        false,
        'intermediate inputs changed the binding',
      );
      assert.equal(
        events(daemon, 'batch-start').length,
        lane === 'proof' ? 0 : 1,
        'split a single foreground batch',
      );
      projectScope(checked, { full: initial });
      expectExecuted(checked, initial.map(imports));
      break;
    }
    case 'source-recreated':
    case 'different-bytes':
    case 'function-created':
    case 'console-log':
    case 'log-removed':
    case 'body':
    case 'graph-body':
    case 'dependency-body':
    case 'other-dependency':
    case 'leaf-body':
    case 'unlinked-change': {
      const changed = id.includes('dependency') ? b : c;
      projectScope(checked, { incremental: [changed] });
      expectExecuted(checked, []);
      if (lane !== 'proof') {
        const plans = events(daemon, 'project-plan');
        assert.ok(
          plans.some(
            (p) => p.config === changed && p.reasons.includes('root-changed'),
          ),
          'missing root change evidence',
        );
        assert.deepEqual(
          events(daemon, 'program-create')
            .filter((p) => p.countedInBatch)
            .map((p) => p.config),
          [changed],
          'body-only compiler scope',
        );
        assert.equal(
          events(daemon, 'native-module-resolution').length,
          0,
          'body-only edit resolved imports',
        );
        assert.deepEqual(
          events(daemon, 'project-edges').map((event) => [
            event.added,
            event.removed,
          ]),
          [[0, 0]],
          'body-only graph changed',
        );
      }
      break;
    }
    case 'ambient-created':
    case 'ambient-incompatible':
    case 'ambient-removed':
    case 'ambient-recreated':
    case 'ambient-detached': {
      projectScope(checked, { incremental: [c] });
      expectExecuted(
        checked,
        id === 'ambient-incompatible' ? [] : [coverage, ...membership(c)],
      );
      if (
        lane === 'check' &&
        ['ambient-incompatible', 'ambient-removed'].includes(id)
      )
        assert.equal(verdict.checkerExits.length, 1, 'missing checker failure');
      break;
    }
    case 'source-added':
    case 'source-renamed':
    case 'source-deleted': {
      projectScope(checked, {
        incremental: suite === 'switch' ? initial : [c],
      });
      expectExecuted(checked, [
        ...membership(c),
        ...(id === 'source-renamed' ? [] : [coverage]),
      ]);
      if (lane === 'proof') {
        const membership = events(daemon, 'proof-membership');
        assert.deepEqual(
          membership.map((m) => m.updated),
          [[c]],
          'wrong Proof membership change',
        );
        assert.deepEqual(
          [...membership[0]!.reused].sort(compareCodeUnits),
          [a, b],
          'lost Proof membership reuse',
        );
      }
      break;
    }
    case 'own-config-excludes':
    case 'own-config-added': {
      projectScope(checked, { full: [c] });
      expectExecuted(
        checked,
        id === 'own-config-excludes'
          ? ['graph:routes', coverage, ...membership(c), imports(c)]
          : [...graphRules, coverage, ...sourceInventory, ...membership(c)],
      );
      break;
    }
    case 'own-config-removed': {
      projectScope(checked, { removed: [c] });
      expectRetirement(checked, c);
      expectExecuted(checked, [
        ...graphRules,
        coverage,
        'source:routes',
        'source:import-policy',
        imports(a),
        imports(b),
      ]);
      break;
    }
    case 'base-option':
    case 'extend-repaired': {
      projectScope(checked, { full: initial });
      expectExecuted(checked, initial.map(imports));
      break;
    }
    case 'extend-created':
    case 'extend-list':
    case 'extend-redirect': {
      projectScope(checked, { full: [a, b] });
      expectExecuted(checked, [imports(a), imports(b)]);
      break;
    }
    case 'ancestor-created':
    case 'ancestor-restored':
    case 'higher-priority-added':
    case 'higher-priority-removed': {
      projectScope(checked, { full: [c] });
      expectExecuted(checked, [coverage, ...membership(c), imports(c)]);
      if (id.startsWith('ancestor-')) break;
      assert.ok(
        events(daemon, 'journal').some(
          (event) =>
            event.file === c && event.viaExtends === 'packages/c/selection',
        ),
        'unobserved extends candidate',
      );
      break;
    }
    case 'bad-import':
    case 'bad-specifier': {
      projectScope(checked, { incremental: [a] });
      expectExecuted(checked, ['graph:routes', imports(a)]);
      expectImportChange(checked);
      break;
    }
    case 'importer-body':
    case 'same-query': {
      expectImportChange(checked);
      if (lane === 'proof') expectExecuted(checked, []);
      break;
    }
    case 'unrelated-root':
    case 'delete-unrelated-root': {
      projectScope(checked, { incremental: [a] });
      expectExecuted(checked, [
        ...membership(a),
        coverage,
        ...(lane === 'source' && id === 'unrelated-root' ? [imports(a)] : []),
      ]);
      break;
    }
    case 'new-target':
    case 'target-removed': {
      const isNew = id === 'new-target';
      expectImportChange(checked);
      projectScope(
        checked,
        isNew ? { full: [a, b] } : { full: [a], incremental: [b] },
      );
      expectExecuted(checked, [
        ...(isNew ? graphRules : ['graph:routes']),
        coverage,
        imports(a),
        ...membership(b),
      ]);
      break;
    }
    case 'repair': {
      if (suite.startsWith('chain-')) {
        if (lane === 'source') {
          const affected = events(daemon, 'source-checkpoint').flatMap(
            (event) => event.affected,
          );
          assert.deepEqual(
            affected.sort(compareCodeUnits),
            [a, c],
            'wrong Source repair scope',
          );
        } else projectScope(checked, { incremental: [a, c] });
        expectExecuted(checked, []);
      } else {
        projectScope(checked, { full: [a, b] });
        expectExecuted(checked, [...graphRules, imports(a)]);
      }
      break;
    }
    case 'import-repaired':
    case 'relative-cross': {
      projectScope(checked, { incremental: [a] });
      expectExecuted(checked, [...graphRules, imports(a)]);
      break;
    }
    case 'manifest-export':
    case 'manifest-repaired':
    case 'manifest-added':
    case 'manifest-removed':
    case 'provider-renamed':
    case 'provider-restored': {
      projectScope(checked, { full: [a, b] });
      if (id === 'manifest-export')
        expectExecuted(checked, ['graph:routes', imports(a)]);
      else if (id === 'manifest-repaired')
        expectExecuted(checked, [...graphRules, imports(a)]);
      else
        expectExecuted(checked, [
          ...graphRules,
          'source:import-policy',
          ...initial.map(imports),
          ...(id.startsWith('provider-')
            ? [targeted('source:tsconfig-scope', b)]
            : membership(b)),
        ]);
      break;
    }
    case 'dependency-removed':
    case 'dependency-redirected':
    case 'dependency-restored': {
      projectScope(checked, { full: [a] });
      expectExecuted(checked, [...graphRules, imports(a)]);
      break;
    }
    case 'cut-edge':
    case 'restore-edge': {
      expectPropagation(checked);
      break;
    }
    case 'nested-config-added': {
      projectScope(checked, { full: [c, nested] });
      expectExecuted(checked, [
        ...graphRules,
        ...sourceInventory,
        ...membership(c),
        ...membership(nested),
        imports(nested),
      ]);
      break;
    }
    case 'nested-config-removed': {
      projectScope(checked, { removed: [nested] });
      expectRetirement(checked, nested);
      expectExecuted(checked, [...graphRules, ...sourceInventory, coverage]);
      break;
    }
    case 'nested-config-restored': {
      projectScope(checked, { full: [nested] });
      expectExecuted(checked, [
        ...graphRules,
        ...sourceInventory,
        coverage,
        ...membership(nested),
        imports(nested),
      ]);
      break;
    }
    case 'owner-returned': {
      projectScope(checked, { removed: [nested], full: [c] });
      expectRetirement(checked, nested);
      expectExecuted(checked, [
        ...graphRules,
        ...sourceInventory,
        ...membership(c),
      ]);
      break;
    }
    case 'source-moved': {
      projectScope(checked, { incremental: [b, c] });
      expectExecuted(checked, [...membership(b), ...membership(c)]);
      break;
    }
    case 'cache-off':
    case 'cache-off-body':
    case 'cache-off-repeat':
    case 'check-force': {
      if (id !== 'check-force')
        assert.equal(events(daemon, 'workspace-inputs')[0]?.cache, false);
      assert.equal(
        events(daemon, 'batch-start').length,
        0,
        'cache-disabled preparation started',
      );
      assert.ok(
        requests.every(
          (r) =>
            r.memo.kind === 'memo' &&
            r.memo.reason === 'request-disabled' &&
            !r.publication,
        ),
        'disabled cache reused or published a Memo',
      );
      break;
    }
    default: {
      assert.fail(`No incremental behavior contract for ${suite}/${id}`);
    }
  }
  if (suite === 'switch') expectRequests(checked, initial);
}
