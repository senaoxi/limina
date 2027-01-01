import {
  observeAnalysisRead,
  readAnalysisFileDigest,
  readAnalysisInput,
  readTypeScriptConfigInput,
  withAdditionalAnalysisReads,
  withAnalysisReads,
} from '#utils/analysis-input';
import { compareCodeUnits } from '#utils/collections';
import { configFileStamp } from '#utils/config-file-stamp';
import { digestFile } from '#utils/file-digest';
import {
  readPhysicalFileBinding,
  readPhysicalFileIdentity,
} from '#utils/physical-file-identity';
import {
  readSourceConfigText,
  withSourceConfigTextScope,
} from '#utils/source-config-text';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Hash } from 'node:crypto';
import fs, {
  linkSync,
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
import {
  graphExecutionInputScope,
  registerRemoteGraphInputValidator,
} from '../core/analysis-cache/execution-inputs';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { QueryTrace } from '../core/analysis-cache/query-trace';
import { bindResolutionExecutionInputs } from '../core/analysis-cache/resolution-execution-inputs';
import { observeVueToolFile } from '../core/analysis-cache/vue-toolchain-inputs';
import type { PreparedTsconfigGraph } from '../core/build-graph/types';
import { observedResolutionHost } from '../core/typescript-semantic/observed-resolution-host';
import { withVirtualResolutionFiles } from '../core/typescript-semantic/virtual-resolution-host';
import {
  areExecutionStampsCurrent,
  validateWithStamps,
} from '../daemon/governance-data';
import { createFixturePathResolver, toPortablePath } from './helpers/path';

const DRIFT_PATTERN = /changed|drift/u;
const VALUE_ONE = 'export const value = 1;';
const VALUE_TWO = 'export const value = 2;';
const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

function syncSpy<Spy>(spy: Spy): Spy {
  syncBuiltinESMExports();
  return spy;
}

const createCache = (snapshot?: ReturnType<NativeAnalysisCache['snapshot']>) =>
  new NativeAnalysisCache('fixture', snapshot, 'config');

function writePreservingMtime(file: string, content: Buffer | string): void {
  const stat = statSync(file);
  writeFileSync(file, content);
  utimesSync(file, stat.atime, stat.mtime);
}

function replaceAtomically(
  temporaryFile: string,
  targetFile: string,
  content: string,
): void {
  writeFileSync(temporaryFile, content);
  renameSync(temporaryFile, targetFile);
}

function createBoundScope(
  cache: NativeAnalysisCache,
  dependencies: Parameters<typeof bindResolutionExecutionInputs>[3],
): EpochInputs {
  const scope = new EpochInputs(cache.inputs);
  bindResolutionExecutionInputs(scope, cache, [], dependencies);
  scope.compact();
  return scope;
}

function captureConfigReceipt(file: string) {
  const seed = new EpochInputs();
  seed.run(() => readTypeScriptConfigInput(file, () => ts.sys.readFile(file)));
  return seed.snapshot()!;
}

const observeSourceDigest = (cache: NativeAnalysisCache, file: string) =>
  cache.epoch.run(() =>
    readAnalysisInput(
      file,
      () => cache.inputs.sourceDigest(file),
      'source-digest',
    ),
  );

const observeFileText = (file: string) =>
  readAnalysisInput(file, () => readFileSync(file, 'utf8'));

const observeFileBinding = (file: string) =>
  readAnalysisInput(file, () => readPhysicalFileBinding(file), 'file-binding');

function observeDescriptor(
  kind: 'content' | 'directories' | 'directory',
  targetPath: string,
  value: unknown,
  isVirtual = false,
): void {
  observeAnalysisRead({
    path: targetPath,
    key: JSON.stringify([kind, targetPath]),
    descriptor: { kind, path: targetPath },
    value,
    read: () => value,
    ...(isVirtual && { virtual: true as const }),
  });
}

const preparePhysicalContent = (target: string) =>
  preparePhysicalTypeScriptContentObservation(target, configFileStamp(target));

const expectDrift = (
  scope: EpochInputs,
  expected: RegExp | typeof AnalysisInputDriftError = DRIFT_PATTERN,
  managedOutputs?: ReadonlySet<string>,
  replay?: EpochInputReplay,
) =>
  expect(scope.assertStable(managedOutputs, replay)).rejects.toThrow(expected);

const countCallsForPath = (
  calls: readonly (readonly unknown[])[],
  target: string,
): number => calls.filter(([file]) => file === target).length;

it('rebinds strictly hashed worker reads only while the live stamp still matches', async () => {
  const file = fixture().file('a', 'value.ts');
  const initial = new EpochInputs();
  const digest = initial.run(() => readAnalysisFileDigest(file));
  const records = initial.snapshot()!;
  const ordinary = new EpochInputReplay();
  expect(new EpochInputs().validateSynchronous(records, ordinary)).toBe(true);
  expect(ordinary.observeVerifiedDigest(file)).toBeUndefined();

  const replay = new EpochInputReplay({ strictConfigContents: true });
  const opens = syncSpy(vi.spyOn(fs, 'openSync'));
  expect(new EpochInputs().validateSynchronous(records, replay)).toBe(true);
  expect(countCallsForPath(opens.mock.calls, file)).toBe(1);
  const scopes = [new EpochInputs(), new EpochInputs()];
  const hasStamp = configFileStamp(file) !== undefined;
  for (const scope of scopes) {
    const current = scope.run(
      () => replay.observeVerifiedDigest(file) ?? readAnalysisFileDigest(file),
    );
    expect(current).toBe(digest);
    expect(scope.paths.has(file)).toBe(true);
  }
  expect(countCallsForPath(opens.mock.calls, file)).toBe(hasStamp ? 1 : 3);

  writePreservingMtime(file, VALUE_TWO);
  expect(
    replay.runBindings(() => replay.observeVerifiedDigest(file)),
  ).toBeUndefined();
  expect(readAnalysisFileDigest(file)).not.toBe(digest);
  for (const scope of scopes) await expectDrift(scope);
});

function fixture() {
  const temporary = mkdtempSync(path.join(tmpdir(), 'replay-'));
  const root = realpathSync.native(temporary);
  roots.push(root);
  const file = createFixturePathResolver(root);
  for (const folder of ['a', 'b']) {
    mkdirSync(file(folder));
    writeFileSync(file(folder, 'value.ts'), VALUE_ONE);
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
  const retargetView = (folder = 'b') => {
    rmSync(file('view'));
    symlinkSync(file(folder), file('view'), 'junction');
  };
  return { file, target, scopes, retargetView, reads: () => reads };
}

it('keeps real reads at a staged configuration path in either observation order', async () => {
  const file = fixture().file('a/tsconfig.json');
  writeFileSync(file, '{}');
  const virtual = new Map([[file, '{"files":[]}']]);
  const read = (overlay?: ReadonlyMap<string, string>) => {
    const scope = new EpochInputs();
    scope.run(() =>
      withSourceConfigTextScope(() => readSourceConfigText(file, overlay)),
    );
    scope.compact();
    return scope;
  };
  const staged = read(virtual);
  expect(staged.stagedOnlyPaths?.has(file)).toBe(true);
  const real = read();
  const fallback = read(new Map());
  const combined = [real, fallback].flatMap((other) =>
    [
      [staged, other],
      [other, staged],
    ].map((parts) => {
      const scope = new EpochInputs();
      for (const part of parts) {
        scope.append(part);
        expect(scope.paths.has(file)).toBe(true);
      }
      expect(scope.stagedOnlyPaths?.has(file) ?? false).toBe(false);
      return scope;
    }),
  );
  writeFileSync(file, '{"extends":"./base"}');
  await staged.assertStable();
  for (const scope of combined) await expectDrift(scope);
});

it.each(['content', 'binding'] as const)(
  'shares duplicate observations only within a round and rejects later %s drift',
  async (change) => {
    const f = fixture();
    const replay = new EpochInputReplay();
    const before = f.reads();
    for (const scope of f.scopes) await scope.assertStable(undefined, replay);
    expect(f.reads() - before).toBe(1);
    if (change === 'content') {
      writePreservingMtime(f.target, VALUE_TWO);
    } else {
      f.retargetView();
    }
    await expectDrift(f.scopes[0]!);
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
      targetPath: string,
      isReversed = false,
      descriptorPath = targetPath,
    ) => {
      const scope = new EpochInputs();
      const read = vi.fn(() => readFileSync(targetPath, 'utf8'));
      const descriptor = isReversed
        ? { path: descriptorPath, kind: 'content' as const }
        : { kind: 'content' as const, path: descriptorPath };
      scope.run(() =>
        observeAnalysisRead({
          key,
          path: targetPath,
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

    writeFileSync(fixturePaths.file('b', 'value.ts'), VALUE_TWO);
    const replay = new EpochInputReplay({ profileReads: true });
    await original.scope.assertStable(undefined, replay);
    await expectDrift(
      otherPath.scope,
      AnalysisInputDriftError,
      undefined,
      replay,
    );
    await otherDescriptor.scope.assertStable(undefined, replay);
    await alias.scope.assertStable(undefined, replay);
    await duplicate.scope.assertStable(undefined, replay);
    expect(original.read).toHaveBeenCalledTimes(1);
    expect(otherPath.read).toHaveBeenCalledTimes(1);
    expect(otherDescriptor.read).toHaveBeenCalledTimes(1);
    expect(alias.read).toHaveBeenCalledTimes(1);
    expect(duplicate.read).not.toHaveBeenCalled();
    expect(replay.readProfile).toMatchObject({
      unique: 2,
      duplicate: 1,
      reused: 1,
    });
  },
);

function remoteScope() {
  const f = fixture();
  const graph = {} as PreparedTsconfigGraph;
  const observations = new EpochInputs();
  const validateScope = vi.fn(async (except?: readonly string[]) => {
    await f.scopes[0]!.assertStable(new Set(except));
    return [f.target];
  });
  registerRemoteGraphInputValidator(graph, {
    assertGraphStable: async () => {},
    selectScope: () => validateScope,
  });
  const select = () =>
    graphExecutionInputScope(graph, new Set(), {
      paths: new Set(),
      observations,
    });
  return { ...f, observations, select, validateScope };
}

it('shares strict remote evidence only for the selected scope and read round', async () => {
  const f = remoteScope();
  const scope = f.select();
  const replay = new EpochInputReplay();
  await scope.assertStable(new Set(), replay);
  await scope.assertStable(undefined, replay);
  expect(f.validateScope).toHaveBeenCalledTimes(1);
  expect(scope.hasAffectedOutput(new Set([f.target]))).toBe(true);
  writePreservingMtime(f.target, VALUE_TWO);
  await expect(f.select().assertStable(undefined, replay)).rejects.toThrow(
    AnalysisInputDriftError,
  );
  await expect(
    scope.assertStable(undefined, new EpochInputReplay()),
  ).rejects.toThrow(AnalysisInputDriftError);
  await expect(scope.assertStable()).rejects.toThrow(AnalysisInputDriftError);
});

it('does not promote excepted or failed remote checks to strict evidence', async () => {
  const f = remoteScope();
  const scope = f.select();
  const replay = new EpochInputReplay();
  writePreservingMtime(f.target, VALUE_TWO);
  await scope.assertStable(new Set([f.target]), replay);
  await expect(scope.assertStable(undefined, replay)).rejects.toThrow(
    AnalysisInputDriftError,
  );
  await expect(scope.assertStable(undefined, replay)).rejects.toThrow(
    AnalysisInputDriftError,
  );
});

it('checks newly observed local inputs even after successful remote validation', async () => {
  const f = remoteScope();
  const scope = f.select();
  const replay = new EpochInputReplay();
  await scope.assertStable(undefined, replay);
  const file = f.file('b/value.ts');
  f.observations.run(() => observeFileText(file));
  writePreservingMtime(file, VALUE_TWO);
  await expect(scope.assertStable(undefined, replay)).rejects.toThrow(
    AnalysisInputDriftError,
  );
});

it.runIf(process.platform !== 'win32')(
  'checks the native target and binding when a symlink precedes a parent traversal',
  async () => {
    const { file, retargetView } = fixture();
    mkdirSync(file('a/nested'));
    mkdirSync(file('b/nested'));
    retargetView('a/nested');
    writeFileSync(file('alias.ts'), VALUE_ONE);
    writeFileSync(file('a/alias.ts'), VALUE_ONE);
    linkSync(file('a/alias.ts'), file('b/alias.ts'));
    const alias = `${file('view')}/../alias.ts`;
    const inputs = new EpochInputs();
    inputs.run(() => observeFileText(alias));
    const replay = new EpochInputReplay();
    const stamps = await validateWithStamps(inputs.paths, file(), replay, () =>
      inputs.assertStable(undefined, replay),
    );
    expect(areExecutionStampsCurrent(stamps!)).toBe(true);
    retargetView('b/nested');
    expect(areExecutionStampsCurrent(stamps!)).toBe(false);
    await expectDrift(inputs, AnalysisInputDriftError);
    retargetView('a/nested');
    writePreservingMtime(file('a/alias.ts'), VALUE_TWO);
    expect(areExecutionStampsCurrent(stamps!)).toBe(false);
    await expectDrift(inputs, AnalysisInputDriftError);
  },
);

it.runIf(process.platform !== 'win32')(
  'distinguishes a dangling symlink from a missing leaf after a parent traversal',
  async () => {
    const { file, retargetView } = fixture();
    mkdirSync(file('a/nested'));
    retargetView('a/nested');
    const alias = `${file('view')}/../missing.ts`;
    const inputs = new EpochInputs();
    inputs.run(() =>
      readAnalysisInput(alias, () => fs.existsSync(alias), 'file'),
    );
    const replay = new EpochInputReplay();
    const stamps = await validateWithStamps(inputs.paths, file(), replay, () =>
      inputs.assertStable(undefined, replay),
    );
    expect(areExecutionStampsCurrent(stamps!)).toBe(true);
    symlinkSync(file('absent.ts'), file('a/missing.ts'));
    expect(areExecutionStampsCurrent(stamps!)).toBe(false);
    await expectDrift(inputs, AnalysisInputDriftError);
  },
);

it.runIf(process.platform !== 'win32')(
  'checks the spelling of a dangling leaf outside the parent listing guard',
  async () => {
    const { file } = fixture();
    const leaf = file('node_modules/optional.ts');
    mkdirSync(file('node_modules'), { recursive: true });
    const checkpoint = async () => {
      const inputs = new EpochInputs();
      inputs.run(() =>
        readAnalysisInput(leaf, () => fs.existsSync(leaf), 'file'),
      );
      const replay = new EpochInputReplay();
      const stamps = await validateWithStamps(
        inputs.paths,
        file(),
        replay,
        () => inputs.assertStable(undefined, replay),
      );
      expect(areExecutionStampsCurrent(stamps!)).toBe(true);
      return async () => {
        expect(areExecutionStampsCurrent(stamps!)).toBe(false);
        await expectDrift(inputs, AnalysisInputDriftError);
      };
    };
    const checkMissing = await checkpoint();
    symlinkSync(file('unresolved.ts'), leaf);
    await checkMissing();
    const checkLink = await checkpoint();
    rmSync(leaf);
    symlinkSync(file('different.ts'), leaf);
    await checkLink();
    const checkReplacement = await checkpoint();
    rmSync(leaf);
    await checkReplacement();
  },
);

it('detects writes by an earlier reader before certifying a later input', async () => {
  const { file } = fixture();
  const first = file('a/value.ts');
  const later = file('b/value.ts');
  const inputs = new EpochInputs();
  let shouldEdit = false;
  inputs.run(() => {
    readAnalysisInput(first, () => {
      if (shouldEdit) writePreservingMtime(later, VALUE_TWO);
      return readFileSync(first, 'utf8');
    });
    readTypeScriptConfigInput(later, () => ts.sys.readFile(later));
  });
  const validate = () => {
    const replay = new EpochInputReplay();
    return validateWithStamps(inputs.paths, file(), replay, () =>
      inputs.assertStable(undefined, replay),
    );
  };
  expect((await validate())?.has(later)).toBe(true);
  shouldEdit = true;
  await expect(validate()).rejects.toBeInstanceOf(AnalysisInputDriftError);
});

it('does not transfer a managed-write exception to a strict scope in the same round', async () => {
  const f = fixture();
  writeFileSync(f.target, VALUE_TWO);
  const replay = new EpochInputReplay();
  const before = f.reads();
  await f.scopes[0]!.assertStable(new Set([f.target]), replay);
  await expectDrift(f.scopes[1]!, DRIFT_PATTERN, undefined, replay);
  expect(f.reads() - before).toBe(1);
});

it('rechecks shared negative resolution lookups against each scope’s managed outputs', async () => {
  const f = fixture();
  const cache = createCache();
  const candidate = f.file('a', 'candidate.d.ts');
  const other = f.file('a', 'other.d.ts');
  const missing = cache.inputs.observe(candidate, 'file');
  const managed = createBoundScope(cache, [
    missing,
    cache.inputs.observe(other, 'file'),
  ]);
  const strict = createBoundScope(cache, [missing]);
  const outputs = new Set([candidate, other]);

  expect(managed.affectedOutputs(outputs)).toEqual(outputs);
  expect(strict.affectedOutputs(outputs)).toEqual(new Set([candidate]));
  await strict.assertStable();

  writeFileSync(candidate, 'export {};');
  const replay = new EpochInputReplay();
  await managed.assertStable(new Set([candidate]), replay);
  await expectDrift(strict, AnalysisInputDriftError, undefined, replay);
});

it('separates negative file and directory resolution probes at one path', async () => {
  const f = fixture();
  const cache = createCache();
  const candidate = f.file('a', 'candidate');
  const scope = createBoundScope(cache, [
    cache.inputs.observe(candidate, 'directory'),
    cache.inputs.observe(candidate, 'file'),
  ]);

  await scope.assertStable();
  const stats = syncSpy(vi.spyOn(fs, 'statSync'));
  const lstats = syncSpy(vi.spyOn(fs, 'lstatSync'));
  cache.inputs.assertStable();
  expect(
    countCallsForPath(stats.mock.calls, candidate) +
      countCallsForPath(lstats.mock.calls, candidate),
  ).toBe(1);

  mkdirSync(candidate);
  expect(() => cache.inputs.assertStable()).toThrow(AnalysisInputDriftError);
  await expectDrift(scope, AnalysisInputDriftError);
});

it('captures new resolution path bindings when a symlink is retargeted between scopes', async () => {
  const f = fixture();
  const cache = createCache();
  const existing = cache.inputs.observe(f.target, 'file');
  const previousBinding = cache.inputs.observe(f.target, 'binding');
  const before = createBoundScope(cache, [existing]);
  await before.assertStable();

  f.retargetView();
  const current = createCache();
  const actualBinding = current.inputs.observe(f.target, 'binding');
  expect(actualBinding.inputId).toBe(previousBinding.inputId);
  expect(actualBinding.expectedVersion).not.toBe(
    previousBinding.expectedVersion,
  );
  expect(current.inputs.valid(previousBinding)).toBe(false);

  const after = createBoundScope(cache, [existing]);
  const published = new EpochInputs();
  published.run(() => after.publish());
  const replay = new EpochInputReplay();
  await published.assertStable(undefined, replay);
  await expectDrift(before, AnalysisInputDriftError, undefined, replay);
});

it('rechecks changed tool bytes below the published mtime even when the binding is unchanged', () => {
  const f = fixture();
  writeFileSync(f.target, VALUE_ONE);
  utimesSync(f.target, 1_700_000_000, 1_700_000_000);
  const seed = createCache();
  const observe = (cache: NativeAnalysisCache) => {
    observeVueToolFile(f.target, new QueryTrace(cache.inputs));
    return cache.inputs.observe(f.target, 'bytes');
  };
  const first = observe(seed);
  const snapshot = seed.snapshot();
  snapshot.inputs = { ...seed.inputs.records };
  snapshot.header.baselineTime = Date.now();
  const warm = createCache(snapshot);
  expect(observe(warm)).toEqual(first);
  if (configFileStamp(f.target) !== undefined)
    expect(warm.inputs.metrics.hashes).toBe(0);
  writePreservingMtime(f.target, VALUE_TWO);
  const changed = createCache(snapshot);
  expect(observe(changed).expectedVersion).toBe(digestFile(f.target).hash);
  expect(changed.inputs.toolchainChanged).toBe(true);
});

it('preserves each observed dependency version for a single input ID', () => {
  const f = fixture();
  const cache = createCache();
  const adopt = (text: string) => {
    writeFileSync(f.target, text);
    utimesSync(f.target, 1_700_000_000, 1_700_000_000);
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
  const cache = createCache();
  const previous = cache.inputs.observe(f.file('a'), 'directories');
  const scope = createBoundScope(cache, [previous]);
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
  await expectDrift(scope, AnalysisInputDriftError, new Set([unrelated]));
});

it('reads type package metadata once per replay and rejects a replaced manifest', async () => {
  const f = fixture();
  const cache = createCache();
  const root = f.file('a');
  const member = f.file('a/probe');
  const manifest = f.file('a/probe/package.json');
  mkdirSync(member);
  writeFileSync(manifest, '{}');
  const scope = createBoundScope(cache, [
    cache.inputs.observe(root, 'type-packages'),
    cache.inputs.observe(member, 'directory-identity'),
    cache.inputs.observe(manifest, 'manifest'),
  ]);
  const stats = syncSpy(vi.spyOn(fs, 'statSync'));
  const lstats = syncSpy(vi.spyOn(fs, 'lstatSync'));

  await scope.assertStable();
  for (const file of [root, member, manifest]) {
    expect(
      countCallsForPath(stats.mock.calls, file) +
        countCallsForPath(lstats.mock.calls, file),
    ).toBe(1);
  }

  replaceAtomically(f.file('replacement.json'), manifest, '{}');
  await expectDrift(scope, AnalysisInputDriftError);
});

it('rejects a linked package replacement between local type root scans in one replay', () => {
  const f = fixture();
  const root = f.file('types');
  const installed = f.file('node_modules/probe');
  const manifest = f.file('node_modules/probe/package.json');
  mkdirSync(root);
  mkdirSync(installed, { recursive: true });
  writeFileSync(manifest, '{}');
  symlinkSync(installed, f.file('types/probe'), 'junction');
  const cache = createCache();
  cache.inputs.observe(root, 'tree');
  cache.inputs.assertStable();

  const readDirectory = fs.readdirSync;
  let scans = 0;
  syncSpy(
    vi.spyOn(fs, 'readdirSync').mockImplementation((...parameters) => {
      if (parameters[0] === root && ++scans === 2)
        replaceAtomically(f.file('replacement.json'), manifest, '{}');
      return readDirectory(...parameters);
    }),
  );
  expect(() => cache.inputs.assertStable()).toThrow(AnalysisInputDriftError);
  expect(scans).toBe(2);
});

it('shares restoration observations while retaining each context receipt and later drift checks', async () => {
  const f = fixture();
  const records = f.scopes[0]!.snapshot()!;
  const inputs = new EpochInputs();
  const replay = new EpochInputReplay();
  const read = syncSpy(vi.spyOn(fs, 'readFileSync'));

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
  await expectDrift(selected);
});

it('validates shared config metadata without a content read and hashes a touched base once per round', async () => {
  const f = fixture();
  const records = captureConfigReceipt(f.target);
  const content = vi.spyOn(ts.sys, 'readFile');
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

  expect(first.refreshConfigStamps(records)).toEqual(second.snapshot());
  const enclosing = new EpochInputs();
  enclosing.run(() => second.publish());
  expect(enclosing.snapshot()).toEqual(first.snapshot());
  await enclosing.assertStable();
  expect(content).toHaveBeenCalledTimes(
    configFileStamp(f.target) === undefined ? 2 : 1,
  );

  writeFileSync(f.target, VALUE_TWO);
  utimesSync(f.target, previous.atime, touched);
  await expectDrift(enclosing);
  expect(new EpochInputs().validateSynchronous(records)).toBe(false);
});

it('rejects a config receipt after rebinding the lexical path to the same physical file', () => {
  const f = fixture();
  const records = captureConfigReceipt(f.target);
  symlinkSync(f.file('a'), f.file('alias'), 'junction');
  f.retargetView('alias');
  expect(new EpochInputs().validateSynchronous(records)).toBe(false);
});

it('rechecks a missing config once across concurrent and synchronous receipts', async () => {
  const file = fixture().file('absent.json');
  const records = captureConfigReceipt(file);
  const content = vi.spyOn(ts.sys, 'readFile');
  const replay = new EpochInputReplay();

  const asyncResult = new EpochInputs().validate(records, replay);
  expect(new EpochInputs().validateSynchronous(records, replay)).toBe(true);
  expect(await asyncResult).toBe(true);
  expect(content).toHaveBeenCalledTimes(1);

  writeFileSync(file, '{}');
  expect(new EpochInputs().validateSynchronous(records)).toBe(false);
});

it('does not certify stale config text if the file is replaced during the read', () => {
  const f = fixture();
  const seed = new EpochInputs();
  seed.run(() =>
    readTypeScriptConfigInput(f.target, () => {
      const text = ts.sys.readFile(f.target);
      replaceAtomically(f.file('replacement'), f.target, VALUE_TWO);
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

  dispatch();
  expect(countCallsForPath(canonical.mock.calls, f.target)).toBe(1);
  for (const scope of scopes) {
    expect(scope.snapshot()).toEqual(scopes[0]!.snapshot());
  }
  f.retargetView();
  // Reusing the caller's object must still observe its new physical binding.
  expect(dispatch).toThrow(DRIFT_PATTERN);
});

it('reuses bindings within bounded analysis and observes them afresh at stability checks', async () => {
  const f = fixture();
  const inputs = new EpochInputs();
  const canonical = vi.spyOn(fs.realpathSync, 'native');

  inputs.run(() => {
    for (let index = 0; index < 16; index += 1) {
      observeFileText(f.target);
      observeFileBinding(f.target);
    }
  });

  expect(canonical.mock.calls).toHaveLength(1);
  await expect(inputs.assertStable()).resolves.toBeUndefined();
  expect(canonical.mock.calls).toHaveLength(2);

  f.retargetView();
  await expectDrift(inputs);
});

it('shares sibling ancestor reads in one round and reads them again in the next', async () => {
  const f = fixture();
  const inputs = new EpochInputs();
  inputs.run(() => {
    for (let index = 0; index < 32; index += 1) {
      const file = f.file('view', `${index}.ts`);
      writeFileSync(file, VALUE_ONE);
      observeFileText(file);
      observeFileBinding(file);
      readAnalysisInput(
        file,
        () => readPhysicalFileIdentity(file),
        'file-identity',
      );
    }
  });
  const canonical = vi.spyOn(fs.realpathSync, 'native');
  const probe = syncSpy(vi.spyOn(fs, 'lstatSync'));
  const ancestorReads = () =>
    countCallsForPath(probe.mock.calls, f.file('view'));

  const replay = new EpochInputReplay();
  await inputs.assertStable(undefined, replay);
  expect(ancestorReads()).toBe(1);
  if (process.platform !== 'win32') {
    expect(canonical.mock.calls).toHaveLength(1);
    const host = observedResolutionHost(ts, f.file('tsconfig.json'));
    const invalid = f.file('view', 'x'.repeat(300));
    expect(() => replay.runBindings(() => host.fileExists(invalid))).toThrow(
      expect.objectContaining({ code: 'ENAMETOOLONG' }),
    );
  }
  await inputs.assertStable();
  expect(ancestorReads()).toBe(2);

  replaceAtomically(f.file('replacement.ts'), f.file('view/0.ts'), VALUE_ONE);
  await expectDrift(inputs);
});

it('shares ancestor reads across managed outputs while checking each file independently', async () => {
  const f = fixture();
  const files = Array.from({ length: 16 }, (_, index) =>
    f.file('view', `${index}.d.ts`),
  );
  for (const file of files) writeFileSync(file, VALUE_ONE);
  const probe = syncSpy(vi.spyOn(fs, 'lstatSync'));
  const paths = new Set(files);
  const before = EpochInputs.managedOutputs(paths);
  expect(countCallsForPath(probe.mock.calls, f.file('view'))).toBe(1);
  expect(before.keys().toArray()).toEqual(files);

  const changed = files[0]!;
  writePreservingMtime(changed, VALUE_TWO);
  await expectDrift(before.get(changed)!, AnalysisInputDriftError);
  await before.get(files[1]!)!.assertStable();
  const after = EpochInputs.managedOutputs(paths);
  await after.get(changed)!.assertStable();
});

it('recaptures managed output bindings after an equal-content directory retarget', async () => {
  const f = fixture();
  const paths = new Set([f.target]);
  const before = EpochInputs.managedOutputs(paths);
  f.retargetView();
  const after = EpochInputs.managedOutputs(paths);

  await expectDrift(before.get(f.target)!, AnalysisInputDriftError);
  await after.get(f.target)!.assertStable();
});

it('bounds sibling misses per replay and rejects a newly present candidate', async () => {
  const f = fixture();
  const host = observedResolutionHost(ts, f.file('tsconfig.json'));
  const files = Array.from({ length: 96 }, (_, index) =>
    f.file('view', `missing-${index}.ts`),
  );
  const inputs = new EpochInputs();
  inputs.run(() => {
    for (const file of files) expect(host.fileExists(file)).toBe(false);
    expect(host.fileExists(f.target)).toBe(true);
  });
  const probe = syncSpy(vi.spyOn(fs, 'lstatSync'));
  const replay = new EpochInputReplay();
  await inputs.assertStable(undefined, replay);
  if (process.platform !== 'win32') {
    const probes = probe.mock.calls.filter(([file]) =>
      files.includes(String(file)),
    );
    expect(probes.length).toBeLessThan(files.length);
    const tooLong = f.file('view', 'x'.repeat(300));
    expect(() => replay.runBindings(() => host.fileExists(tooLong))).toThrow(
      expect.objectContaining({ code: 'ENAMETOOLONG' }),
    );
  }
  writeFileSync(files.at(-1)!, VALUE_ONE);
  await expectDrift(inputs, AnalysisInputDriftError);
});

it('preserves native canonical spelling and missing-path results in a shared replay', async () => {
  const f = fixture();
  writeFileSync(f.file('a/é.ts'), 'export {};');
  const paths = [
    ...['view/value.ts', 'view/VALUE.ts', 'a/é.ts', 'a/é.ts', 'absent.ts'].map(
      (name) => f.file(name),
    ),
    `${f.file('view')}/`,
    `${f.file('view')}/.`,
    f.file('view'),
    `${f.file('a/value.ts')}/../value.ts`,
  ];
  const inputs = new EpochInputs();
  inputs.run(() => {
    for (const file of paths) observeFileBinding(file);
  });

  await expect(inputs.assertStable()).resolves.toBeUndefined();
  expect(await new EpochInputs().validate(inputs.snapshot()!)).toBe(true);
});

it('preserves native Unicode lookup when checking a batch of sibling bindings', () => {
  const f = fixture();
  const inputs = createCache().inputs;
  for (let index = 0; index < 12; index += 1) {
    const file = f.file('view', `${index}.ts`);
    writeFileSync(file, VALUE_ONE);
    inputs.observe(file, 'binding');
  }
  writeFileSync(f.file('view/ſ.ts'), VALUE_ONE);
  inputs.observe(f.file('view/s.ts'), 'binding');
  expect(() => inputs.assertStable()).not.toThrow();
  f.retargetView();
  expect(() => inputs.assertStable()).toThrow(AnalysisInputDriftError);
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
  const cold = createCache();
  const observe = (cache: NativeAnalysisCache) =>
    cache.epoch.run(() => {
      const version = observeSourceDigest(cache, file);
      readAnalysisFileDigest(tool);
      return version;
    });
  const previousVersion = observe(cold);
  const snapshot = cold.snapshot();
  snapshot.header.baselineTime = initial.mtimeMs + 1;
  const read = syncSpy(vi.spyOn(fs, 'readFileSync'));
  const open = syncSpy(vi.spyOn(fs, 'openSync'));

  const warm = createCache(snapshot);
  expect(observe(warm)).toBe(previousVersion);
  await warm.epoch.assertStable();
  const rehashes = configFileStamp(file) === undefined ? 1 : 0;
  expect(warm.metrics.contentHashes).toBe(rehashes);
  expect(countCallsForPath(read.mock.calls, file)).toBe(rehashes);
  expect(countCallsForPath(open.mock.calls, file) > 0).toBe(
    configFileStamp(file) === undefined,
  );
  expect(countCallsForPath(open.mock.calls, tool) > 0).toBe(true);

  writePreservingMtime(file, after);
  await expectDrift(warm.epoch);
  utimesSync(file, initial.atime, new Date(initial.mtimeMs + 2000));
  const changed = createCache(snapshot);
  expect(observe(changed)).not.toBe(previousVersion);
  expect(changed.metrics.contentHashes).toBe(1);
});

it('retires framework source inputs the current analysis no longer consumes', () => {
  const f = fixture();
  const active = f.file('active.svelte');
  const retired = f.file('retired.svelte');
  for (const file of [active, retired]) writeFileSync(file, '<p>text</p>');

  const cold = createCache();
  observeSourceDigest(cold, active);
  observeSourceDigest(cold, retired);
  const snapshot = cold.snapshot();
  snapshot.header.baselineTime =
    Math.max(statSync(active).mtimeMs, statSync(retired).mtimeMs) + 1;

  const warm = createCache(snapshot);
  observeSourceDigest(warm, active);
  expect(warm.metrics.contentHashes).toBe(
    configFileStamp(active) === undefined ? 1 : 0,
  );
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
    observeDescriptor('content', f.file('a/value.ts'), 'exact');
    observeDescriptor('directory', f.file('a'), true);
    observeDescriptor('directories', f.file('b'), []);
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
    for (const [index, targetPath] of [first, second, first].entries())
      observeAnalysisRead({
        key: String(index),
        path: targetPath,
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
    rootScope.run(() => observeDescriptor('directories', root, [], true));
    const output = toPortablePath(descendant);
    expect(rootScope.affectedOutputs(new Set([output, outside]))).toEqual(
      new Set([output]),
    );
    expect(rootScope.hasAffectedOutput(new Set([outside]))).toBe(false);
  },
);

it('hashes prepared physical TypeScript text only when a scope requests its version', () => {
  const { target } = fixture();
  const payload = JSON.stringify(VALUE_ONE);
  const first = new EpochInputs();
  const second = new EpochInputs();
  const hash = vi.spyOn(Hash.prototype, 'update');
  const contentHashes = () => countCallsForPath(hash.mock.calls, payload);

  const prepared = preparePhysicalContent(target);
  expect(prepared.value).toBe(VALUE_ONE);
  first.run(prepared.observe);
  second.run(prepared.observe);
  expect(contentHashes()).toBe(0);

  const records = first.snapshot();
  expect(records).toHaveLength(1);
  expect(contentHashes()).toBe(1);
  expect(second.snapshot()).toEqual(records);
  expect(contentHashes()).toBe(1);
});

it('uses only current physical absence for a missing TypeScript read', async () => {
  const f = fixture();
  const target = f.file('view', 'missing.ts');
  const inputs = new EpochInputs();
  inputs.run(() => preparePhysicalContent(target).observe());
  const read = syncSpy(vi.spyOn(fs, 'readFileSync'));
  const count = () => countCallsForPath(read.mock.calls, target);

  await inputs.assertStable();
  expect(count()).toBe(0);
  await inputs.assertStable(
    undefined,
    new EpochInputReplay({ strictConfigContents: true }),
  );
  expect(count()).toBe(1);
  f.retargetView();
  await expectDrift(inputs, AnalysisInputDriftError);
  f.retargetView('a');
  writeFileSync(target, VALUE_ONE);
  await expectDrift(inputs, AnalysisInputDriftError);
  expect(count()).toBe(2);
});

it('reuses an owned physical TypeScript text read, with strict, same-mtime, and rebound controls', async () => {
  const f = fixture();
  const inputs = new EpochInputs();
  const seed = (scope: EpochInputs) =>
    scope.run(() => {
      const input = preparePhysicalContent(f.target);
      input.observe();
      return input.value;
    });
  const physical = syncSpy(vi.spyOn(fs, 'readFileSync'));
  const count = () => countCallsForPath(physical.mock.calls, f.target);

  expect(seed(inputs)).toBe(VALUE_ONE);
  expect(count()).toBe(1);
  await inputs.assertStable();
  expect(count()).toBe(configFileStamp(f.target) === undefined ? 2 : 1);

  const beforeStrict = count();
  await inputs.assertStable(
    undefined,
    new EpochInputReplay({ strictConfigContents: true }),
  );
  expect(count()).toBe(beforeStrict + 1);

  writePreservingMtime(f.target, VALUE_TWO);
  const beforeRewrite = count();
  await expectDrift(inputs);
  expect(count()).toBe(beforeRewrite + 1);

  const rebound = new EpochInputs();
  writeFileSync(f.file('b/value.ts'), VALUE_TWO);
  seed(rebound);
  f.retargetView();
  await expectDrift(rebound);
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
      changed: VALUE_TWO,
      missing: undefined,
    }[change];
    const original = ts.sys.readFile;
    const reader = vi
      .spyOn(ts.sys, 'readFile')
      .mockImplementation((file) =>
        file === f.target ? replacement : original(file),
      );

    expect(host.readFile(f.target)).toBe(replacement);
    if (change === 'same') await inputs.assertStable();
    else await expectDrift(inputs);

    reader.mockClear();
    const replay = new EpochInputReplay();
    const asyncValidation = new EpochInputs().validate(records, replay);
    expect(new EpochInputs().validateSynchronous(records, replay)).toBe(
      change === 'same',
    );
    expect(await asyncValidation).toBe(change === 'same');
    expect(countCallsForPath(reader.mock.calls, f.target)).toBe(1);
  },
);

it('keeps physical and Vue overlay readers independent in one replay', async () => {
  const f = fixture();
  const cache = createCache();
  cache.inputs.sourceDigest(f.target);
  const system = createVueOverlaySystem({
    tsModule: ts,
    virtualFiles: new Map([[f.target, VALUE_TWO]]),
  });
  const overlay = observedResolutionHost(ts, f.file('tsconfig.json'), system);
  const physical = observedResolutionHost(ts, f.file('tsconfig.json'));
  const diskScope = new EpochInputs(cache.inputs);

  expect(cache.epoch.run(() => overlay.readFile(f.target))).toBe(VALUE_TWO);
  expect(diskScope.run(() => physical.readFile(f.target))).toBe(VALUE_ONE);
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
  const cache = createCache();
  let overlay = VALUE_ONE;
  const scopeFor = (read: () => string) => {
    const host = observedResolutionHost(ts, f.file('tsconfig.json'), {
      ...ts.sys,
      readFile: (file) => (file === f.target ? read() : ts.sys.readFile(file)),
    });
    const scope = new EpochInputs(cache.inputs);
    expect(scope.run(() => host.readFile(f.target))).toBe(VALUE_ONE);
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
  expect(published).toEqual([VALUE_ONE, VALUE_ONE]);

  overlay = VALUE_TWO;
  const replay = new EpochInputReplay();
  await first.assertStable(undefined, replay);
  await expectDrift(second, AnalysisInputDriftError, undefined, replay);
});

it('qualifies both the digest and text after an equal-mtime source edit', async () => {
  const f = fixture();
  const cold = createCache();
  cold.inputs.sourceDigest(f.target);
  const snapshot = cold.snapshot();
  snapshot.header.baselineTime = statSync(f.target).mtimeMs + 1;
  writePreservingMtime(f.target, VALUE_TWO);
  const warm = createCache(snapshot);
  expect(warm.inputs.sourceDigest(f.target)).toBe(digestFile(f.target).hash);
  expect(warm.epoch.run(() => observeFileText(f.target))).toBe(VALUE_TWO);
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
  await expectDrift(restored, AnalysisInputDriftError);
});

it('normalizes separators for materialized staged-realpath while rejecting case or target changes', async () => {
  const f = fixture();
  const importer = f.file('a/value.ts');
  const directory = f.file('a/node_modules/dep');
  const manifest = f.file('a/node_modules/dep/package.json');
  const target = f.file('a/node_modules/dep/index.d.ts');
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

  const receipt = inputs.snapshot({ physicalOnly: true })!;
  mkdirSync(directory, { recursive: true });
  for (const [file, text] of staged) writeFileSync(file, text);

  const original = ts.sys.realpath!;
  let returnedTarget = target.replaceAll('/', '\\');
  vi.spyOn(ts.sys, 'realpath').mockImplementation((file) =>
    file === target ? returnedTarget : original(file),
  );

  await expect(inputs.assertStable()).resolves.toBeUndefined();
  const restored = new EpochInputs();
  expect(restored.validateSynchronous(receipt)).toBe(true);
  await expect(restored.assertStable()).resolves.toBeUndefined();
  expect(await new EpochInputs().validate(receipt)).toBe(true);

  for (const drifted of [
    target.replace('/dep/', '/DEP/').replaceAll('/', '\\'),
    f.file('b/dep/index.d.ts').replaceAll('/', '\\'),
  ]) {
    returnedTarget = drifted;
    expect(new EpochInputs().validateSynchronous(receipt)).toBe(false);
    expect(await new EpochInputs().validate(receipt)).toBe(false);
    await expectDrift(inputs, AnalysisInputDriftError);
  }
});

it('replays async observations concurrently while preserving receipt-order drift reporting and per-round bindings', async () => {
  const f = fixture();
  mkdirSync(f.file('a/async'), { recursive: true });
  const first = f.file('view/async/first.ts');
  const second = f.file('view/async/second.ts');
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

  const probe = syncSpy(vi.spyOn(fs, 'lstatSync'));
  const ancestorReads = () =>
    countCallsForPath(probe.mock.calls, f.file('view/async'));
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
});

it('reuses physical configStamp on unmodified observedResolutionHost reads while catching same-mtime rewrites and strictConfigContents', async () => {
  const f = fixture();
  mkdirSync(f.file('pkg'), { recursive: true });
  const target = f.file('pkg/index.ts');
  const alt = f.file('pkg/alt.ts');
  const link = f.file('pkg/link.ts');
  writeFileSync(target, VALUE_ONE);
  writeFileSync(alt, VALUE_ONE);
  symlinkSync(target, link);

  const host = observedResolutionHost(ts, f.file('pkg/tsconfig.json'));
  const inputs = new EpochInputs();
  const observed = inputs.run(() => ({
    target: host.readFile!(target),
    link: host.readFile!(link),
  }));
  expect(observed).toEqual({ target: VALUE_ONE, link: VALUE_ONE });

  const readSpy = syncSpy(vi.spyOn(fs, 'readFileSync'));
  await inputs.assertStable();
  expect(countCallsForPath(readSpy.mock.calls, target)).toBe(0);
  expect(countCallsForPath(readSpy.mock.calls, link)).toBe(0);

  await inputs.assertStable(
    undefined,
    new EpochInputReplay({ strictConfigContents: true }),
  );
  expect(countCallsForPath(readSpy.mock.calls, target)).toBeGreaterThan(0);

  // Same-size rewrite preserving mtime still triggers drift (ctime/strict check).
  writePreservingMtime(target, VALUE_TWO);
  await expectDrift(inputs, AnalysisInputDriftError);

  // Restore original content, then retarget the symlink to another file.
  writeFileSync(target, VALUE_ONE);
  const linkInputs = new EpochInputs();
  linkInputs.run(() => host.readFile!(link));
  rmSync(link);
  symlinkSync(alt, link);
  await expectDrift(linkInputs, AnalysisInputDriftError);
});

it.each(['return', 'throw'] as const)(
  'detaches callbacks inherited by a long-lived tool after synchronous %s',
  (outcome) => {
    const { target } = fixture();
    const scope = new EpochInputs();
    let late!: () => void;
    const run = () =>
      scope.run(() => {
        late = AsyncLocalStorage.bind(() => {
          observeFileText(target);
        });
        if (outcome === 'throw') throw new Error('tool failed');
      });
    if (outcome === 'throw') expect(run).toThrow('tool failed');
    else run();
    late();
    expect(scope.hasReads).toBe(false);
  },
);

it.each(['resolve', 'reject'] as const)(
  'keeps nested reads through await and detaches inherited batches after %s',
  async (outcome) => {
    const { target, file } = fixture();
    const source = new EpochInputs();
    source.run(() => observeFileText(file('b/value.ts')));
    const outer = new EpochInputs();
    const inner = new EpochInputs();
    let late!: () => void;
    const result = outer.run(() =>
      inner.collect(async () => {
        late = AsyncLocalStorage.bind(() => source.publish());
        await Promise.resolve();
        observeFileText(target);
        if (outcome === 'reject') throw new Error('tool failed');
      }),
    );
    if (outcome === 'reject')
      await expect(result).rejects.toThrow('tool failed');
    else await result;
    late();
    expect([...inner.paths]).toEqual([target]);
    expect([...outer.paths]).toEqual([target]);
  },
);

it('deduplicates repeated batch publishes across nested EpochInputs while preserving drift and mutations', () => {
  const f = fixture();
  const extra = f.file('extra.ts');
  writeFileSync(extra, VALUE_TWO);

  const source = new EpochInputs();
  source.run(() => observeFileText(f.target));

  const outer = new EpochInputs();
  const inner = new EpochInputs();
  const callbackPaths: string[] = [];

  outer.run(() => {
    inner.collect(() => {
      withAdditionalAnalysisReads(
        (input) => {
          callbackPaths.push(input.path);
        },
        () => {
          source.publish();
          source.publish();
        },
      );
    });
  });

  expect([...outer.paths]).toEqual([f.target]);
  expect([...inner.paths]).toEqual([f.target]);
  expect(callbackPaths).toEqual([f.target, f.target]);

  // Adding a read to `source` bumps its revision so `outer` receives the new read.
  source.run(() => observeFileText(extra));
  outer.run(() => {
    source.publish();
  });
  expect(outer.paths.has(extra)).toBe(true);

  // Publishing a conflicting observation into `outer` still throws drift.
  writeFileSync(f.target, VALUE_TWO);
  const conflicting = new EpochInputs();
  conflicting.run(() => observeFileText(f.target));
  expect(() => {
    outer.run(() => {
      conflicting.publish();
    });
  }).toThrow(AnalysisInputDriftError);
});

it('reuses configStamp on restored typescript-content probes while catching rewrites and strictConfigContents', async () => {
  const f = fixture();
  const captured = new EpochInputs();
  captured.run(() =>
    readAnalysisInput(
      f.target,
      () => ts.sys.readFile(f.target),
      'typescript-content',
    ),
  );
  const receipt = captured.snapshot({ physicalOnly: true })!;
  const restored = new EpochInputs();
  expect(restored.validateSynchronous(receipt)).toBe(true);

  const readSpy = syncSpy(vi.spyOn(fs, 'readFileSync'));
  await restored.assertStable();
  if (configFileStamp(f.target) !== undefined) {
    expect(countCallsForPath(readSpy.mock.calls, f.target)).toBe(0);
  }

  await restored.assertStable(
    undefined,
    new EpochInputReplay({ strictConfigContents: true }),
  );
  expect(countCallsForPath(readSpy.mock.calls, f.target)).toBeGreaterThan(0);

  writePreservingMtime(f.target, VALUE_TWO);
  await expectDrift(restored, AnalysisInputDriftError);
});

it('persists and reuses configStamp on physical typescript-content snapshots during validateSynchronous while catching rewrites and strictConfigContents', async () => {
  const f = fixture();
  mkdirSync(f.file('pkg'), { recursive: true });
  const target = f.file('pkg/index.ts');
  const alt = f.file('pkg/alt.ts');
  writeFileSync(target, VALUE_ONE);
  writeFileSync(alt, VALUE_ONE);

  const host = observedResolutionHost(ts, f.file('pkg/tsconfig.json'));
  const captured = new EpochInputs();
  captured.run(() => host.readFile!(target));
  const receipt = captured.snapshot({ physicalOnly: true })!;
  const expectedStamp = configFileStamp(target);
  expect(receipt).toHaveLength(1);
  expect(receipt[0]!.configStamp).toBe(expectedStamp);

  const readSpy = syncSpy(vi.spyOn(fs, 'readFileSync'));
  const restored = new EpochInputs();
  expect(restored.validateSynchronous(receipt)).toBe(true);
  if (expectedStamp !== undefined) {
    expect(countCallsForPath(readSpy.mock.calls, target)).toBe(0);
  }

  const strictRestored = new EpochInputs();
  expect(
    strictRestored.validateSynchronous(
      receipt,
      new EpochInputReplay({ strictConfigContents: true }),
    ),
  ).toBe(true);
  expect(countCallsForPath(readSpy.mock.calls, target)).toBeGreaterThan(0);

  // Same-size rewrite preserving mtime invalidates the persisted stamp.
  writePreservingMtime(target, VALUE_TWO);
  expect(new EpochInputs().validateSynchronous(receipt)).toBe(false);
  await expectDrift(restored, AnalysisInputDriftError);
});

it('reuses shared directoryStamps in validateWithStamps while still detecting directory mutations', async () => {
  const f = fixture();
  mkdirSync(f.file('pkg/src'), { recursive: true });
  const entry = f.file('pkg/src/index.ts');
  writeFileSync(entry, VALUE_ONE);

  const inputs = new EpochInputs();
  inputs.run(() => {
    observeFileText(entry);
    readAnalysisInput(
      f.file('pkg/src'),
      () => fs.existsSync(f.file('pkg/src')),
      'directory',
    );
  });

  const sharedDirectoryStamps = new Map<string, string>();
  const firstReplay = new EpochInputReplay();
  const firstStamps = await validateWithStamps(
    inputs.paths,
    f.file(),
    firstReplay,
    () => inputs.assertStable(undefined, firstReplay),
    sharedDirectoryStamps,
  );
  expect(firstStamps).toBeDefined();
  expect(sharedDirectoryStamps.has(f.file('pkg/src'))).toBe(true);

  const readdirSpy = syncSpy(vi.spyOn(fs, 'readdirSync'));
  const secondReplay = new EpochInputReplay();
  const secondStamps = await validateWithStamps(
    inputs.paths,
    f.file(),
    secondReplay,
    () => inputs.assertStable(undefined, secondReplay),
    sharedDirectoryStamps,
  );
  expect(secondStamps).toEqual(firstStamps);
  expect(countCallsForPath(readdirSpy.mock.calls, f.file('pkg/src'))).toBe(0);

  // Adding a sibling updates the directory mtime/ctime and invalidates stamps.
  writeFileSync(f.file('pkg/src/extra.ts'), VALUE_TWO);
  expect(areExecutionStampsCurrent(secondStamps!)).toBe(false);
});

it('deduplicates repeated assertStable checks within one replay round while revalidating after mutation or a fresh round', async () => {
  const f = fixture();
  const extra = f.file('extra.ts');
  writeFileSync(extra, VALUE_ONE);

  let targetReads = 0;
  let extraReads = 0;
  const epoch = new EpochInputs();
  epoch.run(() => {
    observeAnalysisRead({
      key: JSON.stringify(['custom-target', f.target]),
      path: f.target,
      value: VALUE_ONE,
      read: () => {
        targetReads += 1;
        return readFileSync(f.target, 'utf8');
      },
    });
  });

  const sharedReplay = new EpochInputReplay();
  await epoch.assertStable(undefined, sharedReplay);
  await epoch.assertStable(undefined, sharedReplay);
  expect(targetReads).toBe(1);

  // Appending a new read bumps the epoch revision, forcing revalidation in the same round.
  epoch.run(() => {
    observeAnalysisRead({
      key: JSON.stringify(['custom-extra', extra]),
      path: extra,
      value: VALUE_ONE,
      read: () => {
        extraReads += 1;
        return readFileSync(extra, 'utf8');
      },
    });
  });
  await epoch.assertStable(undefined, sharedReplay);
  expect(targetReads).toBe(1);
  expect(extraReads).toBe(1);

  // A fresh replay round still reads live from disk and detects edits.
  writeFileSync(extra, VALUE_TWO);
  await expectDrift(epoch, AnalysisInputDriftError);
});

it('omits only the same observation bound to a compiler subscriber', () => {
  const { target } = fixture();
  const projection = new EpochInputs();
  const compiler = new EpochInputs();
  projection.collect(() => {
    compiler.collect(() => observeFileText(target));
    observeFileBinding(target);
  });
  const external = projection.snapshot({ coveredBy: compiler });
  expect(external?.map((row) => row.descriptor.kind)).toEqual(['file-binding']);
  // A separate read with identical key, bytes and binding is still independent.
  const other = new EpochInputs();
  other.collect(() => observeFileText(target));
  expect(projection.snapshot({ coveredBy: other })).toEqual(
    projection.snapshot(),
  );
  expect(compiler.snapshot()).toHaveLength(1);
});
