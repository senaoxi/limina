import {
  observeAnalysisRead,
  readAnalysisFileDigest,
  readAnalysisInput,
  readTypeScriptConfigInput,
  withAnalysisReads,
} from '#utils/analysis-input';
import { compareCodeUnits } from '#utils/collections';
import { configFileStamp } from '#utils/config-file-stamp';
import { digestFile } from '#utils/file-digest';
import {
  readPhysicalFileBinding,
  readPhysicalFileIdentity,
} from '#utils/physical-file-identity';
import { Hash } from 'node:crypto';
import fs, {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import { createVueOverlaySystem } from '../checker/vue-semantic-overlay';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import {
  EpochInputReplay,
  EpochInputs,
  preparePhysicalTypeScriptContentObservation,
} from '../core/analysis-cache/epoch-inputs';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { bindResolutionExecutionInputs } from '../core/analysis-cache/resolution-execution-inputs';
import { observedResolutionHost } from '../core/typescript-semantic/observed-resolution-host';
import { withVirtualResolutionFiles } from '../core/typescript-semantic/virtual-resolution-host';
import { createFixturePathResolver, toPortablePath } from './helpers/path';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

function fixture() {
  const temporary = mkdtempSync(path.join(tmpdir(), 'replay-'));
  const root = realpathSync.native(temporary);
  roots.push(root);
  const file = createFixturePathResolver(root);
  for (const folder of ['a', 'b']) {
    mkdirSync(file(folder));
    writeFileSync(file(folder, 'value.ts'), 'export const value = 1;');
  }
  symlinkSync(file('a'), file('view'), 'junction');
  const target = file('view/value.ts');
  let reads = 0;
  const scopes = Array.from({ length: 3 }, () => {
    const inputs = new EpochInputs();
    inputs.run(() =>
      readAnalysisInput(target, () => {
        reads += 1;
        return readFileSync(target, 'utf8');
      }),
    );
    return inputs;
  });
  return { file, target, scopes, reads: () => reads };
}

it.each(['content', 'binding'] as const)(
  'shares duplicate observations only within a round and rejects later %s drift',
  async (change) => {
    const f = fixture();
    const replay = new EpochInputReplay();
    const before = f.reads();
    for (const scope of f.scopes) await scope.assertStable(undefined, replay);
    expect(f.reads() - before).toBe(1);
    if (change === 'content') {
      const stat = statSync(f.target);
      writeFileSync(f.target, 'export const value = 2;');
      utimesSync(f.target, stat.atime, stat.mtime);
    } else {
      rmSync(f.file('view'));
      symlinkSync(f.file('b'), f.file('view'), 'junction');
    }
    await expect(f.scopes[0]!.assertStable()).rejects.toThrow(/changed|drift/u);
  },
);

it.each(['opaque', 'canonical'])(
  'keeps paths and descriptor order distinct when the read key matches (%s)',
  async (form) => {
    const fixturePaths = fixture();
    const key =
      form === 'canonical'
        ? JSON.stringify(['physical', 'content', fixturePaths.target])
        : 'same-read-key';
    const capture = (
      path: string,
      isReversed = false,
      descriptorPath = path,
    ) => {
      const scope = new EpochInputs();
      const read = vi.fn(() => readFileSync(path, 'utf8'));
      const descriptor = isReversed
        ? { path: descriptorPath, kind: 'content' as const }
        : { kind: 'content' as const, path: descriptorPath };
      scope.run(() =>
        observeAnalysisRead({
          key,
          path,
          descriptor,
          read,
          value: read(),
        }),
      );
      read.mockClear();
      return { scope, read };
    };
    const original = capture(fixturePaths.target);
    const otherPath = capture(fixturePaths.file('b', 'value.ts'));
    const otherDescriptor = capture(fixturePaths.target, true);
    const alias = capture(
      fixturePaths.target,
      false,
      fixturePaths.file('a', 'value.ts'),
    );
    const duplicate = capture(fixturePaths.target);

    writeFileSync(
      fixturePaths.file('b', 'value.ts'),
      'export const value = 2;',
    );
    const replay = new EpochInputReplay();
    await original.scope.assertStable(undefined, replay);
    await expect(
      otherPath.scope.assertStable(undefined, replay),
    ).rejects.toThrow(AnalysisInputDriftError);
    await otherDescriptor.scope.assertStable(undefined, replay);
    await alias.scope.assertStable(undefined, replay);
    await duplicate.scope.assertStable(undefined, replay);
    expect(original.read).toHaveBeenCalledTimes(1);
    expect(otherPath.read).toHaveBeenCalledTimes(1);
    expect(otherDescriptor.read).toHaveBeenCalledTimes(1);
    expect(alias.read).toHaveBeenCalledTimes(1);
    expect(duplicate.read).not.toHaveBeenCalled();
  },
);

it('does not transfer a managed-write exception to a strict scope in the same round', async () => {
  const f = fixture();
  writeFileSync(f.target, 'export const value = 2;');
  const replay = new EpochInputReplay();
  const before = f.reads();
  await f.scopes[0]!.assertStable(new Set([f.target]), replay);
  await expect(f.scopes[1]!.assertStable(undefined, replay)).rejects.toThrow(
    /changed|drift/u,
  );
  expect(f.reads() - before).toBe(1);
});

it('rechecks shared negative resolution lookups against each scope’s managed outputs', async () => {
  const f = fixture();
  const cache = new NativeAnalysisCache('fixture', undefined, 'config');
  const candidate = f.file('a', 'candidate.d.ts');
  const other = f.file('a', 'other.d.ts');
  const missing = cache.inputs.observe(candidate, 'file');
  const scopes = [
    [missing, cache.inputs.observe(other, 'file')],
    [missing],
  ].map((dependencies) => {
    const scope = new EpochInputs(cache.inputs);
    bindResolutionExecutionInputs(scope, cache, [], dependencies);
    scope.compact();
    return scope;
  });
  const [managed, strict] = scopes;
  const outputs = new Set([candidate, other]);
  expect(managed!.affectedOutputs(outputs)).toEqual(outputs);
  expect(strict!.affectedOutputs(outputs)).toEqual(new Set([candidate]));
  await strict!.assertStable();

  writeFileSync(candidate, 'export {};');
  const replay = new EpochInputReplay();
  await managed!.assertStable(new Set([candidate]), replay);
  await expect(strict!.assertStable(undefined, replay)).rejects.toThrow(
    AnalysisInputDriftError,
  );
});

it('separates negative file and directory resolution probes at one path', async () => {
  const f = fixture();
  const cache = new NativeAnalysisCache('fixture', undefined, 'config');
  const candidate = f.file('a', 'candidate');
  const scope = new EpochInputs(cache.inputs);
  bindResolutionExecutionInputs(
    scope,
    cache,
    [],
    [
      cache.inputs.observe(candidate, 'directory'),
      cache.inputs.observe(candidate, 'file'),
    ],
  );
  scope.compact();
  await scope.assertStable();
  mkdirSync(candidate);
  await expect(scope.assertStable()).rejects.toThrow(AnalysisInputDriftError);
});

it('captures new resolution path bindings when a symlink is retargeted between scopes', async () => {
  const f = fixture();
  const cache = new NativeAnalysisCache('fixture', undefined, 'config');
  const existing = cache.inputs.observe(f.target, 'file');
  const previousBinding = cache.inputs.observe(f.target, 'binding');
  const capture = () => {
    const scope = new EpochInputs(cache.inputs);
    bindResolutionExecutionInputs(scope, cache, [], [existing]);
    scope.compact();
    return scope;
  };
  const before = capture();
  await before.assertStable();

  rmSync(f.file('view'));
  symlinkSync(f.file('b'), f.file('view'), 'junction');
  const current = new NativeAnalysisCache('fixture', undefined, 'config');
  const actualBinding = current.inputs.observe(f.target, 'binding');
  expect(actualBinding.inputId).toBe(previousBinding.inputId);
  expect(actualBinding.expectedVersion).not.toBe(
    previousBinding.expectedVersion,
  );
  expect(current.inputs.valid(previousBinding)).toBe(false);
  const after = capture();
  const published = new EpochInputs();
  published.run(() => after.publish());
  const replay = new EpochInputReplay();
  await published.assertStable(undefined, replay);
  await expect(before.assertStable(undefined, replay)).rejects.toThrow(
    AnalysisInputDriftError,
  );
});

it('preserves each observed dependency version for a single input ID', () => {
  const f = fixture();
  const cache = new NativeAnalysisCache('fixture', undefined, 'config');
  const adopt = (text: string) => {
    writeFileSync(f.target, text);
    const time = 1_700_000_000;
    utimesSync(f.target, time, time);
    return cache.inputs.adoptBytes(
      f.target,
      digestFile(f.target).hash,
      statSync(f.target).mtimeMs,
    );
  };
  const first = adopt('first');
  const second = adopt('second');
  const third = adopt('third');

  expect(first.inputId).toBe(second.inputId);
  expect(first.inputId).toBe(third.inputId);
  expect(new Set([first, second, third]).size).toBe(3);
  expect(cache.inputs.valid(first)).toBe(false);
  expect(cache.inputs.valid(third)).toBe(true);
  expect(adopt('first')).toBe(first);
  expect(cache.inputs.valid(third)).toBe(false);
  expect(adopt('second')).toBe(second);
  expect(adopt('third')).toBe(third);
});

it('rejects changed directory membership when a later context binds an old resolution version', async () => {
  const f = fixture();
  const cache = new NativeAnalysisCache('fixture', undefined, 'config');
  const directory = f.file('a');
  const previous = cache.inputs.observe(directory, 'directories');
  const scope = new EpochInputs(cache.inputs);
  bindResolutionExecutionInputs(scope, cache, [], [previous]);
  scope.compact();
  await scope.assertStable();

  mkdirSync(f.file('a', 'new'));
  expect(() =>
    bindResolutionExecutionInputs(
      new EpochInputs(cache.inputs),
      cache,
      [],
      [previous],
    ),
  ).toThrow(AnalysisInputDriftError);
  const generated = f.file('a', 'new', 'output.d.ts');
  const unrelated = f.file('b', 'output.d.ts');
  expect(scope.affectedOutputs(new Set([generated, unrelated]))).toEqual(
    new Set([generated]),
  );
  await scope.assertStable(new Set([generated]));
  await expect(scope.assertStable(new Set([unrelated]))).rejects.toThrow(
    AnalysisInputDriftError,
  );
});

it('shares restoration observations while retaining each context receipt and later drift checks', async () => {
  const f = fixture();
  const records = f.scopes[0]!.snapshot()!;
  const inputs = new EpochInputs();
  const replay = new EpochInputReplay();
  const read = vi.spyOn(fs, 'readFileSync');
  syncBuiltinESMExports();
  try {
    expect(await inputs.validate(records, replay)).toBe(true);
    const reads = read.mock.calls.length;
    expect(inputs.validateSynchronous(records, replay)).toBe(true);
    expect(read.mock.calls).toHaveLength(reads);
    const altered = records.map((record) => ({
      ...record,
      version: 'omitted-input',
    }));
    expect(inputs.validateSynchronous(altered, replay)).toBe(false);
    expect(inputs.selectRecords(altered)).toBeUndefined();
    const selected = inputs.selectRecords(records)!;
    expect(selected.paths.has(f.target)).toBe(true);
    writeFileSync(f.target, 'export const value = 3;');
    await expect(selected.assertStable()).rejects.toThrow(/changed|drift/u);
  } finally {
    read.mockRestore();
    syncBuiltinESMExports();
  }
});

it('validates shared config metadata without a content read and hashes a touched base once per round', async () => {
  const f = fixture();
  const seed = new EpochInputs();
  seed.run(() =>
    readTypeScriptConfigInput(f.target, () => ts.sys.readFile(f.target)),
  );
  const records = seed.snapshot()!;
  const content = vi.spyOn(ts.sys, 'readFile');
  try {
    const stable = new EpochInputs();
    expect(stable.validateSynchronous(records)).toBe(true);
    expect(stable.refreshConfigStamps(records)).toBe(records);
    expect(content).toHaveBeenCalledTimes(
      configFileStamp(f.target) === undefined ? 1 : 0,
    );
    content.mockClear();
    const previous = statSync(f.target);
    const touched = new Date(previous.mtimeMs + 2000);
    utimesSync(f.target, previous.atime, touched);
    const replay = new EpochInputReplay();
    const first = new EpochInputs();
    const second = new EpochInputs();
    expect(await first.validate(records, replay)).toBe(true);
    expect(second.validateSynchronous(records, replay)).toBe(true);
    expect(content).toHaveBeenCalledTimes(1);
    const refreshed = first.refreshConfigStamps(records);
    expect(refreshed).toEqual(second.snapshot());
    const enclosing = new EpochInputs();
    enclosing.run(() => second.publish());
    expect(enclosing.snapshot()).toEqual(first.snapshot());
    await enclosing.assertStable();
    expect(content).toHaveBeenCalledTimes(
      configFileStamp(f.target) === undefined ? 2 : 1,
    );
    writeFileSync(f.target, 'export const value = 2;');
    utimesSync(f.target, previous.atime, touched);
    await expect(enclosing.assertStable()).rejects.toThrow(/changed|drift/u);
    expect(new EpochInputs().validateSynchronous(records)).toBe(false);
  } finally {
    content.mockRestore();
  }
});

it('rejects a config receipt after rebinding the lexical path to the same physical file', () => {
  const f = fixture();
  const inputs = new EpochInputs();
  inputs.run(() =>
    readTypeScriptConfigInput(f.target, () => ts.sys.readFile(f.target)),
  );
  const records = inputs.snapshot()!;
  symlinkSync(f.file('a'), f.file('alias'), 'junction');
  rmSync(f.file('view'));
  symlinkSync(f.file('alias'), f.file('view'), 'junction');
  expect(new EpochInputs().validateSynchronous(records)).toBe(false);
});

it('rechecks a missing config once across concurrent and synchronous receipts', async () => {
  const file = fixture().file('absent.json');
  const seed = new EpochInputs();
  seed.run(() => readTypeScriptConfigInput(file, () => ts.sys.readFile(file)));
  const records = seed.snapshot()!;
  const content = vi.spyOn(ts.sys, 'readFile');
  try {
    const replay = new EpochInputReplay();
    const asyncResult = new EpochInputs().validate(records, replay);
    expect(new EpochInputs().validateSynchronous(records, replay)).toBe(true);
    expect(await asyncResult).toBe(true);
    expect(content).toHaveBeenCalledTimes(1);
    writeFileSync(file, '{}');
    expect(new EpochInputs().validateSynchronous(records)).toBe(false);
  } finally {
    content.mockRestore();
  }
});

it('does not certify stale config text if the file is replaced during the read', () => {
  const f = fixture();
  const seed = new EpochInputs();
  seed.run(() =>
    readTypeScriptConfigInput(f.target, () => {
      const text = ts.sys.readFile(f.target);
      writeFileSync(f.file('replacement'), 'export const value = 2;');
      renameSync(f.file('replacement'), f.target);
      return text;
    }),
  );
  expect(new EpochInputs().validateSynchronous(seed.snapshot()!)).toBe(false);
});

it('shares one read notification across collectors without reusing its next dispatch', () => {
  const f = fixture();
  const scopes = Array.from({ length: 3 }, () => new EpochInputs());
  const input = {
    path: f.target,
    key: 'shared-content',
    descriptor: { kind: 'content' as const, path: f.target },
    value: readFileSync(f.target, 'utf8'),
    read: () => readFileSync(f.target, 'utf8'),
  };
  const dispatch = () =>
    scopes[0]!.collect(() =>
      scopes[1]!.collect(() =>
        scopes[2]!.collect(() => observeAnalysisRead(input)),
      ),
    );
  const canonical = vi.spyOn(fs.realpathSync, 'native');
  try {
    dispatch();
    expect(
      canonical.mock.calls.filter(([file]) => file === f.target),
    ).toHaveLength(1);
    for (const scope of scopes)
      expect(scope.snapshot()).toEqual(scopes[0]!.snapshot());
    rmSync(f.file('view'));
    symlinkSync(f.file('b'), f.file('view'), 'junction');
    // Reusing the caller's object must still observe its new physical binding.
    expect(dispatch).toThrow(/changed|drift/u);
  } finally {
    canonical.mockRestore();
  }
});

it('reuses bindings within bounded analysis and observes them afresh at stability checks', async () => {
  const f = fixture();
  const inputs = new EpochInputs();
  const canonical = vi.spyOn(fs.realpathSync, 'native');
  try {
    inputs.run(() => {
      for (let index = 0; index < 16; index += 1) {
        readAnalysisInput(f.target, () => readFileSync(f.target, 'utf8'));
        readAnalysisInput(
          f.target,
          () => readPhysicalFileBinding(f.target),
          'file-binding',
        );
      }
    });
    const readsPerRound = process.platform === 'win32' ? 2 : 1;
    expect(canonical.mock.calls).toHaveLength(readsPerRound);
    await expect(inputs.assertStable()).resolves.toBeUndefined();
    expect(canonical.mock.calls).toHaveLength(readsPerRound * 2);
    rmSync(f.file('view'));
    symlinkSync(f.file('b'), f.file('view'), 'junction');
    await expect(inputs.assertStable()).rejects.toThrow(/changed|drift/u);
  } finally {
    canonical.mockRestore();
  }
});

it('shares sibling ancestor reads in one round and reads them again in the next', async () => {
  const f = fixture();
  const inputs = new EpochInputs();
  inputs.run(() => {
    for (let index = 0; index < 32; index += 1) {
      const file = f.file('view', `${index}.ts`);
      writeFileSync(file, 'export const value = 1;');
      readAnalysisInput(file, () => readFileSync(file, 'utf8'));
      readAnalysisInput(
        file,
        () => readPhysicalFileBinding(file),
        'file-binding',
      );
      readAnalysisInput(
        file,
        () => readPhysicalFileIdentity(file),
        'file-identity',
      );
    }
  });
  const probe = vi.spyOn(fs, 'lstatSync');
  const canonical = vi.spyOn(fs.realpathSync, 'native');
  syncBuiltinESMExports();
  const ancestorReads = () =>
    probe.mock.calls.filter(([file]) => file === f.file('view')).length;
  try {
    await inputs.assertStable();
    expect(ancestorReads()).toBe(1);
    if (process.platform !== 'win32')
      expect(canonical.mock.calls.length).toBeLessThan(32);
    await inputs.assertStable();
    expect(ancestorReads()).toBe(2);
    writeFileSync(f.file('replacement.ts'), 'export const value = 1;');
    renameSync(f.file('replacement.ts'), f.file('view/0.ts'));
    await expect(inputs.assertStable()).rejects.toThrow(/changed|drift/u);
  } finally {
    probe.mockRestore();
    canonical.mockRestore();
    syncBuiltinESMExports();
  }
});

it('preserves native canonical spelling and missing-path results in a shared replay', async () => {
  const f = fixture();
  writeFileSync(f.file('a/é.ts'), 'export {};');
  const paths = [
    'view/value.ts',
    'view/VALUE.ts',
    'a/é.ts',
    'a/é.ts',
    'absent.ts',
  ].map((name) => f.file(name));
  paths.push(
    `${f.file('view')}/`,
    `${f.file('view')}/.`,
    f.file('view'),
    `${f.file('a/value.ts')}/../value.ts`,
  );
  const inputs = new EpochInputs();
  inputs.run(() => {
    for (const file of paths) {
      readAnalysisInput(
        file,
        () => readPhysicalFileBinding(file),
        'file-binding',
      );
    }
  });
  await expect(inputs.assertStable()).resolves.toBeUndefined();
  expect(await new EpochInputs().validate(inputs.snapshot()!)).toBe(true);
});

it('reuses published framework source versions and detects undecodable bytes during the current analysis', async () => {
  const f = fixture();
  const file = f.file('Widget.svelte');
  const tool = f.file('transform.cjs');
  const before = Buffer.from([0xed, 0xa0, 0x80]);
  const after = Buffer.from([0xed, 0xa0, 0x81]);
  expect(before.toString('utf8')).toBe(after.toString('utf8'));
  writeFileSync(file, before);
  writeFileSync(tool, 'module.exports = {};');
  const initial = statSync(file);
  const cold = new NativeAnalysisCache('fixture', undefined, 'config');
  const observe = (cache: NativeAnalysisCache) =>
    cache.epoch.run(() => {
      const version = readAnalysisInput(
        file,
        () => cache.inputs.sourceDigest(file),
        'source-digest',
      );
      readAnalysisFileDigest(tool);
      return version;
    });
  const previousVersion = observe(cold);
  const snapshot = cold.snapshot();
  snapshot.header.baselineTime = initial.mtimeMs + 1;
  const read = vi.spyOn(fs, 'readFileSync');
  const open = vi.spyOn(fs, 'openSync');
  syncBuiltinESMExports();
  try {
    const warm = new NativeAnalysisCache('fixture', snapshot, 'config');
    expect(observe(warm)).toBe(previousVersion);
    await warm.epoch.assertStable();
    expect(warm.metrics.contentHashes).toBe(0);
    expect(read.mock.calls.some(([name]) => name === file)).toBe(false);
    expect(open.mock.calls.some(([name]) => name === file)).toBe(
      configFileStamp(file) === undefined,
    );
    expect(open.mock.calls.some(([name]) => name === tool)).toBe(true);

    writeFileSync(file, after);
    utimesSync(file, initial.atime, initial.mtime);
    await expect(warm.epoch.assertStable()).rejects.toThrow(/changed|drift/u);
    utimesSync(file, initial.atime, new Date(initial.mtimeMs + 2000));
    const changed = new NativeAnalysisCache('fixture', snapshot, 'config');
    expect(observe(changed)).not.toBe(previousVersion);
    expect(changed.metrics.contentHashes).toBe(1);
  } finally {
    read.mockRestore();
    open.mockRestore();
    syncBuiltinESMExports();
  }
});

it('retires framework source inputs the current analysis no longer consumes', () => {
  const f = fixture();
  const active = f.file('active.svelte');
  const retired = f.file('retired.svelte');
  for (const file of [active, retired]) writeFileSync(file, '<p>text</p>');
  const cold = new NativeAnalysisCache('fixture', undefined, 'config');
  const consume = (cache: NativeAnalysisCache, file: string) =>
    cache.epoch.run(() =>
      readAnalysisInput(
        file,
        () => cache.inputs.sourceDigest(file),
        'source-digest',
      ),
    );
  consume(cold, active);
  consume(cold, retired);
  const snapshot = cold.snapshot();
  snapshot.header.baselineTime =
    Math.max(statSync(active).mtimeMs, statSync(retired).mtimeMs) + 1;
  const warm = new NativeAnalysisCache('fixture', snapshot, 'config');
  consume(warm, active);
  expect(warm.metrics.contentHashes).toBe(0);
  // Nonserializable invocation observations still protect publication.
  warm.epoch.run(() =>
    observeAnalysisRead({
      path: active,
      key: 'live',
      value: true,
      read: () => true,
    }),
  );
  expect(warm.epoch.snapshot()).toBeUndefined();
  const retained = Object.values(warm.snapshot().inputs);
  expect(
    retained
      .filter((row) => row.path === active)
      .map((row) => row.kind)
      .sort(compareCodeUnits),
  ).toEqual(['binding', 'content']);
  expect(retained.some((row) => row.path === retired)).toBe(false);
});

it('matches exact, descendant-directory, and membership affected outputs without scanning unrelated reads', () => {
  const f = fixture();
  const inputs = new EpochInputs();
  inputs.run(() => {
    observeAnalysisRead({
      path: f.file('a/value.ts'),
      key: JSON.stringify(['content', f.file('a/value.ts')]),
      descriptor: { kind: 'content', path: f.file('a/value.ts') },
      value: 'exact',
      read: () => 'exact',
    });
    observeAnalysisRead({
      path: f.file('a'),
      key: JSON.stringify(['directory', f.file('a')]),
      descriptor: { kind: 'directory', path: f.file('a') },
      value: true,
      read: () => true,
    });
    observeAnalysisRead({
      path: f.file('b'),
      key: JSON.stringify(['directories', f.file('b')]),
      descriptor: { kind: 'directories', path: f.file('b') },
      value: [],
      read: () => [],
    });
    observeAnalysisRead({
      path: f.file('custom'),
      key: 'membership',
      membership: { mayChangeWith: (file) => file.endsWith('.special.d.ts') },
      value: [],
      read: () => [],
    });
  });

  const unrelated = f.file('a/unrelated.d.ts');
  const exact = f.file('a/value.ts');
  const nested = f.file('b/nested/out.d.ts');
  const special = f.file('c/foo.special.d.ts');
  const outputs = new Set([
    exact,
    unrelated,
    nested,
    special,
    f.file('c/other.d.ts'),
  ]);
  expect(inputs.hasAffectedOutput(new Set())).toBe(false);
  expect(inputs.hasAffectedOutput(new Set([unrelated]))).toBe(false);
  expect(inputs.hasAffectedOutput(outputs)).toBe(true);
  const actualAffected = [...inputs.affectedOutputs(outputs)].sort(
    compareCodeUnits,
  );
  const expectedAffected = [exact, nested, special].sort(compareCodeUnits);
  expect(actualAffected).toEqual(expectedAffected);
});

it('appends compact observed paths in first-seen order to a shared set', () => {
  const f = fixture();
  const inputs = new EpochInputs();
  const first = f.file('first');
  const second = f.file('second');
  const prior = f.file('prior');
  inputs.run(() => {
    for (const [index, path] of [first, second, first].entries())
      observeAnalysisRead({
        key: String(index),
        path,
        value: true,
        read: () => true,
        virtual: true,
      });
  });
  inputs.compact();

  const union = new Set([prior]);
  inputs.appendPathsTo(union);
  expect([...union]).toEqual([prior, first, second]);
  expect([...inputs.paths]).toEqual([first, second]);
});

it('retains earlier output matches and keeps exposed paths current after an overwrite', () => {
  const f = fixture();
  const inputs = new EpochInputs();
  const before = f.file('previous');
  const other = f.file('other');
  const after = f.file('current');
  const member = f.file('member', 'out.d.ts');
  const order: string[] = [];
  const probe = {
    key: 'overwrite',
    value: false,
    read: () => false,
    virtual: true as const,
  };
  inputs.run(() => {
    observeAnalysisRead({
      ...probe,
      path: before,
      descriptor: { kind: 'directory', path: before },
    });
    observeAnalysisRead({
      ...probe,
      key: 'first-membership',
      path: other,
      membership: {
        mayChangeWith() {
          order.push(other);
          return false;
        },
      },
    });
    observeAnalysisRead({
      ...probe,
      path: after,
      membership: {
        mayChangeWith(file) {
          order.push(after);
          return file === member;
        },
      },
    });
  });
  inputs.compact();
  const union = new Set([other]);
  inputs.appendPathsTo(union);
  expect([...union]).toEqual([other, before, after]);
  const paths = inputs.paths;
  expect([...paths]).toEqual([before, other, after]);
  expect(inputs.hasAffectedOutput(new Set([member]))).toBe(true);
  expect(order).toEqual([other, after]);
  const descendant = f.file('previous', 'out.d.ts');
  expect(inputs.hasAffectedOutput(new Set([descendant]))).toBe(true);

  const appended = f.file('appended');
  const additional = new EpochInputs();
  additional.run(() =>
    observeAnalysisRead({ ...probe, key: 'appended', path: appended }),
  );
  inputs.append(additional);
  expect([...paths]).toEqual([before, other, after, appended]);
});

it.each([
  ['/', '/workspace/out.d.ts', 'relative/out.d.ts'],
  ['C:/', path.win32.resolve('C:/', 'workspace/out.d.ts'), 'D:/out.d.ts'],
  [
    '//server/share/',
    path.win32.resolve('//server/share/', 'workspace/out.d.ts'),
    '//server/share-other/out.d.ts',
  ],
])(
  'matches descendants of %s without requiring the host filesystem',
  (root, descendant, outside) => {
    const rootScope = new EpochInputs();
    rootScope.run(() => {
      observeAnalysisRead({
        path: root,
        key: JSON.stringify(['directories', root]),
        descriptor: { kind: 'directories', path: root },
        value: [],
        read: () => [],
        virtual: true,
      });
    });
    const output = toPortablePath(descendant);
    expect(rootScope.affectedOutputs(new Set([output, outside]))).toEqual(
      new Set([output]),
    );
    expect(rootScope.hasAffectedOutput(new Set([outside]))).toBe(false);
  },
);

it('hashes prepared physical TypeScript text only when a scope requests its version', () => {
  const { target } = fixture();
  const text = 'export const value = 1;';
  const payload = JSON.stringify(text);
  const first = new EpochInputs();
  const second = new EpochInputs();
  const hash = vi.spyOn(Hash.prototype, 'update');
  const contentHashes = () =>
    hash.mock.calls.filter(([input]) => input === payload).length;
  try {
    const prepared = preparePhysicalTypeScriptContentObservation(
      target,
      configFileStamp(target),
    );
    expect(prepared.value).toBe(text);
    first.run(prepared.observe);
    second.run(prepared.observe);
    expect(contentHashes()).toBe(0);

    const records = first.snapshot();
    expect(records).toHaveLength(1);
    expect(contentHashes()).toBe(1);
    expect(second.snapshot()).toEqual(records);
    expect(contentHashes()).toBe(1);
  } finally {
    hash.mockRestore();
  }
});

it('reuses an owned physical TypeScript text read, with strict, same-mtime, and rebound controls', async () => {
  const f = fixture();
  const inputs = new EpochInputs();
  const seed = (scope: EpochInputs) =>
    scope.run(() => {
      const input = preparePhysicalTypeScriptContentObservation(
        f.target,
        configFileStamp(f.target),
      );
      input.observe();
      return input.value;
    });
  const physical = vi.spyOn(fs, 'readFileSync');
  syncBuiltinESMExports();
  const count = () =>
    physical.mock.calls.filter(([file]) => file === f.target).length;
  try {
    expect(seed(inputs)).toBe('export const value = 1;');
    expect(count()).toBe(1);
    await inputs.assertStable();
    expect(count()).toBe(configFileStamp(f.target) === undefined ? 2 : 1);
    const beforeStrict = count();
    await inputs.assertStable(
      undefined,
      new EpochInputReplay({ strictConfigContents: true }),
    );
    expect(count()).toBe(beforeStrict + 1);

    const stat = statSync(f.target);
    writeFileSync(f.target, 'export const value = 2;');
    utimesSync(f.target, stat.atime, stat.mtime);
    const beforeRewrite = count();
    await expect(inputs.assertStable()).rejects.toThrow(/changed|drift/u);
    expect(count()).toBe(beforeRewrite + 1);

    const rebound = new EpochInputs();
    writeFileSync(f.file('b/value.ts'), 'export const value = 2;');
    seed(rebound);
    rmSync(f.file('view'));
    symlinkSync(f.file('b'), f.file('view'), 'junction');
    await expect(rebound.assertStable()).rejects.toThrow(/changed|drift/u);
  } finally {
    physical.mockRestore();
    syncBuiltinESMExports();
  }
});

it.each(['same', 'changed', 'missing'] as const)(
  'replays TypeScript reader replacements returning %s, including older persisted stamp receipts',
  async (change) => {
    const f = fixture();
    const host = observedResolutionHost(ts, f.file('tsconfig.json'));
    const inputs = new EpochInputs();
    const text = inputs.run(() => host.readFile(f.target));
    const records = inputs.snapshot()!.map((record) => ({
      ...record,
      configStamp: configFileStamp(record.path),
    }));
    const replacement = {
      same: text,
      changed: 'export const value = 2;',
      missing: undefined,
    }[change];
    const original = ts.sys.readFile;
    const reader = vi
      .spyOn(ts.sys, 'readFile')
      .mockImplementation((file) =>
        file === f.target ? replacement : original(file),
      );
    try {
      expect(host.readFile(f.target)).toBe(replacement);
      if (change === 'same') await inputs.assertStable();
      else
        await expect(inputs.assertStable()).rejects.toThrow(/changed|drift/u);
      reader.mockClear();
      const replay = new EpochInputReplay();
      const async = new EpochInputs().validate(records, replay);
      expect(new EpochInputs().validateSynchronous(records, replay)).toBe(
        change === 'same',
      );
      expect(await async).toBe(change === 'same');
      expect(
        reader.mock.calls.filter(([file]) => file === f.target),
      ).toHaveLength(1);
    } finally {
      reader.mockRestore();
    }
  },
);

it('keeps physical and Vue overlay readers independent in one replay', async () => {
  const f = fixture();
  const cache = new NativeAnalysisCache('fixture', undefined, 'config');
  cache.inputs.sourceDigest(f.target);
  const system = createVueOverlaySystem({
    tsModule: ts,
    virtualFiles: new Map([[f.target, 'export const value = 2;']]),
  });
  const overlay = observedResolutionHost(ts, f.file('tsconfig.json'), system);
  const physical = observedResolutionHost(ts, f.file('tsconfig.json'));
  const diskScope = new EpochInputs(cache.inputs);
  expect(cache.epoch.run(() => overlay.readFile(f.target))).toBe(
    'export const value = 2;',
  );
  expect(diskScope.run(() => physical.readFile(f.target))).toBe(
    'export const value = 1;',
  );
  for (const scopes of [
    [diskScope, cache.epoch],
    [cache.epoch, diskScope],
  ]) {
    const replay = new EpochInputReplay();
    for (const scope of scopes) await scope.assertStable(undefined, replay);
  }
});

it('publishes equal compiler text and still replays each context through its own reader', async () => {
  const f = fixture();
  const cache = new NativeAnalysisCache('fixture', undefined, 'config');
  const original = 'export const value = 1;';
  let overlay = original;
  const scopeFor = (read: () => string) => {
    const host = observedResolutionHost(ts, f.file('tsconfig.json'), {
      ...ts.sys,
      readFile: (file) => (file === f.target ? read() : ts.sys.readFile(file)),
    });
    const scope = new EpochInputs(cache.inputs);
    expect(scope.run(() => host.readFile(f.target))).toBe(original);
    scope.compact();
    return scope;
  };
  const first = scopeFor(() => readFileSync(f.target, 'utf8'));
  const second = scopeFor(() => overlay);
  const published: unknown[] = [];
  withAnalysisReads(
    (input) => {
      if (input.path === f.target) published.push(input.value);
    },
    () => {
      first.publish();
      second.publish();
    },
  );
  expect(published).toEqual([original, original]);

  overlay = 'export const value = 2;';
  const replay = new EpochInputReplay();
  await first.assertStable(undefined, replay);
  await expect(second.assertStable(undefined, replay)).rejects.toThrow(
    AnalysisInputDriftError,
  );
});

it('validates current source text when the physical warm record inherited backdated bytes', async () => {
  const f = fixture();
  const cold = new NativeAnalysisCache('fixture', undefined, 'config');
  cold.inputs.sourceDigest(f.target);
  const snapshot = cold.snapshot();
  const initial = statSync(f.target);
  snapshot.header.baselineTime = initial.mtimeMs + 1;
  writeFileSync(f.target, 'export const value = 2;');
  utimesSync(f.target, initial.atime, initial.mtime);
  const warm = new NativeAnalysisCache('fixture', snapshot, 'config');
  expect(
    warm.epoch.run(() =>
      readAnalysisInput(f.target, () => readFileSync(f.target, 'utf8')),
    ),
  ).toBe('export const value = 2;');
  await expect(warm.epoch.assertStable()).resolves.toBeUndefined();
});

it('replays a staged package through materialization and rejects a later link', async () => {
  const f = fixture();
  const importer = f.file('a/value.ts');
  const directory = f.file('a/node_modules/dep');
  const manifest = f.file('a/node_modules/dep/package.json');
  const target = f.file('a/node_modules/dep/index.d.ts');
  const placed = f.file('b/dep');
  const staged = new Map([
    [manifest, '{"name":"dep","types":"index.d.ts"}'],
    [target, 'export declare const value: 1;'],
  ]);
  const host = withVirtualResolutionFiles(
    observedResolutionHost(ts, f.file('a/tsconfig.json')),
    staged,
    [],
    { observeStaged: true },
  );
  const inputs = new EpochInputs();
  const result = inputs.run(() =>
    ts.resolveModuleName(
      'dep',
      importer,
      { moduleResolution: ts.ModuleResolutionKind.NodeNext },
      host,
    ),
  );
  expect(result.resolvedModule?.resolvedFileName).toBe(target);
  expect(inputs.stagedFiles()).toEqual([target, manifest]);
  expect(fs.existsSync(directory)).toBe(false);
  const receipt = inputs.snapshot({ physicalOnly: true })!;
  mkdirSync(directory, { recursive: true });
  for (const [file, text] of staged) writeFileSync(file, text);
  const restored = new EpochInputs();
  expect(restored.validateSynchronous(receipt)).toBe(true);
  await restored.assertStable();

  renameSync(directory, placed);
  symlinkSync(placed, directory, 'junction');
  await expect(restored.assertStable()).rejects.toThrow(
    AnalysisInputDriftError,
  );
});

it('replays async observations concurrently while preserving receipt-order drift reporting and per-round bindings', async () => {
  const f = fixture();
  mkdirSync(f.file('async'), { recursive: true });
  const first = f.file('async/first.ts');
  const second = f.file('async/second.ts');
  writeFileSync(first, 'export const a = 1;');
  writeFileSync(second, 'export const b = 1;');
  const started: string[] = [];
  let releaseFirst!: () => void;
  let firstValue = 'v1';
  let secondValue = 'v1';
  const inputs = new EpochInputs();
  inputs.run(() => {
    observeAnalysisRead({
      key: JSON.stringify(['async-first', first]),
      path: first,
      value: firstValue,
      read: () => {
        started.push('first');
        return new Promise<string>((resolve) => {
          releaseFirst = () => resolve(firstValue);
        });
      },
    });
    observeAnalysisRead({
      key: JSON.stringify(['async-second', second]),
      path: second,
      value: secondValue,
      read: async () => {
        started.push('second');
        return secondValue;
      },
    });
  });

  const probe = vi.spyOn(fs, 'lstatSync');
  syncBuiltinESMExports();
  try {
    const ancestorReads = () =>
      probe.mock.calls.filter(([file]) => file === f.file('async')).length;
    const stable = inputs.assertStable();
    expect(started).toEqual(['first', 'second']);
    releaseFirst();
    await stable;
    expect(ancestorReads()).toBe(1);

    started.length = 0;
    firstValue = 'v2-first';
    secondValue = 'v2-second';
    const drifted = inputs.assertStable();
    expect(started).toEqual(['first', 'second']);
    // Let the second read settle as drifted before the first resolves.
    await Promise.resolve();
    releaseFirst();
    await expect(drifted).rejects.toThrow(first);
    expect(ancestorReads()).toBe(2);
  } finally {
    probe.mockRestore();
    syncBuiltinESMExports();
  }
});
