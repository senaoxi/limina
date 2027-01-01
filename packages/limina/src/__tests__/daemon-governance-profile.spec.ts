import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  aggregateRpcSpans,
  classifySliceStatus,
  ClientGovernanceCollector,
  type ClientRpcRecord,
  computeSliceKeyDiff,
  createBoundedList,
  createBoundedUniqueStrings,
  currentClientGovernanceCollector,
  DaemonGovernanceCollector,
  type DaemonGovernanceProfile,
  type DaemonGovernanceReportView,
  MAX_PROFILE_CAPTURED_ITEMS,
} from '../application/analysis/daemon-governance-profile';
import { AnalysisObserver } from '../application/analysis/observability';
import { createLiminaCli } from '../cli/factory';
import { beginCliProfiling, executeProfiledCommand } from '../cli/profiling';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import { emitAnalysisProfile } from '../profiling/report';
import { daemonProfileLines } from '../profiling/report-daemon';
import { analysisProfileJsonSchema } from '../profiling/report-schema';
import {
  formatProfileFooter,
  formatProfileHeader,
  styleProfileLine,
} from '../profiling/report-style';
import { ANSI_ESCAPE, ANSI_PATTERN, stripAnsi } from './helpers/terminal';

function createBaseProfile(
  rootDirectory: string,
  options?: { runUs?: number | null; command?: string },
) {
  const observer = new AnalysisObserver(
    options?.command ?? 'limina check',
    performance.now(),
  );
  observer.setRoot(rootDirectory);
  observer.stop(true);
  const snapshot = observer.snapshot();
  if (options?.runUs !== undefined) {
    snapshot.invocation.runUs = options.runUs;
  }
  return snapshot;
}

it('discards a failed governance observer without replacing or retrying the command', async () => {
  const argv = ['node', 'limina', 'check', '--profile'];
  const cli = createLiminaCli();
  cli.parse(argv, { run: false });
  const profiling = beginCliProfiling(argv, import.meta.url)!;
  const failure = new Error('command failed');
  const subscriptions = vi
    .spyOn(ClientGovernanceCollector.prototype, 'setSubscriptions')
    .mockImplementation(() => {
      throw new Error('observer failed');
    });
  const execute = vi.fn(async () => {
    currentClientGovernanceCollector()?.setSubscriptions(['graph:check'], []);
    throw failure;
  });
  try {
    await expect(
      executeProfiledCommand({ cli, execute, profiling, isHelp: false }),
    ).rejects.toBe(failure);
    expect(execute).toHaveBeenCalledOnce();
    expect(subscriptions).toHaveBeenCalledOnce();
    expect(
      profiling.active?.observer.daemonGovernance?.snapshot(),
    ).toBeUndefined();
  } finally {
    profiling.active?.finishRss();
    subscriptions.mockRestore();
  }
});

it('preserves pre-truncation totals at 256-item cap, sanitizes external paths, and renders default vs verbose omission counts', () => {
  const root = path.resolve('/workspace-root');
  const collector = new DaemonGovernanceCollector(root);
  collector.recordBind({
    bindMode: 'incremental',
    batchAnalysisRequested: true,
    batchConsumed: true,
    cacheEnabled: true,
    forced: false,
    reset: false,
  });
  const changedFiles = Array.from({ length: 257 }, (_, index) =>
    path.join(root, 'src', `file-${String(index).padStart(3, '0')}.ts`),
  );
  collector.recordForegroundBatch({
    isBaseline: false,
    overflow: false,
    contentOnly: true,
    durationUs: 18_500,
    files: changedFiles,
  });
  const externalConfig = path.resolve(
    '/outside-workspace-secret/tsconfig.base.json',
  );
  collector.recordConfigParse(externalConfig, 'project', 'parsed', [0, 3200]);

  const daemonProfile = collector.snapshot();
  expect(daemonProfile.batch.foreground.files.total).toBe(257);
  expect(daemonProfile.batch.foreground.files.items).toHaveLength(
    MAX_PROFILE_CAPTURED_ITEMS,
  );
  expect(daemonProfile.batch.foreground.files.omitted).toBe(1);
  expect(daemonProfile.sourceConfigs.liveParses.items).toEqual([
    expect.objectContaining({
      config: 'external-1',
      role: 'project',
      parses: 1,
      failed: 0,
      durationUs: 3200,
    }),
  ]);

  const view: DaemonGovernanceReportView = {
    subscriptions: {
      capabilities: ['source:check'],
      coreProducts: ['workspace', 'config', 'membership'],
      byDomain: { source: ['source-projects-manifest'] },
    },
    daemonProfileStatus: 'received',
    daemonProfile,
    domains: [],
  };
  const profile = createBaseProfile(root, { runUs: null });
  const summaryLines = daemonProfileLines(profile, view, false, undefined).map(
    (line) => line.message,
  );
  const summaryText = summaryLines.join('\n');
  expect(summaryText).not.toContain('scheduled run');
  expect(summaryText).not.toContain('outside-workspace-secret');
  expect(summaryText).toContain('external-1 · project · parsed');
  expect(summaryText).toContain('src/file-009.ts');
  expect(summaryText).not.toContain('src/file-010.ts');
  expect(summaryText).toContain(
    '+247 more (1 omitted by 256-item capture limit; use --verbose to show all 256 retained)',
  );

  const verboseLines = daemonProfileLines(profile, view, true, undefined).map(
    (line) => line.message,
  );
  const verboseText = verboseLines.join('\n');
  expect(verboseText).toContain('src/file-255.ts');
  expect(verboseText).not.toContain('src/file-256.ts');
  expect(verboseText).toContain('+1 omitted (256-item capture limit)');
});

it('detects deleted slice keys when remaining slices are retained and preserves initial status across second source-project-facts pass', () => {
  const previous = new Map([
    ['source-tsconfig-scope:a', 1],
    ['source-tsconfig-scope:b', 2],
    ['source-tsconfig-scope:c', 3],
  ]);
  const current = new Map([
    ['source-tsconfig-scope:a', 1],
    ['source-tsconfig-scope:b', 2],
  ]);
  const diff = computeSliceKeyDiff(previous, current);
  expect(diff).toEqual({
    added: 0,
    removed: 1,
    modified: 0,
    retained: 2,
    total: 2,
  });
  expect(classifySliceStatus(diff, true)).toBe('updated');
  expect(classifySliceStatus(diff, false)).toBe('initial');

  const unchangedDiff = computeSliceKeyDiff(current, current);
  expect(classifySliceStatus(unchangedDiff, true)).toBe('unchanged');

  const collector = new DaemonGovernanceCollector(path.resolve('/repo'));
  const targets = Array.from({ length: 15 }, (_, index) => String(index));
  for (const target of targets)
    collector.recordSourceFact(target, 'adopted', 'added');
  collector.recordSourceFactRead(targets, 500_000, {
    validationUs: 80_000,
    collectionUs: 20_000,
  });
  collector.recordSourceFactRead(['0'], 5000, {
    validationUs: 1000,
    collectionUs: 0,
  });
  const facts = collector
    .snapshot()
    .dataStructures.find((entry) => entry.kind === 'source-project-facts');
  expect(facts).toMatchObject({
    status: 'initial',
    durationUs: 505_000,
    sliceDiff: { added: 15, removed: 0, modified: 0, total: 15 },
    factCollection: {
      total: 15,
      visited: 15,
      collected: 0,
      relocated: 0,
      reused: 15,
      adopted: 15,
      validationUs: 81_000,
      collectionUs: 20_000,
    },
  });
});

it('keeps checkpoint reuse relative to the whole directory when payload pages revisit affected targets', () => {
  const root = path.resolve('/repo');
  const collector = new DaemonGovernanceCollector(root);
  const targets = ['a', 'b', 'c', 'd'];
  collector.recordSourceFactCheckpoint(
    targets,
    new Set(['b']),
    new Map([['b', []]]),
    1200,
  );
  expect(collector.snapshot().dataStructures[0]?.factCollection).toEqual({
    total: 4,
    visited: 1,
    affected: 1,
    relocated: 1,
    adopted: 0,
    reused: 3,
    collected: 0,
    validationUs: 0,
    collectionUs: 0,
  });
  collector.recordSourceFactRead(['b', 'c'], 0);
  collector.recordSourceFactRead(['b'], 0);
  const daemonProfile = collector.snapshot();
  expect(daemonProfile.dataStructures[0]).toMatchObject({
    status: 'updated',
    sharedCheckpointUs: 1200,
    durationUs: 0,
    sliceDiff: { modified: 1, retained: 3, total: 4 },
    factCollection: {
      total: 4,
      visited: 2,
      affected: 1,
      relocated: 1,
      reused: 3,
    },
  });
  const lines = daemonProfileLines(
    createBaseProfile(root),
    {
      subscriptions: {
        capabilities: ['source:check'],
        coreProducts: [],
        byDomain: {},
      },
      daemonProfileStatus: 'received',
      daemonProfile,
      domains: [],
    },
    false,
    undefined,
  );
  expect(lines.map((line) => line.message).join('\n')).toContain(
    '1 relocated, 3 reused / 4 projects; 0 adopted, 2 visited, 1 affected',
  );
  expect(
    lines.some((line) =>
      line.message.includes('shared with source-checkpoint'),
    ),
  ).toBe(true);
});

it('keeps disjoint reused reads and collected rows with matching digests distinct', () => {
  const collector = new DaemonGovernanceCollector(path.resolve('/repo'));
  collector.recordSourceFactRead(['a'], 10);
  collector.recordSourceFact('b', 'collected', 'retained');
  collector.recordSourceFactRead(['b'], 20, {
    validationUs: 3,
    collectionUs: 15,
  });
  collector.recordSourceFactRead(['a', 'b', 'c'], 5);
  expect(collector.snapshot().dataStructures[0]).toMatchObject({
    status: 'unchanged',
    durationUs: 35,
    sliceDiff: { retained: 3, total: 3 },
    factCollection: {
      visited: 3,
      total: 3,
      collected: 1,
      reused: 2,
      validationUs: 3,
      collectionUs: 15,
    },
  });
});

it('deduplicates nested same-clock semantic intervals, isolates shared checkpoints, and accounts for receipt RPCs', () => {
  const root = path.resolve('/repo');
  const collector = new DaemonGovernanceCollector(root);
  const configA = path.join(root, 'packages', 'a', 'tsconfig.json');
  const configB = path.join(root, 'packages', 'b', 'tsconfig.json');
  collector.recordProjectBatchPlan(configA, 'incremental', ['config']);
  collector.recordConfigParse(configA, 'project', 'parsed', [0, 10_000]);
  // reference-facts [15_000, 35_000] is nested inside core-collect [10_000, 50_000].
  collector.recordProjectSemanticInterval(configA, [10_000, 50_000]);
  collector.recordProjectSemanticInterval(configA, [15_000, 35_000]);
  collector.recordProjectBatchFinish(
    new Map([
      [configA, 'incremental'],
      [configB, 'reused'],
    ]),
  );
  collector.recordSharedSourceCheckpoint({
    affectedConfigs: [configA, configB],
    durationUs: 18_400,
    reusedCount: 0,
    totalCount: 2,
  });

  const snapshot = collector.snapshot();
  expect(snapshot.sourceConfigs.batchProjects.affected.items).toEqual([
    {
      config: 'packages/a/tsconfig.json',
      action: 'incremental',
      reasons: ['config'],
      parseUs: 10_000,
      semanticUs: 40_000,
      totalUs: 50_000,
    },
  ]);
  expect(snapshot.sourceConfigs.sharedWork).toEqual([
    {
      kind: 'source-checkpoint',
      configs: createBoundedUniqueStrings([
        'packages/a/tsconfig.json',
        'packages/b/tsconfig.json',
      ]),
      durationUs: 18_400,
      reusedCount: 0,
      totalCount: 2,
    },
  ]);

  // Verify RPC aggregation deduplicates overlapping spans and counts receipts.
  const rpcs = new Map<string, ClientRpcRecord>();
  const clientCollector = new ClientGovernanceCollector();
  clientCollector.setRoot(root);
  const ids: string[] = [];
  for (let index = 0; index < 10; index += 1) {
    const requestId = `req-${index}`;
    const receiptId = `rcp-${index}`;
    const requestRecord: ClientRpcRecord = {
      id: requestId,
      taskId: 'source:check',
      kind: 'request-governance-task',
      interval: [1000, 3000],
      serverWorkUs: 100,
      bytes: 1200,
    };
    const rcpRecord: ClientRpcRecord = {
      id: receiptId,
      taskId: 'source:check',
      kind: 'report-governance-task',
      interval: [3000, 5000],
      serverWorkUs: 50,
      bytes: 800,
    };
    rpcs.set(requestId, requestRecord);
    rpcs.set(receiptId, rcpRecord);
    ids.push(requestId, receiptId, requestId); // deliberate duplicate to assert dedup
    clientCollector.recordRpc(requestRecord);
    clientCollector.recordRpc(rcpRecord);
    clientCollector.attachRuleRpc(
      'source',
      'source:tsconfig-scope',
      requestId,
      false,
    );
    clientCollector.attachRuleRpc(
      'source',
      'source:tsconfig-scope',
      receiptId,
      true,
    );
    clientCollector.recordRuleOutcome(
      'source',
      'source:tsconfig-scope',
      'localReuse',
      {
        clientEvalUs: 40,
      },
    );
  }
  const agg = aggregateRpcSpans(ids, rpcs);
  expect(agg).toEqual({
    calls: 20,
    bytes: 20_000,
    rpcWallUs: 4000,
    serverWorkUs: 1500,
    estimatedOverheadUs: 2500,
  });

  const clientView = clientCollector.snapshot();
  const sourceDomain = clientView.domains.find(
    (entry) => entry.domain === 'source',
  )!;
  expect(sourceDomain.rpc).toEqual(agg);
  expect(sourceDomain.rules[0]).toMatchObject({
    rule: 'source:tsconfig-scope',
    totalTargets: 10,
    daemonSkip: 0,
    localReuse: 10,
    requestCalls: 10,
    receiptCalls: 10,
    rpc: agg,
    clientEvalUs: 400,
  });
});

it('renders orthogonal prewarm+foreground, unsubscribed sub-slices, reset-without-batch, missing reply, and fallback while keeping schema v2 JSON intact', async () => {
  const temporary = await mkdtemp(
    path.join(tmpdir(), 'limina-daemon-report-unit-'),
  );
  const base = await realpath(temporary);
  const cwd = path.join(base, 'workspace');
  const outputDirectory = path.join(base, 'profiles');
  try {
    await mkdir(cwd);
    const stderrChunks: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(
      (chunk, encoding, callback) => {
        stderrChunks.push(String(chunk));
        const done = typeof encoding === 'function' ? encoding : callback;
        done?.();
        return true;
      },
    );

    const daemonProfile: DaemonGovernanceProfile = {
      version: 1,
      batch: {
        bindMode: 'incremental',
        batchAnalysisRequested: true,
        batchConsumed: true,
        cacheEnabled: false,
        forced: false,
        reset: false,
        priorBackground: {
          kind: 'unobserved',
          lastBatchFiles: 1,
          lastBatchDurationMs: 24,
        },
        foreground: {
          batchesRun: 1,
          isBaseline: false,
          overflow: false,
          contentOnly: true,
          durationUs: 28_400,
          files: createBoundedList(['packages/b/src/helper.ts']),
          directories: createBoundedList([]),
        },
      },
      sourceConfigs: {
        liveParses: createBoundedList([]),
        liveParseTotalUs: 0,
        projectionHits: 2,
        batchProjects: {
          mode: 'reused-snapshot',
          reusedCount: 2,
          totalProjects: 2,
          affected: createBoundedList([]),
        },
        sharedWork: [],
      },
      dataStructures: [
        {
          kind: 'proof-coverage',
          status: 'unchanged',
          execution: 'computed',
          durationUs: 6800,
          sliceDiff: {
            added: 0,
            removed: 0,
            modified: 0,
            retained: 2,
            total: 2,
          },
          subSlices: [
            {
              kind: 'proof-coverage',
              diff: {
                added: 0,
                removed: 0,
                modified: 0,
                retained: 1,
                total: 1,
              },
            },
            {
              kind: 'proof-ancestor-entry',
              diff: {
                added: 0,
                removed: 0,
                modified: 0,
                retained: 1,
                total: 1,
              },
            },
          ],
        },
      ],
    };

    const profile = createBaseProfile(cwd, { runUs: 142_000 });
    await emitAnalysisProfile({
      cwd,
      namespace: createLiminaArtifactNamespace({ generation: 0, rootDir: cwd }),
      outputDirectory,
      profile,
      stderr: 'summary',
      daemonGovernance: {
        subscriptions: {
          capabilities: ['proof:check'],
          coreProducts: ['workspace', 'config', 'membership'],
          byDomain: { proof: ['proof-coverage'] },
        },
        daemonProfileStatus: 'received',
        daemonProfile,
        domains: [],
      },
    });

    const emitted = stderrChunks.join('');
    expect(emitted).toContain('Prior background prewarm: unobserved');
    expect(emitted).toContain('Foreground batch (1 batch · 1 file');
    expect(emitted).toContain('packages/b/src/helper.ts');
    expect(emitted).toContain('proof-ancestor-entry not subscribed');
    expect(emitted).not.toContain('downstream cache preserved');
    expect(emitted).not.toContain('Analysis cache: unavailable');
    expect(emitted).not.toContain('Project inventory not-started');

    // Schema v2 JSON must remain strictly allowlisted (no daemonProfile injected).
    const jsonPath = path.join(
      outputDirectory,
      `${profile.invocation.id}.json`,
    );
    const saved = JSON.parse(await readFile(jsonPath, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(saved.schemaVersion).toBe(2);
    expect(saved).not.toHaveProperty('daemonProfile');
    expect(saved).not.toHaveProperty('daemonGovernance');
    expect(saved).not.toHaveProperty('incremental');
    const schemaUrl = new URL(
      '../../schemas/analysis-profile.schema.json',
      import.meta.url,
    );
    expect(JSON.parse(await readFile(schemaUrl, 'utf8'))).toEqual(
      analysisProfileJsonSchema(),
    );

    // Config reset without batch analysis requested must not claim a baseline batch.
    const resetLines = daemonProfileLines(
      createBaseProfile(cwd, { runUs: null }),
      {
        subscriptions: {
          capabilities: ['proof:check'],
          coreProducts: ['workspace', 'config', 'membership'],
          byDomain: { proof: ['proof-coverage'] },
        },
        daemonProfileStatus: 'received',
        daemonProfile: {
          ...daemonProfile,
          batch: {
            bindMode: 'cold',
            batchAnalysisRequested: false,
            batchConsumed: false,
            cacheEnabled: true,
            forced: false,
            reset: true,
            priorBackground: { kind: 'none' },
            foreground: {
              batchesRun: 0,
              isBaseline: false,
              overflow: false,
              contentOnly: false,
              durationUs: 0,
              files: createBoundedList([]),
              directories: createBoundedList([]),
            },
          },
        },
        domains: [],
      },
      false,
      undefined,
    )
      .map((line) => line.message)
      .join('\n');
    expect(resetLines).toContain(
      'Config reset (batch analysis not requested for this command; foreground batches: 0)',
    );
    expect(resetLines).not.toContain('0 pending journal changes');

    // Missing closing reply renders degraded warning banner.
    stderrChunks.length = 0;
    await emitAnalysisProfile({
      cwd,
      namespace: createLiminaArtifactNamespace({ generation: 0, rootDir: cwd }),
      outputDirectory,
      profile: createBaseProfile(cwd),
      stderr: 'summary',
      daemonGovernance: {
        subscriptions: {
          capabilities: ['graph:check'],
          coreProducts: ['workspace', 'config'],
          byDomain: { graph: ['derived-reference-graph'] },
        },
        daemonProfileStatus: 'missing',
        domains: [],
      },
    });
    const missingOutput = stderrChunks.join('');
    expect(missingOutput).toContain(
      'Daemon closing profile summary unavailable',
    );
    expect(missingOutput).toContain('1. Regions');
    expect(missingOutput).toContain(
      'Unavailable (daemon closing profile summary not received)',
    );

    // Fallback renders warning and keeps local profile view.
    stderrChunks.length = 0;
    await emitAnalysisProfile({
      cwd,
      namespace: createLiminaArtifactNamespace({ generation: 0, rootDir: cwd }),
      outputDirectory,
      profile: createBaseProfile(cwd),
      stderr: 'summary',
      daemonGovernance: {
        subscriptions: {
          capabilities: [],
          coreProducts: [],
          byDomain: {},
        },
        daemonProfileStatus: 'fallback',
        fallback: { stage: 'connect', code: 'ECONNREFUSED' },
        domains: [],
      },
    });
    const fallbackOutput = stderrChunks.join('');
    expect(fallbackOutput).toContain(
      'Daemon fallback (connect: ECONNREFUSED; ran locally)',
    );
    expect(fallbackOutput).toContain('Project inventory');
  } finally {
    vi.restoreAllMocks();
    await rm(base, { recursive: true, force: true });
  }
});

it('retains exact per-config file preparation counts and slowest top 5 across >256 calls without starving later configs', () => {
  const root = path.resolve('/repo');
  const collector = new DaemonGovernanceCollector(root);
  const configA = path.join(root, 'packages', 'alpha', 'tsconfig.json');
  const configB = path.join(root, 'packages', 'beta', 'tsconfig.json');
  const configC = path.join(root, 'packages', 'gamma', 'tsconfig.json');
  collector.recordBind({
    bindMode: 'incremental',
    batchAnalysisRequested: true,
    batchConsumed: true,
    cacheEnabled: true,
    forced: false,
    reset: false,
    snapshotConfigs: [configA, configB, configC],
    totalProjects: 3,
    reusedProjects: 3,
  });

  // Drive >256 preparations on earlier configs before recording a slow outlier on configC.
  let nowUs = 0;
  vi.spyOn(collector, 'now').mockImplementation(() => nowUs);
  const recordPrep = (
    config: string,
    file: string,
    durationUs: number,
    isCached = false,
    isRuntime = true,
  ) => {
    const start = nowUs;
    nowUs += durationUs;
    collector.recordFilePreparation(config, file, isRuntime, isCached, start);
  };

  for (let index = 0; index < 260; index += 1) {
    recordPrep(
      configA,
      path.join(
        root,
        'packages',
        'alpha',
        'src',
        `file-${String(index).padStart(3, '0')}.ts`,
      ),
      10 + (index % 7) * 5,
      index % 4 === 0,
    );
  }
  recordPrep(
    configB,
    path.join(root, 'packages', 'beta', 'src', 'medium.ts'),
    45_000,
    false,
    false,
  );
  recordPrep(
    configC,
    path.join(root, 'packages', 'gamma', 'src', 'slowest.astro'),
    314_000,
    false,
    true,
  );
  recordPrep(
    configC,
    path.join(root, 'packages', 'gamma', 'src', 'second.ts'),
    16_000,
    false,
    true,
  );
  recordPrep(
    configC,
    path.join(root, 'packages', 'gamma', 'src', 'third.ts'),
    4000,
    false,
    true,
  );
  recordPrep(
    configC,
    path.join(root, 'packages', 'gamma', 'src', 'fourth.ts'),
    1200,
    false,
    true,
  );
  // Triggers remain isolated from file preparations and are never evicted by them.
  collector.recordConfigTrigger(
    configC,
    'root-changed',
    path.join(root, 'packages', 'gamma', 'src', 'slowest.astro'),
  );

  const daemonProfile = collector.snapshot();
  expect(daemonProfile.sourceConfigs.evidence?.items).toEqual([
    {
      kind: 'trigger',
      config: 'packages/gamma/tsconfig.json',
      reason: 'root-changed',
      file: 'packages/gamma/src/slowest.astro',
    },
  ]);
  expect(daemonProfile.sourceConfigs.filePreparations?.total).toBe(3);
  const summaryA = daemonProfile.sourceConfigs.filePreparations?.items.find(
    (entry) => entry.config === 'packages/alpha/tsconfig.json',
  );
  expect(summaryA).toMatchObject({
    total: 260,
    cached: 65,
    missed: 195,
  });
  expect(summaryA?.topSlowest).toHaveLength(5);

  const lines = daemonProfileLines(
    createBaseProfile(root),
    {
      subscriptions: {
        capabilities: ['source:check'],
        coreProducts: [],
        byDomain: {},
      },
      daemonProfileStatus: 'received',
      daemonProfile,
      domains: [],
    },
    true,
    undefined,
  ).map((line) => line.message);
  const rendered = lines.join('\n');

  // Reused configs carry compact inline counts instead of dumping 260 file rows.
  expect(rendered).toContain(
    'packages/alpha/tsconfig.json · snapshot reused · 260 prepared (65 hit, 195 miss',
  );
  expect(rendered).toContain(
    'packages/gamma/tsconfig.json · snapshot reused · 4 prepared (4 miss · 335ms)',
  );
  expect(rendered).not.toContain('packages/alpha/src/file-000.ts');
  expect(rendered).toContain(
    'File dependency preparations: 265 prepared (65 hit, 200 miss',
  );
  expect(rendered).toContain('across 3 configs; top 5 slowest');
  expect(rendered).toContain('+260 more (265 total prepared)');

  // Top 5 are ordered strictly descending by duration, with the later-config 314ms outlier first.
  const prepRows = lines.filter((line) =>
    line.includes('dependency preparation ·'),
  );
  expect(prepRows).toHaveLength(5);
  expect(prepRows[0]).toContain(
    'packages/gamma/src/slowest.astro · runtime dependency preparation · cache miss · 314ms',
  );
  expect(prepRows[1]).toContain(
    'packages/beta/src/medium.ts · reference dependency preparation · cache miss · 45ms',
  );
  expect(prepRows[2]).toContain(
    'packages/gamma/src/second.ts · runtime dependency preparation · cache miss · 16ms',
  );
  expect(prepRows[3]).toContain(
    'packages/gamma/src/third.ts · runtime dependency preparation · cache miss · 4ms',
  );
  expect(prepRows[4]).toContain(
    'packages/gamma/src/fourth.ts · runtime dependency preparation · cache miss · 1ms',
  );
  vi.restoreAllMocks();
});

it('caps affected config file preparations to slowest top 5 with total summary and applies semantic ANSI styling losslessly', () => {
  const root = path.resolve('/repo');
  const collector = new DaemonGovernanceCollector(root);
  const configA = path.join(root, 'packages', 'alpha', 'tsconfig.json');
  collector.recordProjectBatchPlan(configA, 'incremental', ['root-changed']);
  collector.recordProjectBatchFinish(new Map([[configA, 'incremental']]));

  let nowUs = 0;
  vi.spyOn(collector, 'now').mockImplementation(() => nowUs);
  const durations = [50, 120_000, 30, 1_500_000, 200, 4000, 800, 250_000];
  for (const [index, durationUs] of durations.entries()) {
    const start = nowUs;
    nowUs += durationUs;
    collector.recordFilePreparation(
      configA,
      path.join(root, 'packages', 'alpha', 'src', `f-${index}.ts`),
      true,
      false,
      start,
    );
  }

  const daemonProfile = collector.snapshot();
  const view: DaemonGovernanceReportView = {
    subscriptions: {
      capabilities: ['source:check'],
      coreProducts: ['workspace'],
      byDomain: { source: ['source-projects-manifest'] },
    },
    daemonProfileStatus: 'received',
    daemonProfile,
    domains: [],
  };
  const profileLines = daemonProfileLines(
    createBaseProfile(root),
    view,
    true,
    undefined,
  );
  const plainMessages = profileLines.map((line) => line.message);
  const prepRows = plainMessages.filter((line) =>
    line.includes('dependency preparation ·'),
  );
  expect(prepRows).toHaveLength(5);
  expect(prepRows[0]).toContain(
    'f-3.ts · runtime dependency preparation · cache miss · 1.50s',
  );
  expect(prepRows[1]).toContain(
    'f-7.ts · runtime dependency preparation · cache miss · 250ms',
  );
  expect(prepRows[2]).toContain(
    'f-1.ts · runtime dependency preparation · cache miss · 120ms',
  );
  expect(prepRows[3]).toContain(
    'f-5.ts · runtime dependency preparation · cache miss · 4ms',
  );
  expect(prepRows[4]).toContain(
    'f-6.ts · runtime dependency preparation · cache miss · 800µs',
  );
  expect(plainMessages.join('\n')).toContain(
    '+3 more · 8 prepared (8 miss · 1.88s)',
  );

  // Semantic styling preserves exact plain text and highlights stages, misses, and hot durations.
  for (const line of profileLines) {
    const uncolored = styleProfileLine(line, false);
    expect(uncolored.message).not.toMatch(ANSI_PATTERN);
    const colored = styleProfileLine(line, true);
    expect(stripAnsi(colored.message)).toBe(line.message);
  }
  const stageHeader = styleProfileLine(
    {
      status: 'info',
      depth: 0,
      message: '2. Source config parsing & semantic work',
    },
    true,
  );
  expect(stageHeader.message).toContain(`${ANSI_ESCAPE}[1m${ANSI_ESCAPE}[36m`);
  const hotPrep = styleProfileLine(
    {
      status: 'info',
      depth: 3,
      message:
        'packages/alpha/src/f-3.ts · runtime dependency preparation · cache miss · 1.50s',
    },
    true,
  );
  expect(hotPrep.message).toContain(`${ANSI_ESCAPE}[1m${ANSI_ESCAPE}[31m1.50s`);
  expect(hotPrep.message).toContain(
    `${ANSI_ESCAPE}[1m${ANSI_ESCAPE}[33mcache miss`,
  );
  expect(stripAnsi(formatProfileHeader('id-1', true, true))).toBe(
    '┌  Limina Analysis Profile id-1',
  );
  expect(stripAnsi(formatProfileFooter('out.json', true, true))).toBe(
    '└  Report out.json',
  );
  vi.restoreAllMocks();
});
