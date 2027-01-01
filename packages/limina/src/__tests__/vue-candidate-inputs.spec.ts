import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, symlink } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import {
  IncrementalTrace,
  runWithIncrementalTrace,
} from '../application/analysis/incremental-trace';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import { DeclarationObservationUnavailable } from '../core/declaration-governance/candidate';
import { disposePooledVueCandidateWorkers } from '../core/vue-semantic/candidate-pool';
import {
  observeVueDeclarationCandidate,
  prepareVueDeclarationCandidateJob,
  runVueCandidateJobsConcurrently,
  VueMemberBindingReplay,
} from '../core/vue-semantic/declaration-candidate';
import { freezeNativeData } from '../domain/analysis/native-evidence-freeze';
import { withRequestSignal } from '../utils/request-signal';
import { readFixtureSourceCoverage } from './helpers/native-coverage';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

const require = createRequire(import.meta.url);

it('binds shared Vue members to every candidate and rejects later inode replacement', async () => {
  const f = await createSemanticRepairFixture({
    'tsconfig.json': JSON.stringify({ files: ['entry.ts'] }),
    'entry.ts': 'export {};',
  });
  try {
    const file = f.path('entry.ts');
    const coverage = freezeNativeData(
      readFixtureSourceCoverage([f.path('tsconfig.json')]),
    );
    const batch = new VueMemberBindingReplay();
    const scopes = [new EpochInputs(), new EpochInputs()];
    const replay = vi.spyOn(EpochInputs.prototype, 'publish');
    try {
      for (const scope of scopes) {
        scope.run(() => batch.verify(coverage));
        expect(scope.paths.has(file)).toBe(true);
      }
      expect(replay).toHaveBeenCalledTimes(1);
    } finally {
      replay.mockRestore();
    }
    renameSync(file, f.path('old.ts'));
    writeFileSync(file, 'export {};');
    for (const scope of scopes)
      await expect(scope.assertStable()).rejects.toThrow(file);
    expect(() => new VueMemberBindingReplay().verify(coverage)).toThrow(
      DeclarationObservationUnavailable,
    );
  } finally {
    await f.cleanup();
  }
});

async function linkCandidateToolchain(
  f: Awaited<ReturnType<typeof createSemanticRepairFixture>>,
) {
  await mkdir(f.path('node_modules'), { recursive: true });
  for (const name of ['vue-tsc', 'typescript'])
    await symlink(
      path.dirname(require.resolve(`${name}/package.json`)),
      f.path('node_modules', name),
      'junction',
    );
}

it('counts actual Programs from both Vue worker paths without a profile', async () => {
  const f = await createSemanticRepairFixture({
    'tsconfig.json': JSON.stringify({
      compilerOptions: { noLib: true, types: [] },
      files: ['entry.d.ts'],
    }),
    'entry.d.ts': 'export declare const value: number;',
  });
  const assertWindowsCommandLineBudget = (
    command: string,
    arguments_: readonly string[],
  ) => {
    // Even before Windows quoting, CreateProcessW permits only 32,767 UTF-16
    // code units including the terminating null. Exercise real worker results
    // while enforcing that external launch constraint on every platform.
    expect(
      [command, ...arguments_].join(' ').length + 1,
      'Vue candidate launch exceeds the Windows CreateProcessW command-line limit',
    ).toBeLessThanOrEqual(32_767);
  };
  const spawnSync = childProcess.spawnSync;
  const spawn = childProcess.spawn;
  const syncGuard = vi
    .spyOn(childProcess, 'spawnSync')
    .mockImplementation((...arguments_) => {
      assertWindowsCommandLineBudget(
        arguments_[0],
        Array.isArray(arguments_[1]) ? arguments_[1] : [],
      );
      return spawnSync(...arguments_);
    });
  const asyncGuard = vi
    .spyOn(childProcess, 'spawn')
    .mockImplementation((...arguments_) => {
      assertWindowsCommandLineBudget(
        arguments_[0],
        Array.isArray(arguments_[1]) ? arguments_[1] : [],
      );
      return spawn(...arguments_);
    });
  syncBuiltinESMExports();
  try {
    await linkCandidateToolchain(f);
    const config = f.path('tsconfig.json');
    const entry = f.path('entry.d.ts');
    const input = {
      checker: 'vue-tsc',
      sourceConfig: config,
      generatedConfig: config,
      parsed: f.parse(),
      files: new Map<string, string>(),
      coverage: readFixtureSourceCoverage([config]),
      configs: [config],
      roots: [entry],
      declarations: [entry],
      requiresDelegationProof: false,
    };
    const trace = new IncrementalTrace(randomUUID(), f.root);
    const sync = runWithIncrementalTrace(trace, () =>
      observeVueDeclarationCandidate(input),
    );
    const asyncResult = await runWithIncrementalTrace(
      trace,
      async () => {
        const job = prepareVueDeclarationCandidateJob(input);
        return job.finalize(await job.runProcess());
      },
      1,
    );
    expect(asyncResult.sources).toEqual(sync.sources);
    expect(sync.sources).toContainEqual({ file: entry, defaultLibrary: false });
    const { events, workCounts } = trace.drain();
    const rows = events.filter(({ event }) => event.kind === 'vue-worker');
    expect(workCounts?.['vue-worker']).toBe(2);
    expect(rows.map(({ batch }) => batch)).toEqual([undefined, 1]);
    for (const { event } of rows) {
      expect(event).toMatchObject({
        config: 'tsconfig.json',
        purpose: 'declaration-candidate',
        outcome: 'completed',
        programs: { attempts: 1, created: 1, failed: 0 },
      });
    }
  } finally {
    disposePooledVueCandidateWorkers();
    syncGuard.mockRestore();
    asyncGuard.mockRestore();
    syncBuiltinESMExports();
    await f.cleanup();
  }
});

it.each(['utf8', 'utf16le', 'utf16be'] as const)(
  'rejects changed %s declaration bytes at the Vue candidate handoff',
  async (encoding) => {
    const f = await createSemanticRepairFixture({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'Bundler',
          noLib: true,
          types: [],
        },
        files: ['entry.d.ts'],
      }),
    });
    const config = f.path('tsconfig.json');
    const declaration = f.path('entry.d.ts');
    const writeDeclaration = (marker: '裿' | '觿') => {
      const source = 'export interface API { value: number; } // ';
      if (encoding === 'utf8') {
        const byte = marker === '裿' ? 0x80 : 0x81;
        writeFileSync(
          declaration,
          Buffer.concat([Buffer.from(source), Buffer.from([byte])]),
        );
      } else {
        const bytes = Buffer.from(`\u{FEFF}${source}${marker}`, 'utf16le');
        writeFileSync(
          declaration,
          encoding === 'utf16be' ? bytes.swap16() : bytes,
        );
      }
    };
    try {
      await linkCandidateToolchain(f);
      writeDeclaration('裿');
      const parsed = ts.getParsedCommandLineOfConfigFile(
        config,
        {},
        { ...ts.sys, onUnRecoverableConfigFileDiagnostic: vi.fn() },
      );
      expect(parsed).toBeDefined();
      const input = {
        checker: 'vue-tsc',
        sourceConfig: config,
        generatedConfig: config,
        parsed: parsed!,
        files: new Map<string, string>(),
        coverage: readFixtureSourceCoverage([config]),
        configs: [config],
        roots: [declaration],
        declarations: [declaration],
        requiresDelegationProof: false,
      };
      expect(observeVueDeclarationCandidate(input).sources).toContainEqual({
        file: declaration,
        defaultLibrary: false,
      });
      const spawn = childProcess.spawnSync;
      const replaceAfterWorker = vi
        .spyOn(childProcess, 'spawnSync')
        .mockImplementation((...arguments_) => {
          const result = spawn(...arguments_);
          writeDeclaration('觿');
          return result;
        });
      syncBuiltinESMExports();
      try {
        expect(() => observeVueDeclarationCandidate(input)).toThrow(
          DeclarationObservationUnavailable,
        );
        expect(replaceAfterWorker).toHaveBeenCalledTimes(1);
      } finally {
        replaceAfterWorker.mockRestore();
        syncBuiltinESMExports();
      }
    } finally {
      await f.cleanup();
    }
  },
);

it('observes a staged Vue library forwarding manifest and rejects a late replacement', async () => {
  const f = await createSemanticRepairFixture({
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        module: 'ESNext',
        moduleResolution: 'Bundler',
        lib: ['ES2022', 'DOM'],
        libReplacement: true,
        types: [],
      },
      files: ['entry.d.ts'],
    }),
    'entry.d.ts':
      '/// <reference lib="dom" />\n/// <reference lib="es2022" />\nexport {};',
    'dom.d.ts':
      '/// <reference path="./library-helper.d.ts" />\ndeclare const selectedLibrary: "staged";',
    'library-helper.d.ts': 'declare const libraryHelper: "reachable";',
  });
  try {
    await linkCandidateToolchain(f);
    const sourceConfig = f.path('tsconfig.json');
    const generatedConfig = f.path('generated/tsconfig.json');
    const declaration = f.path('entry.d.ts');
    const input = {
      checker: 'vue-tsc',
      sourceConfig,
      generatedConfig,
      parsed: f.parse(),
      files: new Map([
        [generatedConfig, JSON.stringify({ extends: '../tsconfig.json' })],
        [
          f.path('generated/node_modules/@typescript/lib-dom/package.json'),
          JSON.stringify({ types: '../../../../dom.d.ts' }),
        ],
      ]),
      coverage: readFixtureSourceCoverage([sourceConfig]),
      configs: [generatedConfig],
      roots: [declaration],
      declarations: [declaration],
      requiresDelegationProof: false,
    };
    const observed = observeVueDeclarationCandidate(input);
    expect(observed.requests).toContainEqual(
      expect.objectContaining({
        file: declaration,
        channel: 'library',
        specifier: 'dom',
        resolutionState: 'resolved',
        target: f.path('dom.d.ts'),
        inputEffect: 'declaration',
      }),
    );
    expect(observed.requests).toContainEqual(
      expect.objectContaining({
        file: declaration,
        channel: 'library',
        specifier: 'es2022',
        inputEffect: 'none',
      }),
    );
    const libraryTarget = f.path('dom.d.ts');
    const helperTarget = f.path('library-helper.d.ts');
    expect(observed.requests).toContainEqual(
      expect.objectContaining({
        file: libraryTarget,
        channel: 'path-directive',
        target: helperTarget,
        inputEffect: 'declaration',
      }),
    );

    const replacement = f.path('generated/node_modules/@typescript/lib-es2022');
    const spawn = childProcess.spawnSync;
    const introduceReplacement = vi
      .spyOn(childProcess, 'spawnSync')
      .mockImplementation((...arguments_) => {
        const result = spawn(...arguments_);
        expect(result.status).toBe(0);
        mkdirSync(replacement, { recursive: true });
        writeFileSync(
          f.path('generated/node_modules/@typescript/lib-es2022/package.json'),
          JSON.stringify({ types: 'index.d.ts' }),
        );
        writeFileSync(
          f.path('generated/node_modules/@typescript/lib-es2022/index.d.ts'),
          'declare const lateLibrary: "materialized";',
        );
        return result;
      });
    syncBuiltinESMExports();
    try {
      expect(() => observeVueDeclarationCandidate(input)).toThrow(
        `Vue candidate lookup changed: ${replacement}`,
      );
    } finally {
      introduceReplacement.mockRestore();
      syncBuiltinESMExports();
    }
  } finally {
    await f.cleanup();
  }
});

it('observes local and external declaration request effects in the Vue compiler', async () => {
  const f = await createSemanticRepairFixture({
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        module: 'ESNext',
        moduleResolution: 'Bundler',
        noLib: true,
        resolveJsonModule: true,
        types: [],
      },
      files: ['entry.d.ts'],
    }),
    'entry.d.ts': [
      'export type { Model } from "./model";',
      'export { value } from "./implementation";',
      'export { default as data } from "./payload.json";',
      'export { External } from "external-hop";',
      'declare module "./augmentation" { interface Added {} }',
    ].join('\n'),
    'model.d.ts': 'export interface Model {}',
    'implementation.ts': 'export const value = 1;',
    'payload.json': '{"value":1}',
    'augmentation.ts': 'export interface Added {}',
    'node_modules/external-hop/package.json': JSON.stringify({
      types: 'index.d.ts',
    }),
    'node_modules/external-hop/index.d.ts':
      'export { value as External } from "../../implementation";',
  });
  try {
    await linkCandidateToolchain(f);
    const config = f.path('tsconfig.json');
    const entry = f.path('entry.d.ts');
    const observed = observeVueDeclarationCandidate({
      checker: 'vue-tsc',
      sourceConfig: config,
      generatedConfig: config,
      parsed: f.parse(),
      files: new Map(),
      coverage: readFixtureSourceCoverage([config]),
      configs: [config],
      roots: [entry],
      declarations: [entry],
      requiresDelegationProof: false,
    });
    const effects = observed.requests.map(
      ({ file, channel, target, inputEffect }) => [
        file,
        channel,
        target,
        inputEffect,
      ],
    );
    expect(effects).toEqual(
      expect.arrayContaining([
        [entry, 'module', f.path('model.d.ts'), 'declaration'],
        [
          entry,
          'module',
          f.path('implementation.ts'),
          'implementation-reference',
        ],
        [entry, 'module', f.path('payload.json'), 'json-membership'],
        [entry, 'augmentation', f.path('augmentation.ts'), 'none'],
        [
          f.path('node_modules/external-hop/index.d.ts'),
          'module',
          f.path('implementation.ts'),
          'none',
        ],
      ]),
    );
  } finally {
    await f.cleanup();
  }
});

it('reuses pooled vue-tsc NDJSON workers with exact observation equivalence, overlay isolation, telemetry, and recovery after abort or disposal', async () => {
  const f = await createSemanticRepairFixture({
    'pkg-a/tsconfig.json': JSON.stringify({
      compilerOptions: {
        module: 'ESNext',
        moduleResolution: 'Bundler',
        lib: ['ES2022'],
        types: [],
      },
      files: ['entry.d.ts'],
    }),
    'pkg-a/entry.d.ts': 'export type { ModelA } from "./model-a";\n',
    'pkg-a/model-a.d.ts': 'export interface ModelA { a: string }\n',
    'pkg-b/tsconfig.json': JSON.stringify({
      compilerOptions: {
        module: 'ESNext',
        moduleResolution: 'Bundler',
        lib: ['ES2022'],
        types: [],
      },
      files: ['entry.d.ts'],
    }),
    'pkg-b/entry.d.ts': 'export type { ModelB } from "./model-b";\n',
    'pkg-b/model-b.d.ts': 'export interface ModelB { b: number }\n',
  });
  try {
    await linkCandidateToolchain(f);
    const configA = f.path('pkg-a/tsconfig.json');
    const configB = f.path('pkg-b/tsconfig.json');
    const genA = f.path('pkg-a/generated/tsconfig.json');
    const genB = f.path('pkg-b/generated/tsconfig.json');
    const entryA = f.path('pkg-a/entry.d.ts');
    const entryB = f.path('pkg-b/entry.d.ts');
    const inputA = {
      checker: 'vue-tsc' as const,
      executionRoot: f.root,
      sourceConfig: configA,
      generatedConfig: genA,
      parsed: f.parse('pkg-a/tsconfig.json'),
      files: new Map([
        [genA, JSON.stringify({ extends: '../tsconfig.json' })],
        [
          f.path('pkg-a/only-a.d.ts'),
          'export interface OverlayOnlyA { ok: true }\n',
        ],
      ]),
      coverage: readFixtureSourceCoverage([configA, configB]),
      configs: [genA],
      roots: [entryA],
      declarations: [entryA],
      requiresDelegationProof: false,
    };
    const inputB = {
      checker: 'vue-tsc' as const,
      executionRoot: f.root,
      sourceConfig: configB,
      generatedConfig: genB,
      parsed: f.parse('pkg-b/tsconfig.json'),
      files: new Map([[genB, JSON.stringify({ extends: '../tsconfig.json' })]]),
      coverage: readFixtureSourceCoverage([configA, configB]),
      configs: [genB],
      roots: [entryB],
      declarations: [entryB],
      requiresDelegationProof: false,
    };

    const syncA = observeVueDeclarationCandidate(inputA);
    const syncB = observeVueDeclarationCandidate(inputB);

    const trace = new IncrementalTrace('vue-pool-test', f.root);
    const [outcomeA, outcomeB] = await runWithIncrementalTrace(trace, () =>
      runVueCandidateJobsConcurrently([
        prepareVueDeclarationCandidateJob(inputA),
        prepareVueDeclarationCandidateJob(inputB),
      ]),
    );
    expect(outcomeA?.kind).toBe('ok');
    expect(outcomeB?.kind).toBe('ok');
    if (outcomeA?.kind !== 'ok' || outcomeB?.kind !== 'ok')
      throw new Error('Expected pooled Vue candidate jobs to succeed.');
    const pooledA = prepareVueDeclarationCandidateJob(inputA).finalize(
      outcomeA.value,
    );
    const pooledB = prepareVueDeclarationCandidateJob(inputB).finalize(
      outcomeB.value,
    );

    expect(pooledA.sources).toEqual(syncA.sources);
    expect(pooledA.requests).toEqual(syncA.requests);
    expect(pooledA.mappings).toEqual(syncA.mappings);
    expect(pooledA.contextId).toBe(syncA.contextId);
    expect(pooledB.sources).toEqual(syncB.sources);
    expect(pooledB.requests).toEqual(syncB.requests);
    expect(pooledB.mappings).toEqual(syncB.mappings);
    expect(pooledB.contextId).toBe(syncB.contextId);
    expect(pooledB.sources.some((s) => s.file.endsWith('only-a.d.ts'))).toBe(
      false,
    );

    const workerEvents = trace
      .drain()
      .events.map((row) => row.event)
      .filter((event) => event.kind === 'vue-worker');
    expect(workerEvents).toHaveLength(2);
    for (const event of workerEvents) {
      expect(event.outcome).toBe('completed');
      expect(event.programs).toMatchObject({
        attempts: 1,
        created: 1,
        failed: 0,
      });
    }

    // Pre-aborted signal must reject without corrupting the pool.
    const abortController = new AbortController();
    abortController.abort(new Error('cancelled'));
    await expect(
      withRequestSignal(abortController.signal, () =>
        prepareVueDeclarationCandidateJob(inputA).runProcess(),
      ),
    ).rejects.toThrow('cancelled');

    // Explicit disposal terminates pooled workers; the next job respawns cleanly.
    disposePooledVueCandidateWorkers();
    const respawnedJob = prepareVueDeclarationCandidateJob(inputB);
    const respawned = respawnedJob.finalize(await respawnedJob.runProcess());
    expect(respawned.requests).toEqual(syncB.requests);
  } finally {
    disposePooledVueCandidateWorkers();
    await f.cleanup();
  }
});
