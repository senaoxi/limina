import {
  type AnalysisRead,
  observeAnalysisRead,
  readStampedContentInput,
  withAnalysisReads,
} from '#utils/analysis-input';
import { configFileStamp } from '#utils/config-file-stamp';
import { pathBinding, PathBindingReplay } from '#utils/path-binding';
import { PhysicalFileReplay } from '#utils/physical-file-identity';
import { ResidentAnalysis } from '#utils/resident-analysis';
import { readTypeScriptDirectoryWithReplay } from '#utils/typescript-directory-replay';
import { workflowMode } from '#utils/workflow-mode';
import fs from 'node:fs';
import { mkdir, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import {
  EpochInputReplay,
  EpochInputs,
} from '../core/analysis-cache/epoch-inputs';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { bindResolutionExecutionInputs } from '../core/analysis-cache/resolution-execution-inputs';
import { nativeContextInputs } from '../core/typescript-semantic/native-context-inputs';
import {
  nativeFingerprint,
  withNativeFingerprintRecords,
} from '../core/typescript-semantic/native-file-identity';
import { observeNativeHostInputs } from '../core/typescript-semantic/native-host-inputs';
import { NativeIdentityObservations } from '../core/typescript-semantic/native-identity-observations';
import { observedResolutionHost } from '../core/typescript-semantic/observed-resolution-host';
import {
  areVirtualResolutionInputsCurrent,
  VirtualResolutionInputs,
  withVirtualResolutionFiles,
} from '../core/typescript-semantic/virtual-resolution-host';
import { createWorkspaceSourceBoundary } from '../core/typescript-semantic/workspace-source-boundary';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function setup() {
  const fixture = await createSemanticRepairFixture({});
  cleanups.push(fixture.cleanup);
  return {
    generation: new NativeAnalysisCache('physical-observations').inputs,
    path: fixture.path,
  };
}

function standardHost(): ts.CompilerHost {
  const host = ts.createCompilerHost({});
  observeNativeHostInputs(host, true);
  return host;
}

function scoped<T>(generation: NativeAnalysisCache['inputs'], read: () => T) {
  const scope = new EpochInputs(generation);
  const observed: AnalysisRead[] = [];
  const result = withAnalysisReads(
    (input) => {
      observed.push(input);
    },
    () => scope.collect(read),
  );
  scope.compact();
  const published: AnalysisRead[] = [];
  withAnalysisReads(
    (input) => {
      published.push(input);
    },
    () => scope.publish(),
  );
  return { result, observed, published, scope };
}

it('shares equal stock receipts after each physical read and applies output exceptions per scope', async () => {
  const { path, generation } = await setup();
  const target = path('missing.ts');
  const physical = vi.spyOn(ts.sys, 'fileExists');
  const a = scoped(generation, () => standardHost().fileExists(target));
  const b = scoped(generation, () => standardHost().fileExists(target));
  expect(physical.mock.calls.filter(([path]) => path === target)).toHaveLength(
    2,
  );
  expect([a.result, b.result]).toEqual([false, false]);
  expect(a.observed[0]).not.toBe(b.observed[0]);
  expect(a.published[0]).toBe(b.published[0]);
  const projection = { physicalOnly: true, sharePhysicalRecords: true };
  const first = a.scope.snapshot(projection)!;
  const second = b.scope.snapshot(projection)!;
  expect(first).toEqual(a.scope.snapshot());
  expect(Reflect.set(first[0]!, 'version', 'changed')).toBe(false);
  expect(Reflect.set(first[0]!.descriptor, 'path', 'changed')).toBe(false);
  first.pop();
  expect(second).toEqual(b.scope.snapshot());
  const output = a.scope.snapshot({ physicalOnly: true })![0]!;
  expect(Reflect.set(output, 'version', 'changed')).toBe(true);
  expect(Reflect.set(output.descriptor, 'path', 'changed')).toBe(true);
  expect(b.scope.snapshot({ physicalOnly: true })).toEqual(second);
  const other = scoped(new NativeAnalysisCache('other').inputs, () =>
    standardHost().fileExists(target),
  );
  expect(other.published[0]).not.toBe(a.published[0]);

  await writeFile(target, 'export {};');
  const replay = new EpochInputReplay();
  await expect(
    a.scope.assertStable(new Set([target]), replay),
  ).resolves.toBeUndefined();
  await expect(b.scope.assertStable(undefined, replay)).rejects.toThrow(target);
});

it.runIf(workflowMode() === 'active')(
  'keeps restored stat and compiler file reads independent during the same validation round',
  async () => {
    const { path, generation } = await setup();
    const target = path('missing.ts');
    const seed = scoped(generation, () => standardHost().fileExists(target));
    const records = seed.scope.snapshot()!;
    const stat = new EpochInputs();
    const compiler = new EpochInputs();
    expect(stat.validateSynchronous(records)).toBe(true);
    expect(
      compiler.validateSynchronous(
        records,
        new EpochInputReplay({ strictConfigContents: true }),
      ),
    ).toBe(true);
    const fileExists = ts.sys.fileExists;
    vi.spyOn(ts.sys, 'fileExists').mockImplementation(
      (file) => file === target || fileExists(file),
    );
    const replay = new EpochInputReplay();
    await stat.assertStable(undefined, replay);
    await expect(compiler.assertStable(undefined, replay)).rejects.toThrow(
      target,
    );
  },
);

it.runIf(workflowMode() === 'active')(
  'shares a restored declaration across projects only after each project reads it',
  async () => {
    const { path, generation } = await setup();
    const target = path('shared.d.ts');
    await writeFile(target, 'export type Shared = string;');
    const records = scoped(generation, () =>
      standardHost().readFile(target),
    ).scope.snapshot()!;
    const read = vi.spyOn(ts.sys, 'readFile');
    const epoch = new EpochInputs(generation);
    const published: AnalysisRead[] = [];
    const restore = () => {
      const project = new EpochInputs(generation);
      expect(project.validateSynchronous(records)).toBe(true);
      epoch.append(project);
      const selected = epoch.selectRecords(records)!;
      withAnalysisReads(
        (input) => {
          published.push(input);
        },
        () => selected.publish(),
      );
      return selected;
    };
    const first = restore();
    const second = restore();
    expect(read.mock.calls.filter(([file]) => file === target)).toHaveLength(2);
    expect(published).toHaveLength(2);
    expect(published[1]).toBe(published[0]);
    await writeFile(target, 'export type Shared = number;');
    await expect(first.assertStable()).rejects.toThrow(target);
    await expect(second.assertStable()).rejects.toThrow(target);
  },
);

it('keeps a copied observation bound to its own reader', async () => {
  const { path, generation } = await setup();
  const target = path('missing.ts');
  const stock = scoped(generation, () => standardHost().fileExists(target));
  const original = stock.observed[0]!;
  let isPresent = false;
  const isAvailable = () => isPresent;
  const copy = Object.defineProperties(
    { ...original, replayReader: isAvailable },
    {
      ...Object.getOwnPropertyDescriptors(original),
      read: { value: isAvailable },
    },
  );
  const custom = scoped(generation, () => observeAnalysisRead(copy));
  isPresent = true;
  const replay = new EpochInputReplay();
  await expect(
    stock.scope.assertStable(undefined, replay),
  ).resolves.toBeUndefined();
  await expect(custom.scope.assertStable(undefined, replay)).rejects.toThrow(
    target,
  );
});

it('matches unbatched root aliases and rechecks the physical parent on each boundary', async () => {
  const { path } = await setup();
  const alias = path('roots');
  const names = Array.from(
    { length: 12 },
    (_, index) => `member ${index}#源.ts`,
  );
  for (const parent of ['first', 'second']) {
    await mkdir(path(parent));
    for (const name of names)
      await writeFile(path(`${parent}/${name}`), 'export {};');
  }
  const roots = names.map((name) => path(`roots/${name}`));
  await symlink(path('first'), alias, 'junction');
  const first = createWorkspaceSourceBoundary(roots);
  expect(first.identity).toBe(
    createWorkspaceSourceBoundary(roots.values()).identity,
  );
  expect(first.has(path(`first/${names[0]}`))).toBe(true);
  await unlink(alias);
  await symlink(path('second'), alias, 'junction');
  const second = createWorkspaceSourceBoundary(roots);
  expect(second.identity).not.toBe(first.identity);
  expect(second.identity).toBe(
    createWorkspaceSourceBoundary(roots.values()).identity,
  );
  expect(second.has(path(`first/${names[0]}`))).toBe(false);
  expect(second.has(path(`second/${names[0]}`))).toBe(true);
});

it('keeps replayed leaf bindings frozen and specific to the path and round', async () => {
  const { path } = await setup();
  const folder = path('original');
  const alias = path('alias');
  await mkdir(folder);
  await symlink(folder, alias, 'junction');
  const missing = path('original/entry.ts');
  const linked = path('alias/entry.ts');
  const paths = [missing, linked, folder, path('original/other.ts')];
  const first = paths.map(pathBinding);
  const replay = new PathBindingReplay({ reuseLeafBindings: true });
  const observe = () => replay.run(() => paths.map(pathBinding));
  expect(observe()).toEqual(first);
  await writeFile(missing, 'export {};');
  const again = observe();
  expect(again).toEqual(first);
  for (const value of again) expect(Object.isFrozen(value)).toBe(true);
  expect(pathBinding(missing)).not.toEqual(first[0]);
  expect(pathBinding(linked)).not.toEqual(first[1]);
});

it('keeps an owned resolution key distinct from a mutable read with another descriptor', async () => {
  const { path } = await setup();
  const cache = new NativeAnalysisCache('replay-keys');
  const scope = new EpochInputs(cache.inputs);
  const target = path('missing.ts');
  bindResolutionExecutionInputs(
    scope,
    cache,
    [],
    [cache.inputs.observe(target, 'file')],
  );
  const published: AnalysisRead[] = [];
  withAnalysisReads(
    (input) => {
      published.push(input);
    },
    () => scope.publish(),
  );
  const original = published[0]!;
  if (workflowMode() === 'active') {
    expect(Reflect.set(original, 'key', 'other')).toBe(false);
    expect(Reflect.set(original.descriptor!, 'path', 'other')).toBe(false);
  }
  const copy: AnalysisRead = {
    ...original,
    descriptor: { kind: 'file', path: path('other.ts') },
    read: () => false,
  };
  const custom = scoped(cache.inputs, () => observeAnalysisRead(copy));
  copy.read = () => true;
  const replay = new EpochInputReplay();
  await scope.assertStable(undefined, replay);
  await expect(custom.scope.assertStable(undefined, replay)).rejects.toThrow(
    target,
  );
});

it.each(['fileExists', 'directoryExists'] as const)(
  'replays a custom resolution %s after an equal stock answer',
  async (method) => {
    const { path, generation } = await setup();
    const target = path('absent');
    let isPresent = false;
    const config = path('tsconfig.json');
    const physical = observedResolutionHost(ts, config);
    const overlay = observedResolutionHost(ts, config, {
      ...ts.sys,
      [method]: () => isPresent,
    });
    const stock = scoped(generation, () => physical[method]!(target));
    const custom = scoped(generation, () => overlay[method]!(target));
    expect([stock.result, custom.result]).toEqual([false, false]);
    isPresent = true;
    const replay = new EpochInputReplay();
    await expect(
      stock.scope.assertStable(undefined, replay),
    ).resolves.toBeUndefined();
    await expect(custom.scope.assertStable(undefined, replay)).rejects.toThrow(
      target,
    );
  },
);

it('keeps distinct physical directory bindings when the existence result stays equal', async () => {
  const { path, generation } = await setup();
  const target = path('directory');
  await mkdir(path('previous'));
  await mkdir(path('current'));
  await symlink(path('previous'), target, 'junction');
  const a = scoped(generation, () => standardHost().directoryExists!(target));
  await unlink(target);
  await symlink(path('current'), target, 'junction');
  const b = scoped(generation, () => standardHost().directoryExists!(target));
  expect([a.result, b.result]).toEqual([true, true]);
  const [before] = a.scope.snapshot()!;
  const [after] = b.scope.snapshot()!;
  expect(after!.version).toBe(before!.version);
  expect(after!.binding).not.toBe(before!.binding);
  expect(a.published[0]).not.toBe(b.published[0]);
  await expect(a.scope.assertStable()).rejects.toThrow(target);
  await expect(b.scope.assertStable()).resolves.toBeUndefined();
});

it('retains custom readers and keeps staged answers separate from physical fallback', async () => {
  const { path, generation } = await setup();
  const target = path('staged.ts');
  let isPresent = false;
  const aHost = ts.createCompilerHost({});
  const bHost = ts.createCompilerHost({});
  aHost.fileExists = () => isPresent;
  bHost.fileExists = () => false;
  observeNativeHostInputs(aHost);
  observeNativeHostInputs(bHost);
  const a = scoped(generation, () => aHost.fileExists(target));
  const b = scoped(generation, () => bHost.fileExists(target));
  expect(a.published[0]).not.toBe(b.published[0]);
  isPresent = true;
  await expect(a.scope.assertStable()).rejects.toThrow(target);
  await expect(b.scope.assertStable()).resolves.toBeUndefined();

  const virtual = withVirtualResolutionFiles(
    standardHost(),
    new Map([[target, 'export {};']]),
  );
  const staged = scoped(generation, () => virtual.fileExists(target));
  expect(staged.result).toBe(true);
  expect(staged.scope.snapshot()).toEqual([]);
  const physical = scoped(generation, () => standardHost().fileExists(target));
  expect(physical.result).toBe(false);
  expect(physical.scope.snapshot()).toHaveLength(1);
});

it('rechecks a replaced declaration even when its text and spelling are unchanged', async () => {
  const { path, generation } = await setup();
  const target = path('input.d.ts');
  await writeFile(target, 'export {};');
  const capture = () =>
    scoped(generation, () =>
      new NativeIdentityObservations('project').read(target),
    );
  const a = capture();
  const b = capture();
  await rename(target, path('previous.d.ts'));
  await writeFile(target, 'export {};');
  const fresh = capture();
  const replay = new EpochInputReplay();
  await fresh.scope.assertStable(undefined, replay);
  await expect(a.scope.assertStable(undefined, replay)).rejects.toThrow(target);
  await expect(b.scope.assertStable(undefined, replay)).rejects.toThrow(target);
});

it('rejects drift in shared stock compiler text while a same-text overlay stays valid', async () => {
  const { path, generation } = await setup();
  const target = path('ambient.d.ts');
  await writeFile(target, 'export {};');
  const a = scoped(generation, () => standardHost().readFile(target));
  const b = scoped(generation, () => standardHost().readFile(target));
  const host = ts.createCompilerHost({});
  host.readFile = () => 'export {};';
  observeNativeHostInputs(host);
  const overlay = scoped(generation, () => host.readFile(target));
  expect(a.result).toBe(overlay.result);
  expect(b.result).toBe(overlay.result);
  await writeFile(target, 'export type T = 0;');
  const replay = new EpochInputReplay();
  await overlay.scope.assertStable(undefined, replay);
  await expect(a.scope.assertStable(undefined, replay)).rejects.toThrow(target);
  await expect(b.scope.assertStable(undefined, replay)).rejects.toThrow(target);
});

it('replays compiler text with the originating custom host even when bytes initially match', async () => {
  const { path, generation } = await setup();
  const target = path('ambient.d.ts');
  let text = 'export {};';
  const capture = (read: () => string) => {
    const host = ts.createCompilerHost({});
    host.readFile = read;
    observeNativeHostInputs(host);
    return scoped(generation, () => host.readFile(target));
  };
  const a = capture(() => 'export {};');
  const b = capture(() => text);
  text = 'export type T = 0;';
  const replay = new EpochInputReplay();
  await a.scope.assertStable(undefined, replay);
  await expect(b.scope.assertStable(undefined, replay)).rejects.toThrow(target);
});

it('preserves exact receipt order and drift checks across overlapping compacted scopes', async () => {
  const { path, generation } = await setup();
  const files = Array.from({ length: 175 }, (_, index) =>
    path(`ref-${index}.ts`),
  );
  const other = path('other.ts');
  const host = standardHost();
  const capture = (paths: string[]) =>
    scoped(generation, () => paths.map((file) => host.fileExists(file))).scope;
  const first = capture(files);
  const shifted = [
    other,
    ...files.slice(0, 129),
    ...files.slice(129).toReversed(),
  ];
  const second = capture(shifted);
  const third = capture(files.toReversed());
  const versions = first.snapshot()!;
  const changed = files[71]!;
  second.collect(() => host.fileExists(path('new.ts')));
  second.compact();
  expect(second.snapshot()!.map((row) => row.path)).toEqual([
    ...shifted,
    path('new.ts'),
  ]);
  expect(first.snapshot()).toEqual(versions);
  expect(third.snapshot()).toEqual(versions.toReversed());
  expect(second.hasAffectedOutput(new Set([other]))).toBe(true);
  expect(first.hasAffectedOutput(new Set([other]))).toBe(false);
  await writeFile(changed, 'export {};');
  const replay = new EpochInputReplay();
  for (const scope of [third, first, second])
    await expect(scope.assertStable(undefined, replay)).rejects.toThrow(
      changed,
    );
});

it('qualifies a staged resolution by actual reads, missing alternatives and directory probes', async () => {
  const { path } = await setup();
  const declaration = path('mirror/module.d.ts');
  const source = path('mirror/module.ts');
  const files = new Map([[declaration, 'export declare const value: 1;']]);
  const overlay = new VirtualResolutionInputs();
  const host = withVirtualResolutionFiles(standardHost(), files, [], {
    overlay,
  });
  const resolve = (resolver: ts.ModuleResolutionHost) =>
    ts.resolveModuleName(
      './mirror/module',
      path('app.ts'),
      {
        moduleResolution: ts.ModuleResolutionKind.Bundler,
      },
      resolver,
    ).resolvedModule?.resolvedFileName;
  expect(resolve(host)).toBe(declaration);
  expect(host.readFile(declaration)).toBe(files.get(declaration));
  expect(host.directoryExists!(path('other'))).toBe(false);

  const isCurrent = (key: string, value: string) =>
    areVirtualResolutionInputsCurrent(overlay, new Map(files).set(key, value));
  expect(isCurrent(path('unused/module.ts'), 'export {}')).toBe(true);
  expect(isCurrent(declaration, 'export declare const value: 2;')).toBe(false);
  expect(isCurrent(path('other/new.ts'), 'export {}')).toBe(false);
  const shadow = new Map(files).set(source, 'export const value = 2;');
  const shadowHost = withVirtualResolutionFiles(standardHost(), shadow);
  expect(resolve(shadowHost)).toBe(source);
  expect(areVirtualResolutionInputsCurrent(overlay, shadow)).toBe(false);
});

it('isolates staged directory inventories from replaced keys and planned outputs', async () => {
  const { path } = await setup();
  const overlay = new Map([[path('first/a.ts'), 'before']]);
  const createHost = (planned: string[] = []) =>
    withVirtualResolutionFiles(standardHost(), overlay, planned);
  const old = createHost();
  overlay.set(path('first/a.ts'), 'after');
  expect(createHost().readFile(path('first/a.ts'))).toBe('after');
  overlay.delete(path('first/a.ts'));
  overlay.set(path('second/a.ts'), 'replacement');
  const current = createHost();
  const planned = createHost([path('third/b.d.ts')]);
  expect(old.directoryExists!(path('first'))).toBe(true);
  expect(current.directoryExists!(path('first'))).toBe(false);
  expect(current.directoryExists!(path('second'))).toBe(true);
  expect(current.directoryExists!(path('third'))).toBe(false);
  expect(planned.directoryExists!(path('third'))).toBe(true);
  expect(planned.fileExists(path('third/b.d.ts'))).toBe(false);
  expect(createHost().directoryExists!(path('third'))).toBe(false);
});

it.each(['uncached', 'resident'] as const)(
  'replays the stamped TypeScript implementation without rereading it across %s contexts',
  async (mode) => {
    const { path: fixturePath } = await setup();
    const entry = fixturePath('src/index.ts');
    const configPath = fixturePath('tsconfig.json');
    await mkdir(fixturePath('src'), { recursive: true });
    await writeFile(entry, 'export const answer = 42;\n');
    const typeScriptPath = createRequire(import.meta.url).resolve('typescript');
    const project = {
      configPath,
      fileNames: [entry],
      options: {},
      workspaceSourceBoundary: createWorkspaceSourceBoundary([entry]),
    };
    const reads = vi.spyOn(fs, 'readFileSync');
    syncBuiltinESMExports();
    const countTypeScriptReads = () =>
      reads.mock.calls.filter(([file]) => file === typeScriptPath).length;
    const resident = new ResidentAnalysis(() => {});
    const collect = () => {
      const cache =
        mode === 'resident'
          ? new NativeAnalysisCache('typescript', undefined, {
              allowResidentReuse: true,
            })
          : undefined;
      const scope = new EpochInputs(cache?.inputs);
      const result = scope.collect(() => nativeContextInputs(project, cache));
      const published: AnalysisRead[] = [];
      withAnalysisReads(
        (input) => {
          published.push(input);
        },
        () => scope.publish(),
      );
      const implementationRead = published.find(
        (input) => input.path === typeScriptPath,
      );
      return {
        fingerprint: result.context.inputs.typescriptImplementation,
        implementationRead,
        scope,
      };
    };

    const first = resident.run(collect);
    const afterFirst = countTypeScriptReads();
    if (mode === 'resident') expect(afterFirst).toBeGreaterThan(0);
    const rest = Array.from({ length: 4 }, () => resident.run(collect));
    const afterRest = countTypeScriptReads();

    expect(first.implementationRead).toBeDefined();
    if (configFileStamp(typeScriptPath) !== undefined) {
      expect(afterRest - afterFirst).toBe(0);
      for (const run of rest) {
        expect(run.fingerprint).toBe(first.fingerprint);
        expect(run.implementationRead).toBe(first.implementationRead);
      }
      if (mode === 'resident') {
        const separate = new ResidentAnalysis(() => {}).run(collect);
        expect(separate.fingerprint).toBe(first.fingerprint);
        expect(countTypeScriptReads()).toBeGreaterThan(afterRest);
      }
    }
    const replay = new EpochInputReplay();
    for (const run of [first, ...rest]) {
      await expect(
        run.scope.assertStable(undefined, replay),
      ).resolves.toBeUndefined();
    }
  },
);

it('matches nativeFingerprint across key orders, numeric-index keys, toJSON, and frozen canonical trees', () => {
  const sorted = Object.freeze({
    a: 1,
    b: Object.freeze({ expectedVersion: 'v1', inputId: 'id-1' }),
    c: Object.freeze([
      null,
      true,
      'text',
      Object.freeze({ alpha: 1, beta: 2 }),
    ]),
  });
  const unsorted = {
    c: [null, true, 'text', { beta: 2, alpha: 1 }],
    b: { inputId: 'id-1', expectedVersion: 'v1' },
    a: 1,
  };
  const withUndefined = { ...sorted, extra: undefined };
  const numericSorted = { '10': 'ten', '2': 'two' };
  const numericUnsorted = { '2': 'two', '10': 'ten' };
  const customToJson = {
    b: 1,
    a: { toJSON: () => ({ z: 1, a: 2 }) },
  };
  const customToJsonCanonical = {
    a: { a: 2, z: 1 },
    b: 1,
  };

  withNativeFingerprintRecords(() => {
    const first = nativeFingerprint(sorted);
    expect(nativeFingerprint(sorted)).toBe(first);
    expect(nativeFingerprint(unsorted)).toBe(first);
    expect(nativeFingerprint(withUndefined)).toBe(first);
    expect(nativeFingerprint(numericSorted)).toBe(
      nativeFingerprint(numericUnsorted),
    );
    expect(nativeFingerprint(customToJson)).toBe(
      nativeFingerprint(customToJsonCanonical),
    );
  });
});

it('preserves exact pathBinding link tuples for symlinked leaves and ancestors after canonical siblings', async () => {
  const { path } = await setup();
  const realDirectory = path('real');
  const aliasDirectory = path('alias-dir');
  await mkdir(realDirectory, { recursive: true });
  const regularA = path('real/a.ts');
  const regularB = path('real/b.ts');
  const targetOutside = path('outside.ts');
  const linkedLeaf = path('real/linked.ts');
  const missingLeaf = path('real/missing.ts');
  await writeFile(regularA, 'export const a = 1;');
  await writeFile(regularB, 'export const b = 2;');
  await writeFile(targetOutside, 'export const outside = 3;');
  await symlink(targetOutside, linkedLeaf);
  await symlink(realDirectory, aliasDirectory, 'junction');
  const viaAlias = path('alias-dir/a.ts');

  const probes = [regularA, regularB, linkedLeaf, missingLeaf, viaAlias];
  const expected = probes.map(pathBinding);
  const actual = new PathBindingReplay({ reuseLeafBindings: true }).run(() =>
    probes.map(pathBinding),
  );
  expect(actual).toEqual(expected);
  expect(actual[2]).not.toEqual([linkedLeaf, 'file', linkedLeaf, []]);
  expect(actual[4]).not.toEqual([viaAlias, 'file', viaAlias, []]);
});

it('matches stock ts.sys.readDirectory across symlinks, dangling links, cycles, and custom overrides', async () => {
  const { path } = await setup();
  const root = path('project');
  const sourceDirectory = path('project/src');
  const externalDirectory = path('external');
  await mkdir(sourceDirectory, { recursive: true });
  await mkdir(externalDirectory, { recursive: true });
  await writeFile(path('project/src/index.ts'), 'export {};');
  await writeFile(path('project/src/view.vue'), '<template />');
  await writeFile(path('external/extra.ts'), 'export {};');
  await symlink(path('external/extra.ts'), path('project/src/linked-file.ts'));
  await symlink(externalDirectory, path('project/src/linked-dir'), 'junction');
  await symlink(path('does-not-exist.ts'), path('project/src/dangling.ts'));
  if (process.platform !== 'win32') {
    await symlink(sourceDirectory, path('project/src/cycle'), 'dir');
  }

  const queries: Parameters<typeof ts.sys.readDirectory>[] = [
    [root, ['.ts', '.tsx'], undefined, ['src/**/*'], undefined],
    [root, ['.vue', '.svelte', '.astro'], undefined, ['src/**/*'], undefined],
    [root, ['.ts'], ['**/linked-dir/**'], ['src/**/*'], 3],
  ];
  const expected = queries.map((arguments_) =>
    ts.sys.readDirectory(...arguments_),
  );
  const actual = new PhysicalFileReplay().run(() =>
    queries.map((arguments_) =>
      readTypeScriptDirectoryWithReplay(ts, true, arguments_),
    ),
  );
  expect(actual).toEqual(expected);

  const customResult = [path('project/src/override.ts')];
  vi.spyOn(ts.sys, 'readDirectory').mockReturnValue(customResult);
  const overridden = new PhysicalFileReplay().run(() =>
    readTypeScriptDirectoryWithReplay(ts, false, queries[0]!),
  );
  expect(overridden).toEqual(customResult);
});

it('detects drift on stamped content reads and strict restored typescript-content probes', async () => {
  const { path, generation } = await setup();
  const manifestPath = path('package.json');
  const declarationPath = path('types.d.ts');
  await writeFile(manifestPath, '{"name":"pkg-a"}');
  await writeFile(declarationPath, 'export type Value = 1;');

  let manifestReadCount = 0;
  const manifestScope = scoped(generation, () =>
    readStampedContentInput(manifestPath, () => {
      manifestReadCount += 1;
      return fs.readFileSync(manifestPath, 'utf8');
    }),
  );
  const declarationRecords = scoped(generation, () =>
    standardHost().readFile(declarationPath),
  ).scope.snapshot()!;
  const strictScope = new EpochInputs();
  expect(
    strictScope.validateSynchronous(
      declarationRecords,
      new EpochInputReplay({ strictConfigContents: true }),
    ),
  ).toBe(true);

  const countBeforeStable = manifestReadCount;
  await expect(manifestScope.scope.assertStable()).resolves.toBeUndefined();
  await expect(strictScope.assertStable()).resolves.toBeUndefined();
  if (configFileStamp(manifestPath) !== undefined) {
    expect(manifestReadCount).toBe(countBeforeStable);
  }

  await writeFile(manifestPath, '{"name":"pkg-b"}');
  await writeFile(declarationPath, 'export type Value = 2;');
  await expect(manifestScope.scope.assertStable()).rejects.toThrow(
    manifestPath,
  );
  await expect(strictScope.assertStable()).rejects.toThrow(declarationPath);
});
