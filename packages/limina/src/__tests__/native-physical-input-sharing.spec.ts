import { type AnalysisRead, withAnalysisReads } from '#utils/analysis-input';
import { mkdir, symlink, unlink, writeFile } from 'node:fs/promises';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import {
  EpochInputReplay,
  EpochInputs,
} from '../core/analysis-cache/epoch-inputs';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { observeNativeHostInputs } from '../core/typescript-semantic/native-host-inputs';
import { withVirtualResolutionFiles } from '../core/typescript-semantic/virtual-resolution-host';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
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
