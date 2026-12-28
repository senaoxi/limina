import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  IncrementalTrace,
  runWithIncrementalTrace,
} from '../application/analysis/incremental-trace';
import { observeBatch } from '../core/analysis-cache/batch-observation';
import { extractFileDependencyFacts } from '../core/typescript-semantic/file-dependency-facts';
import { collectLibrarySelections } from '../core/typescript-semantic/library-selection';
import { nativeContextInputs } from '../core/typescript-semantic/native-context-inputs';
import { NativeObservationAdapter } from '../core/typescript-semantic/native-observation-adapter';
import { NativeObservationError } from '../core/typescript-semantic/native-observation-failure';
import { createWorkspaceSourceBoundary } from '../core/typescript-semantic/workspace-source-boundary';
import { compilerTraceEvent } from '../profiling/incremental-compiler';
import { readFixtureSourceCoverage } from './helpers/native-coverage';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

async function compilerFixture(entry: string) {
  const fixture = await createSemanticRepairFixture({
    'tsconfig.json': JSON.stringify({
      files: ['src/entry.ts', 'src/other.ts'],
      compilerOptions: {
        module: 'ESNext',
        moduleResolution: 'Bundler',
        types: [],
        lib: ['DOM'],
        libReplacement: true,
      },
    }),
    'src/entry.ts': entry,
    'src/other.ts': 'export {};',
    'node_modules/@types/custom/index.d.ts': 'declare type Custom = number;',
    'node_modules/@typescript/lib-dom/index.d.ts': 'interface CustomDom {}',
  });
  onTestFinished(fixture.cleanup);
  const configPath = fixture.path('tsconfig.json');
  const { fileNames, options } = fixture.parse();
  const input = nativeContextInputs({
    configPath,
    fileNames,
    options,
    workspaceSourceBoundary: createWorkspaceSourceBoundary(
      fileNames,
      undefined,
      readFixtureSourceCoverage([configPath]),
    ),
  });
  return {
    fixture,
    input: { ...input, observationRootNames: [fixture.path('src/entry.ts')] },
    trace: new IncrementalTrace(randomUUID(), fixture.root),
  };
}

it('records the selected roots and keeps library and type callbacks out of module work', async () => {
  const { input, trace } = await compilerFixture(
    '/// <reference types="custom" />\nexport const value: Custom = 1;',
  );
  const counts = { programs: 0, fallbacks: 0 };
  const adapter = runWithIncrementalTrace(trace, () =>
    observeBatch({ counts }, () => new NativeObservationAdapter(input)),
  );
  expect(adapter.program.getRootFileNames()).toEqual(
    input.observationRootNames,
  );
  const events = trace.drain().events.map(({ event }) => event);
  const programs = events.filter(({ kind }) => kind === 'program-create');
  expect(programs).toHaveLength(counts.programs);
  expect(programs[0]).toMatchObject({
    outcome: 'created',
    category: 'native',
    countedInBatch: true,
    pass: 1,
    config: 'tsconfig.json',
    roots: ['src/entry.ts'],
    rootCount: 1,
  });
  for (const [channel, path] of [
    ['type', 'node_modules/@types/custom/index.d.ts'],
    ['library', 'node_modules/@typescript/lib-dom/index.d.ts'],
  ]) {
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'resolution-callback',
        channel,
        answer: 'direct',
        calls: 1,
        result: { status: 'resolved', path },
      }),
    );
  }
  expect(events.some(({ kind }) => kind === 'native-module-resolution')).toBe(
    false,
  );
});

it('preserves a resolver failure across the callback and Program and omits private text', async () => {
  const { input, trace, fixture } = await compilerFixture(
    'import "private-specifier";',
  );
  const failure = new NativeObservationError('internal', 'private-error');
  const compiler = {
    ...ts,
    resolveModuleName(): never {
      throw failure;
    },
  };
  expect(() =>
    runWithIncrementalTrace(
      trace,
      () => new NativeObservationAdapter(input, compiler),
    ),
  ).toThrow(failure);
  const events = trace.drain().events.map(({ event }) => event);
  expect(events.filter(({ kind }) => kind === 'program-create')).toMatchObject([
    { outcome: 'failed', countedInBatch: false },
  ]);
  const resolutions = events.filter(
    ({ kind }) =>
      kind === 'resolution-callback' || kind === 'native-module-resolution',
  );
  expect(resolutions).toMatchObject([
    {
      kind: 'native-module-resolution',
      origin: 'compiler',
      typescriptCalls: 1,
      result: { status: 'failed' },
    },
    {
      kind: 'resolution-callback',
      channel: 'module',
      answer: 'failed',
      calls: 1,
      result: { status: 'failed' },
    },
  ]);
  for (const event of resolutions)
    expect(compilerTraceEvent.parse(event)).toEqual(event);
  const serialized = JSON.stringify(events);
  expect(serialized).not.toContain('private-specifier');
  expect(serialized).not.toContain('private-error');
  expect(serialized).not.toContain(fixture.root);
});

it('counts a TypeScript cache hit and its origin retry as one native resolver execution', async () => {
  const { fixture, input, trace } = await compilerFixture('import "./other";');
  const resolveModuleName = vi.fn(ts.resolveModuleName);
  const compiler: typeof ts = {
    ...ts,
    resolveModuleName,
    createModuleResolutionCache(...arguments_) {
      const cache = ts.createModuleResolutionCache(...arguments_);
      // A result from the stock compiler has no Limina resolution origin.
      ts.resolveModuleName(
        './other',
        fixture.path('src/entry.ts'),
        input.project.options,
        ts.sys,
        cache,
        undefined,
        ts.ModuleKind.ESNext,
      );
      return cache;
    },
  };
  runWithIncrementalTrace(
    trace,
    () => new NativeObservationAdapter(input, compiler),
  );
  expect(resolveModuleName).toHaveBeenCalledTimes(2);
  expect(
    trace
      .drain()
      .events.map(({ event }) => event)
      .filter(({ kind }) => kind === 'native-module-resolution'),
  ).toMatchObject([
    {
      typescriptCalls: 2,
      origin: 'compiler',
      result: { status: 'resolved', path: 'src/other.ts' },
    },
  ]);
});

it('attributes runtime lookups to the current reader of a retained Program', async () => {
  const entry = 'require("./other");';
  const { input, trace, fixture } = await compilerFixture(entry);
  const resolve = runWithIncrementalTrace(trace, () =>
    new NativeObservationAdapter(input).createRuntimeModuleQuery(),
  );
  const reader = new IncrementalTrace(randomUUID(), fixture.root);
  const { occurrence } = extractFileDependencyFacts(
    fixture.path('src/entry.ts'),
    entry,
    'source',
  ).requests[0]!;
  const result = runWithIncrementalTrace(reader, () => {
    const binding = resolve(occurrence, ts.ModuleKind.CommonJS);
    return binding.resolve(binding.host);
  });
  expect(result.resolvedModule?.resolvedFileName).toBe(
    fixture.path('src/other.ts'),
  );
  expect(
    trace
      .drain()
      .events.some(
        ({ event }) =>
          event.kind === 'native-module-resolution' &&
          event.origin === 'runtime',
      ),
  ).toBe(false);
  expect(reader.drain().events.map(({ event }) => event)).toMatchObject([
    {
      kind: 'native-module-resolution',
      origin: 'runtime',
      importer: 'src/entry.ts',
      mode: 'require',
      typescriptCalls: 1,
      result: { status: 'resolved', path: 'src/other.ts' },
    },
  ]);
});

it('records a library Program only when catalog selection actually calls the compiler', async () => {
  const { fixture, trace } = await compilerFixture('export {};');
  const select = (shouldUseCatalog?: true) =>
    runWithIncrementalTrace(trace, () =>
      collectLibrarySelections({
        compiler: ts,
        configPath: fixture.path('generated/tsconfig.json'),
        kind: 'projection',
        libReplacement: true,
        preparationCatalog: shouldUseCatalog,
        profile: {
          sourceConfigPath: fixture.path('tsconfig.json'),
          checker: 'tsc',
        },
      }),
    );
  const catalog = select(true);
  expect(trace.drain().events).toEqual([]);
  expect(select()).toEqual(catalog);
  expect(trace.drain().events.map(({ event }) => event)).toMatchObject([
    {
      kind: 'program-create',
      category: 'library',
      role: 'projection',
      config: 'tsconfig.json',
      outcome: 'created',
      countedInBatch: false,
    },
  ]);
});
