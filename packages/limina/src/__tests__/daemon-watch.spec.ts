import { transferConfig } from '#config/transfer';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  collectValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../core/workspace/validated-context';
import { DaemonComputeService } from '../daemon/compute-service';
import { WorkspaceSession } from '../daemon/session';
import { coverageRule } from './helpers/daemon-governance';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createFixturePathResolver } from './helpers/path';

// Drive the OS callbacks deterministically, including a late event on a
// retired handle. Directory enumeration and replacement use the real disk.
type Notify = (event: 'change' | 'rename', name: string | null) => void;
interface Handle {
  notify: Notify;
  fail?: () => void;
}
const handles = new Map<string, Handle>();
const registering = vi.fn<(directory: string) => void>();
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  watch(directory: string, options: { recursive?: boolean }, notify: Notify) {
    expect(options.recursive).not.toBe(true);
    registering(directory);
    const handle: Handle = { notify };
    expect(handles.has(directory)).toBe(false);
    handles.set(directory, handle);
    return {
      close: () => handles.delete(directory),
      once(_event: 'error', fail: () => void) {
        handle.fail = fail;
      },
    };
  },
}));

async function fixture() {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-watch-'));
  const root = realpathSync.native(temporary);
  const file = createFixturePathResolver(root);
  const project = file('project');
  const sourceDirectory = file('project', 'src');
  const source = file('project', 'src', 'index.ts');
  mkdirSync(sourceDirectory, { recursive: true });
  writeFileSync(file('package.json'), '{"name":"root"}');
  writeFileSync(file('pnpm-workspace.yaml'), 'packages: [project]');
  writeFileSync(file('project', 'package.json'), '{"name":"project"}');
  writeFileSync(source, 'export {}');
  const session = new WorkspaceSession();
  onTestFinished(() => {
    session.close();
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
    registering.mockReset();
    expect(handles.size).toBe(0);
  });
  const config = withFixtureGovernanceRoot({
    configPath: file('limina.config.ts'),
    rootDir: root,
    regions: {
      scope: {
        exclude: [
          {
            kind: 'workspace-package',
            include: ['.'],
            reason: 'Only the project is governed.',
          },
        ],
      },
    },
  });
  const prepare = async () => {
    const context = await collectValidatedWorkspaceContext({
      config,
      rawPackages: [
        { directory: root, manifest: { name: 'root' }, name: 'root' },
        { directory: project, manifest: { name: 'project' }, name: 'project' },
      ],
    });
    const index = new WorkspaceRegionPathIndex(context);
    return () => session.observeRegions(context, index);
  };
  const refresh = async () => {
    const install = await prepare();
    install();
    session.observeSources([source]);
  };
  session.observeWorkspace(root, [config.configPath]);
  await refresh();
  return {
    config,
    file,
    root,
    project,
    session,
    sourceDirectory,
    source,
    prepare,
    refresh,
  };
}

it('does not discover workspaces or accept unrelated files while binding', async () => {
  const { root, session, file } = await fixture();
  mkdirSync(file('packages', 'unselected', 'src'), { recursive: true });
  session.observeWorkspace(root, [file('limina.config.ts')]);
  expect(handles.has(file('packages'))).toBe(false);
  const previous = session.changes.version;
  const handle = handles.get(root)!;
  for (const name of [
    'example.ts',
    'report.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'tsconfig.json',
  ])
    handle.notify('change', name);
  expect(session.changes.version).toBe(previous);
  handle.notify('change', 'knip.json');
  expect(session.changes.since(previous).files).toEqual([file('knip.json')]);
});

it('retries the root input after a missed creation during its first registration', async () => {
  const { file, root, session } = await fixture();
  session.resetForConfigChange();
  registering.mockImplementationOnce(() => {
    writeFileSync(file('knip.json'), '{}');
  });
  expect(() => session.observeWorkspace(root)).toThrow(
    'Analysis input changed',
  );
  expect(handles.has(root)).toBe(false);
  session.observeWorkspace(root);
  const before = session.changes.version;
  handles.get(root)!.notify('change', 'knip.json');
  expect(session.changes.since(before).files).toEqual([file('knip.json')]);
});

it('reconciles the registration window and observes the first delayed file in an empty directory', async () => {
  const { file, session, sourceDirectory, prepare, refresh } = await fixture();
  const empty = file('project', 'src', 'empty');
  const nested = file('project', 'src', 'empty', 'nested');
  mkdirSync(nested, { recursive: true });
  handles.get(sourceDirectory)!.notify('rename', 'empty');
  expect(session.batchChanges(0)).toMatchObject({
    directories: [empty],
    overflow: false,
  });
  // The old projection cannot authorize a new subtree.
  expect(handles.has(empty)).toBe(false);
  const install = await prepare();
  registering.mockImplementationOnce((directory) => {
    expect(directory).toBe(empty);
    writeFileSync(path.join(empty, 'early.ts'), '');
  });
  expect(install).toThrow('Analysis input changed');
  expect(handles.has(empty)).toBe(false);
  await refresh();
  const before = session.changes.version;
  writeFileSync(path.join(nested, 'later.ts'), '');
  handles.get(nested)!.notify('rename', 'later.ts');
  expect(session.changes.since(before).files).toEqual([
    file('project', 'src', 'empty', 'nested', 'later.ts'),
  ]);
});

it('releases moved descendants and rejects late events after a same-name replacement', async () => {
  const { file, session, sourceDirectory, refresh } = await fixture();
  mkdirSync(file('incoming', 'deep'), { recursive: true });
  writeFileSync(file('incoming', 'deep', 'entry.ts'), '');
  const target = file('project', 'src', 'moved');
  renameSync(file('incoming'), target);
  handles.get(sourceDirectory)!.notify('rename', 'moved');
  expect(session.batchChanges(0).directories).toEqual([target]);
  await refresh();
  expect(handles.has(file('project', 'src', 'moved', 'deep'))).toBe(true);
  const retired = handles.get(target)!;
  renameSync(target, file('outgoing'));
  mkdirSync(target);
  handles.get(sourceDirectory)!.notify('rename', 'moved');
  expect(handles.has(target)).toBe(false);
  expect(handles.has(file('project', 'src', 'moved', 'deep'))).toBe(false);
  await refresh();
  const version = session.changes.version;
  retired.notify('change', 'ghost.ts');
  retired.fail!();
  expect(session.changes.version).toBe(version);
  writeFileSync(path.join(target, 'replacement.ts'), 'export {}');
  handles.get(target)!.notify('change', 'replacement.ts');
  expect(session.changes.since(version).files).toEqual([
    file('project', 'src', 'moved', 'replacement.ts'),
  ]);
  rmSync(target, { recursive: true });
  handles.get(sourceDirectory)!.notify('rename', 'moved');
  expect(handles.has(target)).toBe(false);
});

it('recovers only the missing root even when its parent has no discovery subscription', async () => {
  const { file, session, sourceDirectory, project, refresh, source } =
    await fixture();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const old = handles.get(project)!;
  renameSync(project, file('retired'));
  old.notify('change', 'project');
  expect(session.isDegraded).toBe(true);
  expect(handles.has(sourceDirectory)).toBe(false);
  expect(() => session.beginBatch()).toThrow(
    'Missing active workspace directory',
  );
  const before = session.changes.version;
  await vi.advanceTimersByTimeAsync(500);
  expect(session.changes.version).toBe(before);
  mkdirSync(sourceDirectory, { recursive: true });
  writeFileSync(file('project', 'package.json'), '{"name":"project"}');
  writeFileSync(source, 'export {}');
  await vi.advanceTimersByTimeAsync(1000);
  expect(session.batchChanges(before).directories).toEqual([project]);
  vi.useRealTimers();
  await refresh();
  const ready = session.changes.version;
  expect(session.covers(ready)).toBe(true);
  old.notify('rename', 'ghost.ts');
  writeFileSync(source, 'export const n = 1;');
  handles.get(sourceDirectory)!.notify('change', 'index.ts');
  expect(session.changes.since(ready).files).toEqual([source]);
});

it('filters both ignored trees and unrelated names on shared handles before eviction', async () => {
  const { file, sourceDirectory, session, refresh, root, project } =
    await fixture();
  mkdirSync(file('external', 'child'), { recursive: true });
  const external = file('external', 'policy.txt');
  for (const name of ['.git', '.limina', '.tsbuild', 'node_modules']) {
    mkdirSync(file('project', 'src', name));
    handles.get(sourceDirectory)!.notify('rename', name);
  }
  symlinkSync(file('external'), file('project', 'src', 'link'), 'junction');
  handles.get(sourceDirectory)!.notify('rename', 'link');
  await refresh();
  session.observePaths([external]);
  handles.get(file('external'))!.notify('rename', 'child');
  for (const name of [
    'report.yaml',
    'config.yml',
    'package-lock.json',
    'knip.json',
    'report.json',
  ]) {
    handles.get(sourceDirectory)!.notify('rename', name);
    handles.get(sourceDirectory)!.notify('change', name);
  }
  handles.get(project)!.notify('change', 'pnpm-workspace.yaml');
  expect(new Set(handles.keys())).toEqual(
    new Set([root, project, sourceDirectory, file('external')]),
  );
  expect(session.changes.version).toBe(0);
  expect(session.cache.generation).toBe(0);
  handles.get(file('external'))!.notify('change', 'policy.txt');
  expect(session.changes.since(0).files).toEqual([external]);
});

it('observes new JavaScript project members for ancestor checks', async () => {
  const { file, sourceDirectory, session } = await fixture();
  const scripts = ['tool.js', 'app.jsx', 'entry.mjs', 'index.cjs'];
  for (const name of scripts) {
    writeFileSync(file('project', 'src', name), 'export {};');
    handles.get(sourceDirectory)!.notify('rename', name);
  }
  expect(session.changes.since(0).files).toEqual(
    scripts.map((name) => file('project', 'src', name)),
  );
});

it('qualifies only edited bindings on a Proof-only read and rejects an atomic replacement', async () => {
  const { file, session, source, sourceDirectory } = await fixture();
  session.observeSources([]);
  const binding = vi.fn((name: string) => {
    const stat = lstatSync(name, { bigint: true });
    return `b:${stat.dev}:${stat.ino}`;
  });
  const stamps = new Map([
    [source, binding(source)],
    [file('unrelated.ts'), 'b:1:2'],
  ]);
  binding.mockClear();
  const handle = handles.get(sourceDirectory)!;
  writeFileSync(source, 'export const edited = 1;');
  handle.notify('change', 'index.ts');
  expect(session.coversMembership(0, stamps, binding)).toBe(true);
  expect(binding).toHaveBeenCalledExactlyOnceWith(source, stamps.get(source));
  const replacement = file('replacement.ts');
  writeFileSync(replacement, 'export const edited = 1;');
  renameSync(replacement, source);
  handle.notify('rename', 'index.ts');
  expect(session.coversMembership(0, stamps, binding)).toBe(false);
});

it('keeps healthy listings during a local outage and refreshes the affected identities', async () => {
  const { file, session, source, sourceDirectory, refresh, prepare } =
    await fixture();
  const sibling = file('project', 'healthy');
  mkdirSync(sibling);
  await refresh();
  const retained = handles.get(sibling)!;
  handles.get(sourceDirectory)!.fail!();
  const changes = session.batchChanges(0);
  expect(changes.overflow).toBe(false);
  const reuse = session.listingReuse(changes);
  expect(reuse?.(sibling)).toBe(sibling);
  expect(reuse?.(sourceDirectory)).toBeUndefined();
  expect(session.isDegraded).toBe(true);
  writeFileSync(source, 'export const changedDuringGap = true;');
  const install = await prepare();
  const batch = session.beginBatch();
  install();
  session.observeSources([source]);
  batch.commit();
  expect(session.matchesOrdinarySource(source)).toBe(true);
  expect(handles.get(sibling)).toBe(retained);
  expect(session.isDegraded).toBe(false);
  const version = session.changes.version;
  writeFileSync(source, 'export const changedDuringGap = false;');
  handles.get(sourceDirectory)!.notify('change', 'index.ts');
  expect(session.changes.since(version).files).toEqual([source]);
});

it('retains healthy Proof listings while recovering one failed subscription', async () => {
  const { config, file, project, root, session, sourceDirectory } =
    await fixture();
  const sibling = file('project', 'test');
  mkdirSync(sibling);
  writeFileSync(file('project', 'test', 'kept.ts'), 'export {};');
  writeFileSync(
    file('project', 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { types: [], noEmit: true },
      include: ['src', 'test'],
    }),
  );
  writeFileSync(config.configPath, 'export default {};');
  session.resetForConfigChange();
  const service = new DaemonComputeService({ root, session });
  onTestFinished(() => service.close());
  const signal = new AbortController().signal;
  await service.bindWorkspace(
    { config: transferConfig(config)!, configHash: 'fixture', rootDir: root },
    signal,
  );
  const check = (id: string) =>
    service.requestGovernanceTask(
      { ...coverageRule(id), profile: true },
      signal,
    );
  expect(await check('initial')).toMatchObject({ payload: { files: 2 } });
  const good = handles.get(sibling);
  expect(good).toBeDefined();
  const lost = handles.get(sourceDirectory)!;
  lost.fail!();
  expect(session.isDegraded).toBe(true);
  writeFileSync(path.join(project, 'src', 'missed.ts'), 'export {};');
  const restored = await check('repair');
  expect(restored).toMatchObject({ payload: { files: 3 } });
  expect(restored.telemetry?.metrics).toContainEqual(
    expect.objectContaining({
      key: 'workspace.descriptor.source-candidates-reused',
      value: 1,
    }),
  );
  expect(session.isDegraded).toBe(false);
  expect(handles.get(sibling)).toBe(good);
  expect(handles.get(sourceDirectory)).toBeDefined();
  expect(handles.get(sourceDirectory)).not.toBe(lost);
});

it('coalesces missing names and restores healthy coverage only on a successful generation', async () => {
  const { session, sourceDirectory, prepare, file } = await fixture();
  const previous = handles.get(sourceDirectory)!;
  previous.notify('rename', null);
  previous.notify('rename', null);
  expect(session.changes.since(0)).toMatchObject({
    version: 1,
    overflow: true,
  });
  previous.fail!();
  expect(session.isDegraded).toBe(true);
  const install = await prepare();
  const cancelled = session.beginBatch(true);
  install();
  const abandoned = handles.get(sourceDirectory)!;
  cancelled.discard();
  expect(handles.has(sourceDirectory)).toBe(false);
  expect(session.isDegraded).toBe(true);
  const draft = session.beginBatch(true);
  install();
  draft.commit();
  expect(session.isDegraded).toBe(false);
  const before = session.changes.version;
  abandoned.notify('change', 'stale.ts');
  handles.get(sourceDirectory)!.notify('rename', 'new.ts');
  expect(session.changes.since(before).files).toEqual([
    file('project', 'src', 'new.ts'),
  ]);
});

it('surfaces registration failure without synthesizing a file edit or retrying the root on every request', async () => {
  const { session, root } = await fixture();
  session.resetForConfigChange();
  const version = session.changes.version;
  registering.mockClear().mockImplementation(() => {
    throw new Error('ENOSPC');
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(() => session.observeWorkspace(root)).toThrow(
      /coverage is incomplete.*--force.*ENOSPC/u,
    );
    expect(session.changes.version).toBe(version);
    expect(session.isDegraded).toBe(true);
  }
  expect(registering).toHaveBeenCalledOnce();
  expect(handles.size).toBe(0);
  registering.mockReset();
  session.resetForConfigChange();
  session.observeWorkspace(root);
  expect(handles.has(root)).toBe(true);
});

it('rolls back partial registration, reports the gap once and recovers on a fresh binding', async () => {
  const { session, sourceDirectory, root, file, prepare, refresh } =
    await fixture();
  const before = new Set(handles.keys());
  const first = file('project', 'src', 'first');
  const second = file('project', 'src', 'second');
  mkdirSync(first);
  mkdirSync(second);
  registering.mockImplementation((directory) => {
    if (directory === second)
      throw Object.assign(new Error('exhausted'), { code: 'EMFILE' });
  });
  const install = await prepare();
  const version = session.changes.version;
  expect(install).toThrow('watcher coverage is incomplete');
  expect(session.changes.version).toBe(version);
  expect(registering).toHaveBeenCalledWith(first);
  expect(new Set(handles.keys())).toEqual(before);
  const failed = session.changes.version;
  expect(session.status().watch).toMatchObject({
    degraded: true,
    limited: true,
  });
  expect(() => session.beginBatch(true)).toThrow(
    'watcher coverage is incomplete',
  );
  expect(session.changes.version).toBe(failed);
  registering.mockReset();
  session.resetForConfigChange();
  session.observeWorkspace(root);
  await refresh();
  const recovered = session.changes.version;
  expect(handles.has(sourceDirectory)).toBe(true);
  writeFileSync(path.join(second, 'new.ts'), 'export {}');
  handles.get(second)!.notify('rename', 'new.ts');
  expect(session.changes.since(recovered).files).toEqual([
    file('project', 'src', 'second', 'new.ts'),
  ]);
});

it('keeps exact lookups and optional aliases out of membership, and discards draft-only probes', async () => {
  const { root, file, session, prepare, sourceDirectory } = await fixture();
  const base = file('base.json');
  const candidate = file('candidate.ts');
  const key = (name: string) => name;
  session.cache.run(() =>
    session.cache.retain('history', true, 1, [file('stale.json')]),
  );
  session.observeLookups([new Set([base, candidate])], key);
  const handle = handles.get(root)!;
  writeFileSync(file('report.json'), '{}');
  handle.notify('rename', 'report.json');
  handle.notify('change', 'stale.json');
  expect(session.changes.version).toBe(0);
  expect(session.cache.generation).toBe(0);
  expect(session.membershipDirectories()).not.toContain(root);
  expect(session.membershipDirectories()).toContain(sourceDirectory);
  writeFileSync(base, '{}');
  handle.notify('rename', 'base.json');
  writeFileSync(candidate, 'export {}');
  handle.notify('rename', 'candidate.ts');
  expect(session.changes.since(0).files).toEqual([base, candidate]);
  mkdirSync(file('outside'));
  const install = await prepare();
  const draft = session.beginBatch();
  install();
  session.observeLookups([new Set([file('outside', 'negative.custom')])], key);
  expect(handles.has(file('outside'))).toBe(true);
  draft.discard();
  expect(handles.has(file('outside'))).toBe(false);
  const version = session.changes.version;
  handle.notify('change', 'candidate.ts');
  expect(session.changes.since(version).files).toEqual([candidate]);
});

it('matches a missing probe by compiler casing without folding its physical subscription', async () => {
  const { file, session } = await fixture();
  const directory = file('Shared');
  mkdirSync(directory);
  const candidate = file('Shared', 'Missing', 'entry.css');
  session.observeLookups([new Set([candidate])], (value) =>
    value.toLowerCase(),
  );
  const handle = handles.get(directory)!;
  handle.notify('rename', 'irrelevant');
  expect(session.changes.version).toBe(0);
  mkdirSync(file('Shared', 'missing'));
  handle.notify('rename', 'missing');
  expect(session.changes.since(0).files).toEqual([candidate]);
  expect(session.membershipDirectories()).not.toContain(directory);
});

it('covers empty member directories beyond the old optional limit without polling the binding', async () => {
  const { file, session, root, refresh } = await fixture();
  for (let index = 0; index <= 512; index++)
    mkdirSync(file('project', String(index)));
  await refresh();
  const empty = file('project', '512');
  const version = session.changes.version;
  const installed = registering.mock.calls.length;
  session.observeWorkspace(root);
  session.observeWorkspace(root);
  expect(registering.mock.calls).toHaveLength(installed);
  expect(session.status().watch).toMatchObject({
    directories: 516,
    limited: false,
    degraded: false,
  });
  writeFileSync(file('project', '512', 'tsconfig.json'), '{}');
  handles.get(empty)!.notify('rename', 'tsconfig.json');
  expect(session.batchChanges(version)).toMatchObject({
    files: [file('project', '512', 'tsconfig.json')],
    overflow: false,
  });
});

it('rejects a directory replaced by a link between discovery and registration', async () => {
  const { file, prepare, refresh, session } = await fixture();
  const target = file('project', 'src', 'new');
  mkdirSync(target);
  mkdirSync(file('external'));
  writeFileSync(file('external', 'outside.ts'), '');
  const install = await prepare();
  registering.mockImplementationOnce(() => {
    renameSync(target, file('moved'));
    symlinkSync(file('external'), target, 'junction');
  });
  expect(install).toThrow('Analysis input changed');
  await refresh();
  expect(session.watchedDirectories()).not.toContain(target);
  expect(session.watchedDirectories()).not.toContain(file('external'));
});

it('retires a subtree when its ancestor becomes a file, even if the child removal was missed', async () => {
  const { file, session, refresh, sourceDirectory } = await fixture();
  const parent = file('project', 'src', 'tree');
  const deep = file('project', 'src', 'tree', 'deep');
  mkdirSync(deep, { recursive: true });
  writeFileSync(path.join(deep, 'index.ts'), '');
  await refresh();
  expect(handles.has(deep)).toBe(true);
  renameSync(parent, file('moved'));
  writeFileSync(parent, '');
  handles.get(sourceDirectory)!.notify('rename', 'tree');
  expect(handles.has(deep)).toBe(false);
  expect(session.batchChanges(0).directories).toContain(parent);
  await refresh();
  expect(session.membershipDirectories()).not.toContain(parent);
});

it('keeps vacated but eligible directories and tracks creation and deletion of a local cut', async () => {
  const { file, session, refresh } = await fixture();
  const directory = file('project', 'fixtures');
  const child = file('project', 'fixtures', 'deep');
  const manifest = file('project', 'fixtures', 'package.json');
  mkdirSync(child, { recursive: true });
  await refresh();
  session.observeSources([]);
  expect(handles.has(child)).toBe(true);
  writeFileSync(manifest, '{"name":"nested"}');
  handles.get(directory)!.notify('rename', 'package.json');
  expect(session.changes.since(0).files).toEqual([manifest]);
  await refresh();
  expect(handles.has(child)).toBe(false);
  expect(session.membershipDirectories()).not.toContain(directory);
  const version = session.changes.version;
  handles.get(directory)!.notify('change', 'foreign.ts');
  rmSync(manifest);
  handles.get(directory)!.notify('rename', 'package.json');
  expect(session.changes.since(version).files).toEqual([manifest]);
  await refresh();
  writeFileSync(path.join(child, 'new.ts'), 'export {}');
  handles.get(child)!.notify('rename', 'new.ts');
  expect(session.changes.since(version).files).toContain(
    file('project', 'fixtures', 'deep', 'new.ts'),
  );
});

it('filters identical saves without hiding replacements, declaration edits or a second change during analysis', async () => {
  const { file, session, sourceDirectory } = await fixture();
  const source = file('project', 'src', 'index.ts');
  const declaration = file('project', 'src', 'api.d.ts');
  writeFileSync(declaration, 'export {}');
  session.observeSources([source, declaration]);
  const handle = handles.get(sourceDirectory)!;
  const before = session.changes.version;
  writeFileSync(source, 'export {}');
  handle.notify('change', 'index.ts');
  expect(session.changes.version).toBe(before);
  writeFileSync(source, 'export const n = 1');
  handle.notify('change', 'index.ts');
  handle.notify('change', 'index.ts');
  expect(session.changes.version).toBe(before + 1);
  expect(session.batchChanges(before).contentOnly).toBe(true);
  writeFileSync(source, 'export {}');
  handle.notify('change', 'index.ts');
  expect(session.changes.version).toBe(before + 2);
  handle.notify('change', 'api.d.ts');
  expect(session.batchChanges(before).contentOnly).toBe(false);
  const replaced = session.changes.version;
  writeFileSync(file('other.ts'), 'export {}');
  renameSync(file('other.ts'), source);
  handle.notify('rename', 'index.ts');
  expect(session.batchChanges(replaced)).toMatchObject({
    files: [source],
    contentOnly: false,
  });
});

it('switches extends roles only on commit and promotes a newly created parent of a missing target', async () => {
  const { file, root, session, prepare } = await fixture();
  const base = file('future', 'nested', 'base.json');
  const old = file('project', 'tsconfig.json');
  const next = file('project', 'tsconfig.other.json');
  session.observeExtendedConfigs(old, [], [base]);
  const install = await prepare();
  const draft = session.beginBatch();
  install();
  session.observeExtendedConfigs(next, [], [base]);
  expect(session.getExtendedDependents(base)).toEqual([old]);
  draft.discard();
  expect(session.getExtendedDependents(base)).toEqual([old]);
  mkdirSync(path.dirname(base), { recursive: true });
  handles.get(root)!.notify('rename', 'future');
  expect(session.changes.since(0).files).toEqual([base, old]);
  const accepted = session.beginBatch();
  install();
  session.observeExtendedConfigs(next, [], [base]);
  accepted.commit();
  expect(session.getExtendedDependents(base)).toEqual([next]);
  const before = session.changes.version;
  writeFileSync(base, '{}');
  handles.get(file('future', 'nested'))!.notify('rename', 'base.json');
  expect(session.changes.since(before).files).toEqual([base, next]);
});

it('keeps the source role of client inputs and ignores a client-only version change', async () => {
  const { root, session, source, sourceDirectory, file } = await fixture();
  session.observeWorkspace(root, [source, file('project', 'src', 'client.ts')]);
  const handle = handles.get(sourceDirectory)!;
  handle.notify('change', 'client.ts');
  expect(session.changes.version).toBe(0);
  writeFileSync(source, 'export const n = 1');
  handle.notify('change', 'index.ts');
  expect(session.changes.since(0).files).toEqual([source]);
});

it('keeps lookup events scoped to the active plan and draft, then ignores late callbacks after close', async () => {
  const { file, root, session, sourceDirectory, prepare } = await fixture();
  const install = await prepare();
  const handle = handles.get(sourceDirectory)!;
  const candidate = file('project', 'src', 'component.custom');
  const key = (name: string) => name;
  const draft = session.beginBatch();
  install();
  session.observeLookups([new Set([candidate])], key);
  draft.discard();
  handle.notify('change', 'component.custom');
  expect(session.changes.version).toBe(0);
  const next = session.beginBatch();
  install();
  session.observeLookups([new Set([candidate])], key);
  next.commit();
  handle.notify('change', 'component.custom');
  expect(session.batchChanges(0)).toMatchObject({
    files: [candidate],
    contentOnly: false,
  });
  install();
  handle.notify('change', 'component.custom');
  expect(session.changes.version).toBe(1);
  const closing = session.beginBatch();
  session.close();
  closing.commit();
  handle.notify('change', 'another.ts');
  handle.fail!();
  session.close();
  session.observeWorkspace(root);
  expect(handles.size).toBe(0);
  expect(session.changes.version).toBe(1);
});

it('checks a new listing again at commit and rejects changes during registration', async () => {
  const { file, session, prepare, sourceDirectory } = await fixture();
  const folder = file('project', 'src', 'future');
  mkdirSync(folder);
  session.observePaths([file('project', 'src', 'future', 'exact.json')]);
  const exact = handles.get(folder);
  const install = await prepare();
  const stale = session.beginBatch();
  install();
  writeFileSync(file('project', 'src', 'future', 'missed.ts'), 'export {}');
  expect(() => stale.commit()).toThrow('Analysis input changed');
  stale.discard();
  expect(handles.get(folder)).toBe(exact);
  expect(session.membershipDirectories()).not.toContain(folder);
  const updated = await prepare();
  const interrupted = session.beginBatch();
  updated();
  handles.get(sourceDirectory)!.notify('rename', 'arrived.ts');
  expect(() => interrupted.commit()).toThrow('Analysis input changed');
  interrupted.discard();
  expect(session.membershipDirectories()).not.toContain(folder);
  (await prepare())();
  expect(session.membershipDirectories()).toContain(folder);
  const ready = session.changes.version;
  handles.get(folder)!.notify('change', 'missed.ts');
  expect(session.changes.since(ready).files).toEqual([
    file('project', 'src', 'future', 'missed.ts'),
  ]);
});

it('keeps the previous coverage when final analysis admission rejects the draft', async () => {
  const { file, session, sourceDirectory, prepare } = await fixture();
  const original = handles.get(sourceDirectory);
  const sibling = file('project', 'temporary');
  mkdirSync(sibling);
  const install = await prepare();
  const draft = session.beginBatch();
  install();
  expect(handles.has(sibling)).toBe(true);
  expect(() =>
    draft.commit(() => {
      throw new Error('cancelled analysis');
    }),
  ).toThrow('cancelled analysis');
  draft.discard();
  expect(handles.has(sibling)).toBe(false);
  expect(handles.get(sourceDirectory)).toBe(original);
  expect(session.membershipDirectories()).not.toContain(sibling);
});

it('rejects retargeting of a linked activation inside the registration window', async () => {
  const { file, project, session, prepare, refresh, source } = await fixture();
  renameSync(project, file('old-physical'));
  symlinkSync(file('old-physical'), project, 'junction');
  handles.get(project)!.notify('rename', 'project');
  const install = await prepare();
  const draft = session.beginBatch();
  install();
  mkdirSync(file('new-physical', 'src'), { recursive: true });
  writeFileSync(file('new-physical', 'package.json'), '{"name":"project"}');
  rmSync(project);
  symlinkSync(file('new-physical'), project, 'junction');
  const admit = vi.fn();
  expect(() => draft.commit(admit)).toThrow('Analysis input changed');
  expect(admit).not.toHaveBeenCalled();
  draft.discard();
  expect(handles.has(file('old-physical'))).toBe(false);
  await refresh();
  const start = session.changes.version;
  writeFileSync(source, 'export const active = true;');
  handles.get(file('new-physical', 'src'))!.notify('rename', 'index.ts');
  expect(session.changes.since(start).files).toEqual([source]);
});

it('routes new names in a linked activation and retires the physical handle on retarget', async () => {
  const { file, project, root, session, refresh, source } = await fixture();
  renameSync(project, file('first'));
  symlinkSync(file('first'), project, 'junction');
  handles.get(project)!.notify('rename', 'project');
  await refresh();
  const first = handles.get(file('first', 'src'))!;
  const ready = session.changes.version;
  writeFileSync(file('first', 'src', 'addition.ts'), 'export {}');
  first.notify('rename', 'addition.ts');
  expect(session.changes.since(ready).files).toEqual([
    file('project', 'src', 'addition.ts'),
  ]);
  mkdirSync(file('second', 'src'), { recursive: true });
  writeFileSync(file('second', 'package.json'), '{"name":"project"}');
  writeFileSync(file('second', 'src', 'index.ts'), 'export {}');
  rmSync(project);
  symlinkSync(file('second'), project, 'junction');
  handles.get(root)!.notify('rename', 'project');
  expect(handles.has(file('first', 'src'))).toBe(false);
  expect(session.isDegraded).toBe(true);
  await refresh();
  const version = session.changes.version;
  first.notify('change', 'ghost.ts');
  writeFileSync(source, 'export const value = 3;');
  handles.get(file('second', 'src'))!.notify('change', 'index.ts');
  expect(session.changes.since(version).files).toEqual([source]);
});

it('tracks each link of an external extends chain, including a dangling target', async () => {
  const { file, session, prepare } = await fixture();
  const config = file('project', 'tsconfig.json');
  const base = file('alias', 'base.json');
  const bridge = file('links', 'middle');
  const original = file('policies', 'original');
  const pending = file('policies', 'next');
  mkdirSync(file('links'));
  mkdirSync(original, { recursive: true });
  writeFileSync(file('policies', 'original', 'base.json'), '{}');
  symlinkSync(original, bridge, 'junction');
  symlinkSync(bridge, file('alias'), 'junction');
  session.observeExtendedConfigs(config, [base]);
  const handle = handles.get(file('links'))!;
  expect(handle).toBeDefined();
  handle.notify('change', 'unrelated.json');
  expect(session.changes.version).toBe(0);
  renameSync(bridge, file('previous'));
  symlinkSync(pending, bridge, 'junction');
  handle.notify('rename', 'middle');
  expect(session.changes.since(0).files).toEqual([base, config]);
  const install = await prepare();
  const next = session.beginBatch();
  install();
  session.observeExtendedConfigs(config, [], [base]);
  next.commit();
  expect(handles.has(original)).toBe(false);
  const before = session.changes.version;
  mkdirSync(pending);
  writeFileSync(file('policies', 'next', 'base.json'), '{}');
  handles.get(file('policies'))!.notify('rename', 'next');
  expect(session.changes.since(before).files).toEqual([base, config]);
  expect(session.membershipDirectories()).not.toContain(file('policies'));
});

it('preserves missing extends candidates when the resolved graph contributes another base', async () => {
  const { file, session, root } = await fixture();
  const config = file('project', 'tsconfig.json');
  const missing = file('future.json');
  const resolved = file('resolved.json');
  writeFileSync(resolved, '{}');
  session.observeExtendedConfigs(config, [], [missing]);
  session.observeExtendedConfigs(config, [resolved]);
  expect(session.getExtendedDependents(missing)).toEqual([config]);
  const before = session.changes.version;
  writeFileSync(missing, '{}');
  handles.get(root)!.notify('rename', 'future.json');
  expect(session.changes.since(before).files).toEqual([missing, config]);
});

it('reclaims only validated identities on a forced rebind and releases unclaimed handles on cancellation', async () => {
  const { session, file, root, project, source, sourceDirectory, refresh } =
    await fixture();
  const original = handles.get(sourceDirectory)!;
  const unchanged = handles.get(project)!;
  const originalRoot = handles.get(root)!;
  session.resetForConfigChange(true);
  const reset = session.changes.version;
  original.notify('rename', 'ignored.ts');
  originalRoot.notify('change', 'knip.json');
  expect(session.changes.version).toBe(reset);
  renameSync(sourceDirectory, file('old'));
  mkdirSync(sourceDirectory);
  writeFileSync(source, 'export const fresh = 1;');
  session.observeWorkspace(root);
  await refresh();
  expect(handles.get(root)).toBe(originalRoot);
  expect(handles.get(project)).toBe(unchanged);
  expect(handles.get(sourceDirectory)).not.toBe(original);
  original.notify('rename', 'late.ts');
  writeFileSync(source, 'export const fresh = 2;');
  handles.get(sourceDirectory)!.notify('change', 'index.ts');
  expect(session.changes.since(reset).files).toEqual([source]);
  session.resetForConfigChange(true);
  session.observeWorkspace(root);
  session.finishRebind();
  expect(handles.keys().toArray()).toEqual([root]);
  await refresh();
  const version = session.changes.version;
  handles.get(sourceDirectory)!.notify('rename', 'restored.ts');
  expect(session.changes.since(version).files).toEqual([
    file('project', 'src', 'restored.ts'),
  ]);
});
