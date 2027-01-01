import { transferConfig } from '#config/transfer';
import type {
  AsyncSubscription,
  EventType,
  SubscribeCallback,
} from '@parcel/watcher';
import fs, {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  collectValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../core/workspace/validated-context';
import { DaemonComputeService } from '../daemon/compute-service';
import { DirectoryWatches } from '../daemon/directory-watches';
import { captureStamps } from '../daemon/governance-data';
import { WorkspaceSession } from '../daemon/session';
import { WatchInputs } from '../daemon/watch-inputs';
import type { WatcherBackend } from '../daemon/watcher-backend';
import * as fileDigest from '../utils/file-digest';
import { coverageRule } from './helpers/daemon-governance';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createFixturePathResolver, toPortablePath } from './helpers/path';

// Drive the watcher backend callback deterministically. Directory identities,
// admission, event routing and subscription lifetimes use production code.
const native: {
  subscribe?: WatcherBackend['subscribe'];
  anchor?: WatcherBackend['subscribe'];
} = {};
const streams = new Map<string, Set<SubscribeCallback>>();
const releases = new Set<Promise<void>>();
const registering = vi.fn<(directory: string) => void>();
vi.mock('../daemon/watcher-backend', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../daemon/watcher-backend')>();
  return {
    ...actual,
    loadWatcherBackend: async (): Promise<WatcherBackend> => ({
      subscribe: async (directory, names, isAnchor, notify, links) => {
        registering(directory);
        const register =
          path.basename(directory) === 'project'
            ? native.subscribe
            : native.anchor;
        const subscription = await register?.(
          directory,
          names,
          isAnchor,
          notify,
          links,
        );
        const callbacks =
          streams.get(directory) ?? new Set<SubscribeCallback>();
        streams.set(directory, callbacks);
        callbacks.add(notify);
        return {
          async unsubscribe() {
            callbacks.delete(notify);
            if (callbacks.size === 0) streams.delete(directory);
            if (!subscription) return;
            const release = subscription.unsubscribe();
            releases.add(release);
            await release;
            releases.delete(release);
          },
        };
      },
    }),
  };
});

function stream(file: string): SubscribeCallback {
  let root = file;
  for (;;) {
    const callbacks = streams.get(root);
    if (callbacks) return Array.from(callbacks).at(-1)!;
    const parent = toPortablePath(path.dirname(root));
    if (parent === root) throw new Error(`No subscription for ${file}`);
    root = parent;
  }
}

function emit(
  file: string,
  type: EventType = 'update',
  send = stream(file),
): void {
  send(null, [{ path: file, type }]);
}

async function fixture(
  setup?: (file: ReturnType<typeof createFixturePathResolver>) => void,
  location = '.',
) {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-watch-'));
  const root = createFixturePathResolver(realpathSync.native(temporary))(
    location,
  );
  const file = createFixturePathResolver(root);
  const project = file('project');
  const sourceDirectory = file('project', 'src');
  const source = file('project', 'src', 'index.ts');
  mkdirSync(sourceDirectory, { recursive: true });
  writeFileSync(file('package.json'), '{"name":"root"}');
  writeFileSync(file('pnpm-workspace.yaml'), 'packages: [project]');
  writeFileSync(file('project', 'package.json'), '{"name":"project"}');
  writeFileSync(source, 'export {}');
  setup?.(file);
  const session = new WorkspaceSession();
  onTestFinished(async () => {
    delete native.subscribe;
    delete native.anchor;
    session.close();
    vi.useRealTimers();
    await vi.waitFor(() => expect(streams.size).toBe(0));
    await Promise.all(releases);
    rmSync(temporary, { recursive: true, force: true });
    registering.mockReset();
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
  const prepare = async (shouldCaptureListing = false) => {
    const context = await collectValidatedWorkspaceContext({
      ...(shouldCaptureListing && { replay: { current: new Map() } }),
      config,
      rawPackages: [
        { directory: root, manifest: { name: 'root' }, name: 'root' },
        { directory: project, manifest: { name: 'project' }, name: 'project' },
      ],
    });
    const index = new WorkspaceRegionPathIndex(context);
    return () => session.observeRegions(context, index);
  };
  const refresh = async (shouldCaptureListing = false) => {
    const install = await prepare(shouldCaptureListing);
    await install();
    session.observeSources([source]);
  };
  session.bindWorkspaceInputs(root, [config.configPath]);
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

it('observes delivered edits and replays missed saves in a workspace under node_modules', async () => {
  const { file, session, source } = await fixture((at) => {
    mkdirSync(at('project', 'src', 'node_modules'));
  }, 'node_modules/workspace');
  const ignored = file('project', 'src', 'node_modules', 'nested.ts');
  writeFileSync(ignored, 'export {}');
  session.observePaths([ignored]);
  await session.flushWatches();
  const before = session.changes.version;
  emit(ignored, 'create');
  emit(file('project', 'src', 'node_modules'), 'create');
  writeFileSync(source, 'export const value = 1');
  emit(source);
  expect(session.changes.since(before).files).toEqual([source]);

  const changeVersion = session.changes.version;
  const stamps = captureStamps([source, ignored]);
  writeFileSync(ignored, 'export const ignored = 2');
  writeFileSync(source, 'export const value = 20');
  session.reconcileInputs([{ changeVersion, stamps }]);
  expect(session.changes.since(changeVersion).files).toEqual([source]);
});

it('keeps precise workspace inputs under node_modules outside source membership', async () => {
  const { root, file, session } = await fixture(
    undefined,
    'node_modules/workspace',
  );
  const knip = file('knip.json');
  const config = file('project', 'tsconfig.json');
  const base = file('base.json');
  const probe = file('theme.css');
  writeFileSync(base, '{}');
  session.observeExtendedConfigs(config, [base]);
  await session.observeLookups([new Set([probe])], (value) => value);
  expect(session.membershipDirectories()).not.toContain(root);
  const version = session.changes.version;
  for (const candidate of [knip, base, probe, file('unrelated.css')]) {
    writeFileSync(candidate, '{}');
    emit(candidate);
  }
  expect(new Set(session.changes.since(version).files)).toEqual(
    new Set([knip, base, config, probe]),
  );
});

it('detects a new source when an ignored directory shares its timestamp', async () => {
  const { file, session, sourceDirectory, refresh } = await fixture();
  await refresh(true);
  const changeVersion = session.changes.version;
  const stamps = captureStamps([sourceDirectory]);
  mkdirSync(file('project', 'src', '.limina'));
  utimesSync(sourceDirectory, 1000, 1000);
  const tick = lstatSync(sourceDirectory, { bigint: true });
  session.reconcileInputs([{ changeVersion, stamps }]);
  session.endCommand();
  expect(session.changes.version).toBe(changeVersion);

  const added = file('project', 'src', 'new.ts');
  writeFileSync(added, 'export {};');
  const original = fs.lstatSync;
  const stat = vi
    .spyOn(fs, 'lstatSync')
    .mockImplementation((name, options) =>
      name === sourceDirectory && options?.bigint
        ? tick
        : original(name, options),
    );
  syncBuiltinESMExports();
  try {
    session.reconcileInputs([{ changeVersion, stamps }]);
    expect(session.changes.since(changeVersion).files).toEqual([added]);
  } finally {
    stat.mockRestore();
    syncBuiltinESMExports();
  }
});

it('does not replay an existing JavaScript member when an unrelated name arrives', async () => {
  const { file, session, sourceDirectory, refresh } = await fixture((at) => {
    writeFileSync(at('project', 'src', 'tool.js'), 'export {}');
  });
  await refresh(true);
  const changeVersion = session.changes.version;
  const stamps = captureStamps([sourceDirectory]);
  writeFileSync(file('project', 'src', 'notes.txt'), 'hello');
  session.reconcileInputs([{ changeVersion, stamps }]);
  expect(session.changes.version).toBe(changeVersion);
  const added = file('project', 'src', 'new.cjs');
  writeFileSync(added, '');
  session.reconcileInputs([{ changeVersion, stamps }]);
  expect(session.changes.since(changeVersion).files).toEqual([added]);
});

it('invalidates the directory when an admitted listing is unavailable', async () => {
  const { file, session, sourceDirectory } = await fixture();
  const changeVersion = session.changes.version;
  const stamps = captureStamps([sourceDirectory]);
  writeFileSync(file('project', 'src', 'second.ts'), 'export {}');
  session.reconcileInputs([{ changeVersion, stamps }]);
  expect(session.changes.since(changeVersion).files).toEqual([sourceDirectory]);
});

it('absorbs a late creation only until the admitted file changes again', async () => {
  const { file, session, sourceDirectory, refresh } = await fixture();
  await refresh(true);
  const created = file('project', 'src', 'second.ts');
  const changeVersion = session.changes.version;
  const stamps = captureStamps([sourceDirectory]);
  writeFileSync(created, 'export const n=1');
  session.reconcileInputs([{ changeVersion, stamps }]);
  expect(session.changes.since(changeVersion).files).toEqual([created]);
  const admitted = session.changes.version;
  emit(created, 'create');
  emit(created);
  expect(session.changes.version).toBe(admitted);

  const saved = lstatSync(created);
  writeFileSync(created, 'export const n=2');
  utimesSync(created, saved.atime, saved.mtime);
  emit(created);
  expect(session.changes.since(admitted).files).toEqual([created]);
});

it('detects a replaced source link target before delivery and reports a later edit', async () => {
  const { file, session, refresh } = await fixture((at) => {
    const target = at('project', 'payload.data');
    writeFileSync(target, 'export const n=1');
    symlinkSync(target, at('project', 'src', 'alias.ts'), 'file');
  });
  const target = file('project', 'payload.data');
  const alias = file('project', 'src', 'alias.ts');
  await refresh(true);
  session.observeSources([alias]);
  const changeVersion = session.changes.version;
  const stamps = captureStamps([alias]);
  const replacement = file('project', 'replacement');
  writeFileSync(replacement, 'export const n=2');
  renameSync(replacement, target);
  session.reconcileInputs([{ changeVersion, stamps }]);
  expect(session.batchChanges(changeVersion)).toMatchObject({
    files: [alias],
    contentOnly: false,
  });
  const admitted = session.changes.version;
  emit(target);
  expect(session.changes.version).toBe(admitted);
  writeFileSync(target, 'export const n=3');
  emit(target);
  expect(session.batchChanges(admitted).files).toEqual([alias]);
});

it('distinguishes a delayed deletion from a replacement at the same name', async () => {
  const { session, source, refresh } = await fixture();
  await refresh(true);
  const changeVersion = session.changes.version;
  const stamps = captureStamps([source]);
  rmSync(source);
  session.reconcileInputs([{ changeVersion, stamps }]);
  expect(session.changes.since(changeVersion).files).toEqual([source]);
  const admitted = session.changes.version;
  emit(source, 'delete');
  expect(session.changes.version).toBe(admitted);
  writeFileSync(source, 'export {}');
  emit(source, 'create');
  expect(session.changes.since(admitted).files).toEqual([source]);
});

it('accepts a delayed notification for a newly admitted parent only while the binding matches', async () => {
  const { file, session } = await fixture();
  const inherited = file('project', 'base.json');
  const sourceConfig = file('project', 'tsconfig.json');
  const changeVersion = session.changes.version;
  const stamps = captureStamps([sourceConfig]);
  writeFileSync(sourceConfig, '{"extends":"./base.json"}');
  writeFileSync(inherited, '{}');
  session.reconcileInputs([{ changeVersion, stamps }]);
  session.observePaths([inherited]);
  await session.flushWatches();
  const version = session.changes.version;
  session.admitInputs([
    { changeVersion: version, stamps: captureStamps([inherited]) },
  ]);
  emit(inherited, 'create');
  expect(session.changes.version).toBe(version);
  writeFileSync(inherited, '{"compilerOptions":{"strict":true}}');
  emit(inherited);
  expect(session.changes.since(version).files).toContain(inherited);
});

it('matches a pending member arrival without swallowing a later manifest edit', async () => {
  const { session, project, file } = await fixture();
  const manifest = file('project', 'package.json');
  const changeVersion = session.changes.version;
  session.reconcileWorkspaceMembers(new Set([project]), {
    version: changeVersion,
    directories: new Set(),
  });
  session.reconcileInputs([]);
  const version = session.changes.version;
  expect(version).toBeGreaterThan(changeVersion);
  emit(manifest, 'create');
  expect(session.changes.version).toBe(version);
  writeFileSync(manifest, '{"name":"renamed"}');
  emit(manifest);
  expect(session.changes.since(version).files).toEqual([manifest]);
});

it('expires notification evidence after the admitted command', async () => {
  const { file, session, refresh } = await fixture();
  await refresh(true);
  const config = file('project', 'tsconfig.json');
  const changeVersion = session.changes.version;
  const stamps = captureStamps([config]);
  writeFileSync(config, '{}');
  session.reconcileInputs([{ changeVersion, stamps }]);
  expect(session.changes.since(changeVersion).files).toEqual([config]);
  const admitted = session.changes.version;
  emit(config);
  expect(session.changes.version).toBe(admitted);
  session.endCommand();
  emit(config);
  expect(session.changes.since(admitted).files).toEqual([config]);
});

it('does not discover workspaces or accept unrelated files while binding', async () => {
  const { root, session, file } = await fixture();
  mkdirSync(file('packages', 'unselected', 'src'), { recursive: true });
  session.bindWorkspaceInputs(root, [file('limina.config.ts')]);
  expect(session.watchedDirectories()).not.toContain(file('packages'));
  const previous = session.changes.version;
  const handle = stream(root);
  for (const name of [
    'example.ts',
    'report.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'tsconfig.json',
  ])
    emit(path.join(root, name), 'update', handle);
  expect(session.changes.version).toBe(previous);
  emit(path.join(root, 'knip.json'), 'update', handle);
  expect(session.changes.since(previous).files).toEqual([file('knip.json')]);
});

it('retries the root input after a missed creation during its first registration', async () => {
  const { file, root, session, refresh } = await fixture();
  session.resetForConfigChange();
  session.bindWorkspaceInputs(root);
  native.anchor = vi.fn(async () => {
    writeFileSync(file('knip.json'), '{}');
    delete native.anchor;
    return { unsubscribe: async () => {} };
  });
  await expect(refresh()).rejects.toThrow('Analysis input changed');
  expect(session.watchedDirectories()).not.toContain(root);
  await refresh();
  const before = session.changes.version;
  emit(path.join(root, 'knip.json'));
  expect(session.changes.since(before).files).toEqual([file('knip.json')]);
});

it('waits for admission before subscribing and drops the rejected first plan', async () => {
  const { config, file, session, root } = await fixture();
  session.resetForConfigChange();
  session.bindWorkspaceInputs(root);
  const context = await collectValidatedWorkspaceContext({
    config: { ...config, regions: undefined },
    rawPackages: [
      { directory: root, manifest: { name: 'root' }, name: 'root' },
    ],
  });
  const version = session.changes.version;
  registering.mockClear();
  expect(streams.size).toBe(0);
  const draft = session.beginBatch();
  await session.observeRegions(context, new WorkspaceRegionPathIndex(context));
  expect(registering).toHaveBeenCalledExactlyOnceWith(root);
  const rejected = stream(root);
  draft.discard();
  expect(session.status().watch).toMatchObject({
    regionSubscriptions: 0,
    anchorSubscriptions: 0,
    degraded: false,
  });
  emit(file('knip.json'), 'create', rejected);
  expect(session.changes.version).toBe(version);
  await session.observeRegions(context, new WorkspaceRegionPathIndex(context));
  emit(file('knip.json'), 'create');
  expect(session.changes.since(version).files).toEqual([file('knip.json')]);
});

it('reconciles the registration window and observes the first delayed file in an empty directory', async () => {
  const { file, session, sourceDirectory, prepare, refresh } = await fixture();
  const empty = file('project', 'src', 'empty');
  const nested = file('project', 'src', 'empty', 'nested');
  mkdirSync(nested, { recursive: true });
  emit(path.join(sourceDirectory, 'empty'), 'create');
  expect(session.batchChanges(0)).toMatchObject({
    directories: [empty],
    overflow: false,
  });
  // The old projection cannot authorize a new subtree.
  expect(session.watchedDirectories()).not.toContain(empty);
  const install = await prepare();
  // The directory changed after discovery but before its admission.
  writeFileSync(path.join(empty, 'early.ts'), '');
  await expect(install()).rejects.toThrow('Analysis input changed');
  expect(session.watchedDirectories()).not.toContain(empty);
  await refresh();
  const before = session.changes.version;
  writeFileSync(path.join(nested, 'later.ts'), '');
  emit(path.join(nested, 'later.ts'), 'create');
  expect(session.changes.since(before).files).toEqual([
    file('project', 'src', 'empty', 'nested', 'later.ts'),
  ]);
});

it('reuses the region for a delivered leaf and reopens for unobserved inotify descendants', async () => {
  const { project, session, refresh, file } = await fixture();
  const original = stream(project);
  const leaf = file('project', 'src', 'new');
  mkdirSync(leaf);
  emit(leaf, 'create');
  await refresh();
  expect(stream(project)).toBe(original);
  const before = session.changes.version;
  const child = file('project', 'src', 'new', 'first.ts');
  emit(child, 'create');
  expect(session.changes.since(before).files).toEqual([child]);

  const incoming = file('incoming');
  const destination = file('project', 'src', 'moved');
  mkdirSync(file('incoming', 'deep'), { recursive: true });
  renameSync(incoming, destination);
  emit(destination, 'create');
  await refresh();
  expect(stream(project) === original).toBe(process.platform !== 'linux');
  const next = session.changes.version;
  const deep = file('project', 'src', 'moved', 'deep', 'first.ts');
  emit(deep, 'create');
  expect(session.changes.since(next).files).toEqual([deep]);
});

it('preserves live coverage until a computed draft prepares its subscriptions', async () => {
  const { project, session, prepare, file, source, sourceDirectory } =
    await fixture();
  const original = stream(project);
  mkdirSync(file('incoming', 'deep'), { recursive: true });
  const destination = file('project', 'src', 'incoming');
  renameSync(file('incoming'), destination);
  const install = await prepare();
  registering.mockClear();
  const rejected = session.beginBatch(false, true);
  await install();
  expect(registering).not.toHaveBeenCalled();
  expect(stream(project)).toBe(original);
  rejected.discard();
  expect(session.changes.version).toBe(0);
  expect(session.membershipDirectories()).not.toContain(destination);
  writeFileSync(source, 'export const value = 2;');
  emit(path.join(sourceDirectory, 'index.ts'), 'update', original);
  expect(session.changes.since(0).files).toEqual([source]);

  const accepted = session.beginBatch(false, true);
  await (
    await prepare()
  )();
  expect(() => accepted.commit()).toThrow('Analysis input changed');
  await accepted.prepare();
  expect(stream(project) === original).toBe(process.platform !== 'linux');
  accepted.commit();
  const version = session.changes.version;
  const added = file('project', 'src', 'incoming', 'deep', 'added.ts');
  emit(added, 'create');
  expect(session.changes.since(version).files).toEqual([added]);
});

it.each(['before', 'after'])(
  'rejects an unreported directory edit %s deferred registration',
  async (timing) => {
    const { session, prepare, refresh, file } = await fixture();
    const folder = file('project', 'src', 'future');
    const added = file('project', 'src', 'future', 'added.ts');
    mkdirSync(folder);
    const install = await prepare();
    const draft = session.beginBatch(false, true);
    await install();
    if (timing === 'before') writeFileSync(added, 'export {};');
    await draft.prepare();
    if (timing === 'after') writeFileSync(added, 'export {};');
    const admit = vi.fn();
    expect(() => draft.commit(admit)).toThrow('Analysis input changed');
    expect(admit).not.toHaveBeenCalled();
    draft.discard();
    expect(session.membershipDirectories()).not.toContain(folder);
    await refresh();
    expect(session.membershipDirectories()).toContain(folder);
    const version = session.changes.version;
    emit(added);
    expect(session.changes.since(version).files).toEqual([added]);
  },
);

it('releases moved descendants and rejects late events after a same-name replacement', async () => {
  const { file, session, sourceDirectory, refresh } = await fixture();
  mkdirSync(file('incoming', 'deep'), { recursive: true });
  writeFileSync(file('incoming', 'deep', 'entry.ts'), '');
  const target = file('project', 'src', 'moved');
  renameSync(file('incoming'), target);
  emit(path.join(sourceDirectory, 'moved'), 'create');
  expect(session.batchChanges(0).directories).toEqual([target]);
  await refresh();
  expect(session.watchedDirectories()).toContain(
    file('project', 'src', 'moved', 'deep'),
  );
  const retired = stream(target);
  renameSync(target, file('outgoing'));
  mkdirSync(target);
  emit(path.join(sourceDirectory, 'moved'), 'create');
  expect(session.watchedDirectories()).not.toContain(target);
  expect(session.watchedDirectories()).not.toContain(
    file('project', 'src', 'moved', 'deep'),
  );
  const version = session.changes.version;
  emit(path.join(target, 'ghost.ts'), 'update', retired);
  expect(session.changes.version).toBe(version);
  await refresh();
  writeFileSync(path.join(target, 'replacement.ts'), 'export {}');
  emit(path.join(target, 'replacement.ts'));
  expect(session.changes.since(version).files).toEqual([
    file('project', 'src', 'moved', 'replacement.ts'),
  ]);
  rmSync(target, { recursive: true });
  emit(path.join(sourceDirectory, 'moved'), 'create');
  expect(session.watchedDirectories()).not.toContain(target);
});

it('recovers only the missing root even when its parent has no discovery subscription', async () => {
  const { file, session, sourceDirectory, project, refresh, source } =
    await fixture();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const old = stream(project);
  renameSync(project, file('retired'));
  emit(project, 'delete', old);
  expect(session.isDegraded).toBe(true);
  expect(session.watchedDirectories()).not.toContain(sourceDirectory);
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
  emit(path.join(project, 'ghost.ts'), 'create', old);
  writeFileSync(source, 'export const n = 1;');
  emit(path.join(sourceDirectory, 'index.ts'));
  expect(session.changes.since(ready).files).toEqual([source]);
});

it('admits a restored member before its missing-root retry and ignores its retired stream', async () => {
  const { file, root, project, session, source, refresh } = await fixture();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const directories = new Set([root, project]);
  const before = { directories, version: session.changes.version };
  const old = stream(project);
  renameSync(project, file('retired'));
  emit(project, 'delete', old);
  await vi.advanceTimersByTimeAsync(500);
  // A selection that raced a deletion cannot release a still missing root.
  session.reconcileWorkspaceMembers(directories, before);
  expect(() => session.assertAvailable()).toThrow(
    'Missing active workspace directory',
  );

  renameSync(file('retired'), project);
  session.reconcileWorkspaceMembers(directories, before);
  expect(() => session.assertAvailable()).not.toThrow();
  const restored = session.changes.version;
  expect(session.batchChanges(before.version).directories).toEqual([project]);
  await vi.advanceTimersByTimeAsync(3000);
  expect(session.changes.version).toBe(restored);
  vi.useRealTimers();
  await refresh();
  writeFileSync(source, 'export const recovered = true;');
  emit(source, 'update', old);
  expect(session.changes.version).toBe(restored);
  emit(source);
  expect(session.changes.since(restored).files).toEqual([source]);
});

it('filters both ignored trees and unrelated names on shared handles before eviction', async () => {
  const { file, sourceDirectory, session, refresh, root, project } =
    await fixture();
  mkdirSync(file('external', 'child'), { recursive: true });
  const external = file('external', 'policy.txt');
  for (const name of ['.git', '.limina', '.tsbuild', 'node_modules']) {
    mkdirSync(file('project', 'src', name));
    emit(path.join(sourceDirectory, name), 'create');
  }
  symlinkSync(file('external'), file('project', 'src', 'link'), 'junction');
  emit(path.join(sourceDirectory, 'link'), 'create');
  await refresh();
  session.observePaths([external]);
  await session.flushWatches();
  emit(path.join(file('external'), 'child'), 'create');
  for (const name of [
    'report.yaml',
    'config.yml',
    'package-lock.json',
    'knip.json',
    'report.json',
  ]) {
    emit(path.join(sourceDirectory, name), 'create');
    emit(path.join(sourceDirectory, name));
  }
  emit(path.join(project, 'pnpm-workspace.yaml'));
  expect(new Set(session.watchedDirectories())).toEqual(
    new Set([root, project, sourceDirectory, file('external')]),
  );
  expect(session.changes.version).toBe(0);
  expect(session.cache.generation).toBe(0);
  emit(path.join(file('external'), 'policy.txt'));
  expect(session.changes.since(0).files).toEqual([external]);
});

it('observes new JavaScript project members for ancestor checks', async () => {
  const { file, sourceDirectory, session } = await fixture();
  const scripts = ['tool.js', 'app.jsx', 'entry.mjs', 'index.cjs'];
  for (const name of scripts) {
    writeFileSync(file('project', 'src', name), 'export {};');
    emit(path.join(sourceDirectory, name), 'create');
  }
  expect(session.changes.since(0).files).toEqual(
    scripts.map((name) => file('project', 'src', name)),
  );
});

it('routes a physical edit to every owned spelling without changing config roles or adding streams', async () => {
  const { file, session, source, sourceDirectory } = await fixture();
  const direct = file('project', 'src', 'alias.ts');
  const view = file('project', 'view');
  const nested = file('project', 'view', 'index.ts');
  const via = file('project', 'relay');
  symlinkSync(source, via, 'file');
  symlinkSync(via, direct, 'file');
  symlinkSync(sourceDirectory, view, 'junction');
  registering.mockClear();
  session.observeSources([source, direct, nested]);
  await session.flushWatches();
  expect(registering).not.toHaveBeenCalled();
  expect(session.matchesOrdinarySource(nested)).toBe(false);
  expect(session.matchesOrdinarySource(source)).toBe(true);
  const start = session.changes.version;
  writeFileSync(source, 'export const edit = true');
  emit(source);
  const changes = session.batchChanges(start);
  expect(new Set(changes.files)).toEqual(new Set([source, direct, nested]));
  expect(changes.contentOnly).toBe(false);
  const edited = session.changes.version;
  emit(source);
  expect(session.changes.version).toBe(edited);

  // The final inode and text are unchanged, only an intermediate link moved.
  const version = session.changes.version;
  rmSync(via);
  symlinkSync(nested, via, 'file');
  emit(via, 'create');
  expect(session.batchChanges(version)).toMatchObject({
    files: [direct],
    contentOnly: false,
  });
});

it.skipIf(process.platform === 'win32')(
  'resolves an absolute link through its directory link before applying the next parent step',
  async () => {
    const { session, file, project, source } = await fixture();
    const relay = file('project', 'relay');
    const leaf = file('project', 'src', 'inner');
    const alias = file('project', 'alias.ts');
    mkdirSync(leaf);
    symlinkSync(leaf, relay, 'dir');
    // Preserve the literal ".." in the POSIX link payload. Joining the
    // segments would remove the relay and select the decoy in the parent.
    symlinkSync(`${relay}/../index.ts`, alias, 'file');
    const decoy = file('project', 'index.ts');
    writeFileSync(decoy, 'export const decoy = true');
    session.observeSources([alias]);
    const before = session.changes.version;
    emit(decoy, 'update', stream(project));
    expect(session.batchChanges(before).files).toEqual([decoy]);
    const changed = session.changes.version;
    writeFileSync(source, 'export const current = true');
    emit(source);
    expect(new Set(session.batchChanges(changed).files)).toEqual(
      new Set([source, alias]),
    );
  },
);

it('keeps an exact recovery name across failed drafts, then retires the previous binding', async () => {
  const { file, session, sourceDirectory, prepare, project } = await fixture();
  const original = file('project', 'src', 'payload');
  const view = file('project', 'view');
  const logical = file('project', 'view', 'payload');
  const next = file('project', 'next');
  const replacement = file('project', 'next', 'payload');
  writeFileSync(original, 'export {}');
  symlinkSync(sourceDirectory, view, 'junction');
  session.observeSources([logical]);
  const start = session.changes.version;
  rmSync(view);
  symlinkSync(next, view, 'junction');
  emit(view, 'create');
  expect(session.batchChanges(start)).toMatchObject({
    files: [logical],
    contentOnly: false,
  });
  const missing = session.changes.version;
  emit(view, 'create');
  expect(session.changes.version).toBe(missing);
  mkdirSync(next);
  emit(next, 'create');
  expect(session.batchChanges(missing).files).toContain(logical);
  const install = await prepare();
  const draft = session.beginBatch();
  await install();
  draft.discard();
  const empty = session.changes.version;
  expect(session.watchedDirectories()).not.toContain(next);
  emit(file('project', 'next', 'unrelated.ts'), 'create', stream(project));
  expect(session.changes.version).toBe(empty);
  writeFileSync(replacement, 'export const restored = true');
  emit(replacement, 'create', stream(project));
  expect(session.batchChanges(empty)).toMatchObject({
    files: [logical],
    contentOnly: false,
  });

  const rebind = await prepare();
  const accepted = session.beginBatch();
  await rebind();
  session.observeSources([logical]);
  accepted.commit();
  const version = session.changes.version;
  writeFileSync(original, 'export const stale = true');
  emit(original);
  expect(session.changes.version).toBe(version);
  writeFileSync(replacement, 'export const fresh = true');
  emit(replacement);
  expect(session.batchChanges(version).files).toEqual([logical]);
});

it('routes an admitted endpoint without subscribing to an ignored link in between', async () => {
  const { file, session, source, project } = await fixture();
  const via = file('project', 'node_modules', 'relay');
  const alias = file('project', 'src', 'alias.ts');
  mkdirSync(file('project', 'node_modules'));
  symlinkSync(source, via, 'file');
  symlinkSync(via, alias, 'file');
  registering.mockClear();
  session.observeSources([source, alias]);
  await session.flushWatches();
  expect(registering).not.toHaveBeenCalled();
  const start = session.changes.version;
  emit(via, 'update', stream(project));
  expect(session.changes.version).toBe(start);
  writeFileSync(source, 'export const changed = true');
  emit(source);
  expect(new Set(session.batchChanges(start).files)).toEqual(
    new Set([source, alias]),
  );
});

it('rechecks the exact source binding on a differently cased recovery event', async () => {
  const { file, session } = await fixture();
  const alias = file('project', 'src', 'alias.ts');
  const target = file('project', 'payload.data');
  const other = file('project', 'PAYLOAD.DATA');
  writeFileSync(target, 'export {}');
  symlinkSync(target, alias, 'file');
  session.observeSources([alias]);
  rmSync(target);
  emit(target, 'delete');
  const missing = session.changes.version;
  writeFileSync(other, 'export const restored = true');
  emit(other, 'create');
  // Query the volume itself. Case-sensitive APFS and Linux can legitimately
  // contain two distinct files, only one of which repairs the source link.
  if (!lstatSync(target, { throwIfNoEntry: false })) {
    expect(session.changes.version).toBe(missing);
    writeFileSync(target, 'export const current = true');
    emit(target, 'create');
  }
  expect(session.batchChanges(missing)).toMatchObject({
    files: [alias],
    contentOnly: false,
  });
});

it.each(['package.json', 'pnpm-workspace.yaml'])(
  'stops source recovery at a newly arrived %s boundary',
  async (marker) => {
    const { file, session, source, project } = await fixture();
    const alias = file('project', 'src', 'alias.ts');
    const directory = file('project', 'arriving');
    const target = file('project', 'arriving', 'payload.data');
    symlinkSync(source, alias, 'file');
    session.observeSources([alias]);
    rmSync(alias);
    symlinkSync(target, alias, 'file');
    emit(alias, 'create');
    mkdirSync(directory);
    writeFileSync(file('project', 'arriving', marker), '{}');
    emit(directory, 'create');
    const cut = session.changes.version;
    writeFileSync(target, 'export {}');
    emit(target, 'create', stream(project));
    expect(session.changes.version).toBe(cut);
  },
);

it('rejects an unreported source link replacement before the candidate commits', async () => {
  const { file, source, session, prepare } = await fixture();
  const via = file('project', 'relay');
  const alias = file('project', 'alias.ts');
  symlinkSync(source, via, 'file');
  symlinkSync(source, alias, 'file');
  const install = await prepare();
  const batch = session.beginBatch(false, true);
  await install();
  session.observeSources([source, alias]);
  await batch.prepare();
  rmSync(alias);
  symlinkSync(via, alias, 'file');
  const publish = vi.fn();
  expect(() => batch.commit(publish)).toThrow('Analysis input changed');
  batch.discard();
  expect(publish).not.toHaveBeenCalled();
  const version = session.changes.version;
  writeFileSync(source, 'export const edited = true');
  emit(source);
  expect(session.batchChanges(version).files).toEqual([source]);
});

it('keeps recovery inside the original active package and drops obsolete names after a second retarget', async () => {
  const { file, project, session, prepare, sourceDirectory } = await fixture(
    (at) => {
      mkdirSync(at('project', 'foreign'));
      writeFileSync(
        at('project', 'foreign', 'package.json'),
        '{"name":"foreign"}',
      );
      writeFileSync(
        at('project', 'tsconfig.json'),
        JSON.stringify({
          liminaOptions: { outputs: { outDir: './out' } },
          files: ['view/index.ts'],
        }),
      );
    },
  );
  const view = file('project', 'view');
  const logical = file('project', 'view', 'index.ts');
  symlinkSync(sourceDirectory, view, 'junction');
  session.observeSources([logical]);
  const send = stream(project);
  const retarget = (target: string) => {
    rmSync(view);
    symlinkSync(target, view, 'junction');
    emit(view, 'create', send);
  };
  registering.mockClear();
  for (const path of [
    file('elsewhere'),
    file('project', 'foreign'),
    file('project', 'out'),
    file('project', 'node_modules'),
  ]) {
    mkdirSync(path, { recursive: true });
    const version = session.changes.version;
    retarget(path);
    expect(session.batchChanges(version).files).toContain(logical);
    const invalid = session.changes.version;
    const child = createFixturePathResolver(path)('index.ts');
    writeFileSync(child, 'export {}');
    emit(child, 'create', send);
    expect(session.changes.version).toBe(invalid);
  }
  expect(registering).not.toHaveBeenCalled();
  const first = file('project', 'first');
  const second = file('project', 'second');
  retarget(first);
  retarget(second);
  const version = session.changes.version;
  mkdirSync(first);
  emit(first, 'create');
  expect(session.batchChanges(version).files).not.toContain(logical);
  // A standalone refresh knows the Regions, but has no new ownership graph.
  await (
    await prepare()
  )();
  const refreshed = session.changes.version;
  mkdirSync(second);
  emit(second, 'create');
  expect(session.batchChanges(refreshed).files).toContain(logical);
  const old = stream(project);
  session.resetForConfigChange();
  const reset = session.changes.version;
  emit(file('project', 'second', 'index.ts'), 'create', old);
  expect(session.changes.version).toBe(reset);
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
  const handle = stream(sourceDirectory);
  writeFileSync(source, 'export const edited = 1;');
  emit(path.join(sourceDirectory, 'index.ts'), 'update', handle);
  expect(session.coversMembership(0, stamps, binding)).toBe(true);
  expect(binding).toHaveBeenCalledExactlyOnceWith(source, stamps.get(source));
  const replacement = file('replacement.ts');
  writeFileSync(replacement, 'export const edited = 1;');
  renameSync(replacement, source);
  emit(path.join(sourceDirectory, 'index.ts'), 'create', handle);
  expect(session.coversMembership(0, stamps, binding)).toBe(false);
});

it('refreshes changed directory identities and preserves healthy listings while coverage permits it', async () => {
  const { file, session, source, sourceDirectory, project, refresh, prepare } =
    await fixture();
  const sibling = file('project', 'healthy');
  mkdirSync(sibling);
  await refresh();
  renameSync(sourceDirectory, file('retired'));
  mkdirSync(sourceDirectory);
  emit(sourceDirectory, 'delete', stream(project));
  const changes = session.batchChanges(0);
  expect(changes.overflow).toBe(process.platform === 'linux');
  const reuse = session.listingReuse(changes);
  if (process.platform !== 'linux') expect(reuse?.(sibling)).toBe(sibling);
  expect(reuse?.(sourceDirectory)).toBeUndefined();
  expect(session.isDegraded).toBe(true);
  writeFileSync(source, 'export const changedDuringGap = true;');
  const install = await prepare();
  const batch = session.beginBatch();
  await install();
  session.observeSources([source]);
  batch.commit();
  expect(session.matchesOrdinarySource(source)).toBe(true);
  expect(session.watchedDirectories()).toContain(sibling);
  expect(session.isDegraded).toBe(false);
  const version = session.changes.version;
  writeFileSync(source, 'export const changedDuringGap = false;');
  emit(source);
  expect(session.changes.since(version).files).toEqual([source]);
});

it('requalifies inherited Proof inputs after an export replaces the watch plan', async () => {
  const { config, file, root, session, source } = await fixture();
  const base = file('project', 'base.json');
  const other = file('project', 'src', 'other.ts');
  writeFileSync(other, 'export {};');
  writeFileSync(base, '{"include":["src/*.ts"]}');
  writeFileSync(
    file('project', 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { types: [], lib: ['es5'] },
      extends: './base.json',
    }),
  );
  writeFileSync(config.configPath, 'export default {};');
  session.resetForConfigChange();
  const service = new DaemonComputeService({ root, session });
  onTestFinished(() => service.close());
  const signal = new AbortController().signal;
  const serialized = transferConfig(config)!;
  await service.bindWorkspace(
    { config: serialized, configHash: 'fixture', rootDir: root },
    signal,
  );
  const check = (id: string) =>
    service.requestGovernanceTask(coverageRule(id), signal);
  expect(await check('initial')).toMatchObject({
    payload: { files: 2, gaps: [] },
  });
  writeFileSync(source, 'export const n = 1;');
  emit(source);
  await service.prepare(
    {
      config: serialized,
      force: false,
      profile: false,
      purpose: 'auto',
      canPublish: false,
      needGraphExport: { view: 'all' },
      subscriptionCapabilities: ['dependency-graph'],
    },
    signal,
  );
  expect(await check('resumed')).toMatchObject({
    payload: { files: 2, gaps: [] },
  });
  const before = session.changes.version;
  writeFileSync(base, '{"include":["src/index.ts"]}');
  emit(base);
  expect(session.changes.since(before).files).toContain(base);
  expect(await check('changed')).toMatchObject({
    payload: { files: 2, gaps: [{ file: other }] },
  });
});

it('refreshes Proof membership after a missed edit during a region stream outage', async () => {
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
  const lost = stream(project);
  lost(new Error('lost stream'), []);
  expect(session.isDegraded).toBe(true);
  writeFileSync(path.join(project, 'src', 'missed.ts'), 'export {};');
  const restored = await check('repair');
  expect(restored).toMatchObject({ payload: { files: 3 } });
  expect(session.isDegraded).toBe(false);
  expect(session.watchedDirectories()).toContain(sibling);
  expect(session.watchedDirectories()).toContain(sourceDirectory);
  expect(stream(project)).not.toBe(lost);
});

it('coalesces late stream errors and restores coverage only on a successful generation', async () => {
  const { session, sourceDirectory, prepare, file, project } = await fixture();
  const previous = stream(project);
  previous(new Error('stream failed'), []);
  const afterFailure = session.changes.version;
  expect(afterFailure).toBeGreaterThan(0);
  previous(new Error('late failure'), []);
  expect(session.changes.version).toBe(afterFailure);
  expect(session.isDegraded).toBe(true);
  const install = await prepare();
  const cancelled = session.beginBatch(true);
  await install();
  const abandoned = stream(project);
  cancelled.discard();
  expect(session.watchedDirectories()).not.toContain(sourceDirectory);
  expect(session.isDegraded).toBe(true);
  const draft = session.beginBatch(true);
  await install();
  draft.commit();
  expect(session.isDegraded).toBe(false);
  const before = session.changes.version;
  emit(file('project', 'src', 'stale.ts'), 'create', abandoned);
  emit(file('project', 'src', 'new.ts'), 'create');
  expect(session.changes.since(before).files).toEqual([
    file('project', 'src', 'new.ts'),
  ]);
});

it('surfaces registration failure without synthesizing a file edit or retrying the root on every request', async () => {
  const { session, root, prepare, refresh } = await fixture();
  session.resetForConfigChange();
  session.bindWorkspaceInputs(root);
  const install = await prepare();
  const version = session.changes.version;
  registering.mockClear().mockImplementation(() => {
    throw new Error('ENOSPC');
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(install()).rejects.toThrow(
      /coverage is incomplete.*--force.*ENOSPC/u,
    );
    expect(session.changes.version).toBe(version);
    expect(session.isDegraded).toBe(true);
  }
  expect(registering).toHaveBeenCalledOnce();
  expect(streams.size).toBe(0);
  registering.mockReset();
  session.resetForConfigChange();
  session.bindWorkspaceInputs(root);
  await refresh();
  expect(session.watchedDirectories()).toContain(root);
});

it('rolls back partial registration, reports the gap once and recovers on a fresh binding', async () => {
  const { session, sourceDirectory, root, file, prepare, refresh } =
    await fixture();
  const before = new Set(streams.keys());
  const first = file('first');
  const second = file('second');
  mkdirSync(first);
  mkdirSync(second);
  registering.mockImplementation((directory) => {
    if (directory === second)
      throw Object.assign(new Error('exhausted'), { code: 'EMFILE' });
  });
  const draft = session.beginBatch();
  await (
    await prepare()
  )();
  session.observePaths([
    file('first', 'base.json'),
    file('second', 'base.json'),
  ]);
  const install = () => session.flushWatches();
  const version = session.changes.version;
  await expect(install()).rejects.toThrow('watcher coverage is incomplete');
  expect(session.changes.version).toBe(version);
  expect(registering).toHaveBeenCalledWith(first);
  draft.discard();
  expect(new Set(streams.keys())).toEqual(before);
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
  session.bindWorkspaceInputs(root);
  await refresh();
  const recovered = session.changes.version;
  expect(session.watchedDirectories()).toContain(sourceDirectory);
  session.observePaths([file('second', 'base.json')]);
  await session.flushWatches();
  writeFileSync(file('second', 'base.json'), '{}');
  emit(file('second', 'base.json'), 'create');
  expect(session.changes.since(recovered).files).toEqual([
    file('second', 'base.json'),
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
  await session.observeLookups([new Set([base, candidate])], key);
  const handle = stream(root);
  writeFileSync(file('report.json'), '{}');
  emit(path.join(root, 'report.json'), 'create', handle);
  emit(path.join(root, 'stale.json'), 'update', handle);
  expect(session.changes.version).toBe(0);
  expect(session.cache.generation).toBe(0);
  expect(session.membershipDirectories()).not.toContain(root);
  expect(session.membershipDirectories()).toContain(sourceDirectory);
  writeFileSync(base, '{}');
  emit(path.join(root, 'base.json'), 'create', handle);
  writeFileSync(candidate, 'export {}');
  emit(path.join(root, 'candidate.ts'), 'create', handle);
  expect(session.changes.since(0).files).toEqual([base, candidate]);
  mkdirSync(file('outside'));
  const install = await prepare();
  const draft = session.beginBatch();
  await install();
  await session.observeLookups(
    [new Set([file('outside', 'negative.custom')])],
    key,
  );
  expect(streams.has(file('outside'))).toBe(true);
  draft.discard();
  expect(streams.has(file('outside'))).toBe(false);
  const version = session.changes.version;
  emit(path.join(root, 'candidate.ts'), 'update', handle);
  expect(session.changes.since(version).files).toEqual([candidate]);
});

it('routes changes to a linked member probe through the target without adding source membership', async () => {
  const { file, session, sourceDirectory } = await fixture();
  const alias = file('project', 'src', 'theme.css');
  const directory = file('assets');
  const target = file('assets', 'physical.css');
  mkdirSync(directory);
  writeFileSync(target, 'body {}');
  symlinkSync(target, alias, 'file');
  await session.observeLookups([new Set([alias])], (path) => path);
  await session.observeLookups([new Set([alias])], (path) => path, 'source');
  const version = session.changes.version;
  rmSync(target);
  emit(target, 'delete');
  expect(session.changes.since(version).files).toEqual([alias]);
  expect(session.membershipDirectories()).not.toContain(directory);
  expect(session.membershipDirectories()).toContain(sourceDirectory);
  const absent = session.changes.version;
  writeFileSync(target, 'body {}');
  emit(target, 'create');
  expect(session.changes.since(absent).files).toEqual([alias]);
});

it('matches a missing probe by compiler casing without folding its physical subscription', async () => {
  const { file, session } = await fixture();
  const directory = file('Shared');
  mkdirSync(directory);
  const candidate = file('Shared', 'Missing', 'entry.css');
  await session.observeLookups([new Set([candidate])], (value) =>
    value.toLowerCase(),
  );
  const handle = stream(directory);
  emit(path.join(directory, 'irrelevant'), 'create', handle);
  expect(session.changes.version).toBe(0);
  mkdirSync(file('Shared', 'missing'));
  emit(path.join(directory, 'missing'), 'create', handle);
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
  session.bindWorkspaceInputs(root);
  session.bindWorkspaceInputs(root);
  expect(registering.mock.calls).toHaveLength(installed);
  expect(session.status().watch).toMatchObject({
    directories: 516,
    regionSubscriptions: 1,
    anchorSubscriptions: 1,
    limited: false,
    degraded: false,
  });
  writeFileSync(file('project', '512', 'tsconfig.json'), '{}');
  emit(path.join(empty, 'tsconfig.json'), 'create');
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
  renameSync(target, file('moved'));
  symlinkSync(file('external'), target, 'junction');
  await expect(install()).rejects.toThrow('Analysis input changed');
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
  expect(session.watchedDirectories()).toContain(deep);
  renameSync(parent, file('moved'));
  writeFileSync(parent, '');
  emit(path.join(sourceDirectory, 'tree'), 'create');
  expect(session.watchedDirectories()).not.toContain(deep);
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
  expect(session.watchedDirectories()).toContain(child);
  writeFileSync(manifest, '{"name":"nested"}');
  emit(path.join(directory, 'package.json'), 'create');
  expect(session.changes.since(0).files).toEqual([manifest]);
  await refresh();
  expect(session.watchedDirectories()).not.toContain(child);
  expect(session.membershipDirectories()).not.toContain(directory);
  const version = session.changes.version;
  emit(path.join(directory, 'foreign.ts'));
  rmSync(manifest);
  emit(path.join(directory, 'package.json'), 'create');
  expect(session.changes.since(version).files).toEqual([manifest]);
  await refresh();
  writeFileSync(path.join(child, 'new.ts'), 'export {}');
  emit(path.join(child, 'new.ts'), 'create');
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
  const handle = stream(sourceDirectory);
  const before = session.changes.version;
  writeFileSync(source, 'export {}');
  emit(path.join(sourceDirectory, 'index.ts'), 'update', handle);
  expect(session.changes.version).toBe(before);
  writeFileSync(source, 'export const n = 1');
  emit(path.join(sourceDirectory, 'index.ts'), 'update', handle);
  emit(path.join(sourceDirectory, 'index.ts'), 'update', handle);
  expect(session.changes.version).toBe(before + 1);
  expect(session.batchChanges(before).contentOnly).toBe(true);
  writeFileSync(source, 'export {}');
  emit(path.join(sourceDirectory, 'index.ts'), 'update', handle);
  expect(session.changes.version).toBe(before + 2);
  emit(path.join(sourceDirectory, 'api.d.ts'), 'update', handle);
  expect(session.batchChanges(before).contentOnly).toBe(false);
  const replaced = session.changes.version;
  writeFileSync(file('other.ts'), 'export {}');
  renameSync(file('other.ts'), source);
  emit(path.join(sourceDirectory, 'index.ts'), 'create', handle);
  expect(session.batchChanges(replaced)).toMatchObject({
    files: [source],
    contentOnly: false,
  });
});

it.each(['content', 'binding', 'later binding'])(
  'qualifies source observations across a %s change around hashing',
  async (change) => {
    const { file, session, source, prepare } = await fixture();
    const version = session.changes.version;
    const digest = fileDigest.digestFile;
    const final = 'export const value = 2;';
    writeFileSync(source, 'export const value = 1;');
    const read = vi
      .spyOn(fileDigest, 'digestFile')
      .mockImplementation((input) => {
        const result = digest(input);
        if (input === source) {
          read.mockRestore();
          if (change === 'binding') {
            const replacement = file('replacement.ts');
            writeFileSync(replacement, final);
            renameSync(replacement, source);
          } else writeFileSync(source, final);
        }
        return result;
      });
    try {
      emit(source);
    } finally {
      read.mockRestore();
    }
    expect(readFileSync(source, 'utf8')).toBe(final);
    expect(session.batchChanges(version).contentOnly).toBe(
      change !== 'binding',
    );
    expect(session.hasCurrentSourceChanges([source])).toBe(false);

    if (change === 'binding') emit(source);
    else if (change === 'later binding') {
      const replacement = file('replacement.ts');
      writeFileSync(replacement, final);
      renameSync(replacement, source);
    }
    const install = await prepare();
    const batch = session.beginBatch(false, true);
    await install();
    session.observeSources([source]);
    await batch.prepare();
    batch.commit();
    expect(session.matchesOrdinarySource(source)).toBe(
      change !== 'later binding',
    );
    const committed = session.changes.version;
    writeFileSync(source, 'export const value = 3;');
    emit(source);
    expect(session.batchChanges(committed).contentOnly).toBe(
      change !== 'later binding',
    );
  },
);

it('switches extends roles only on commit and promotes a newly created parent of a missing target', async () => {
  const { file, root, session, prepare } = await fixture();
  const base = file('future', 'nested', 'base.json');
  const old = file('project', 'tsconfig.json');
  const next = file('project', 'tsconfig.other.json');
  session.observeExtendedConfigs(old, [], [base]);
  await session.flushWatches();
  const install = await prepare();
  const draft = session.beginBatch();
  await install();
  session.observeExtendedConfigs(next, [], [base]);
  await session.flushWatches();
  expect(session.getExtendedDependents(base)).toEqual([old]);
  draft.discard();
  expect(session.getExtendedDependents(base)).toEqual([old]);
  mkdirSync(path.dirname(base), { recursive: true });
  emit(path.join(root, 'future'), 'create');
  expect(session.changes.since(0).files).toEqual([base, old]);
  const accepted = session.beginBatch();
  await install();
  session.observeExtendedConfigs(next, [], [base]);
  await session.flushWatches();
  accepted.commit();
  expect(session.getExtendedDependents(base)).toEqual([next]);
  const before = session.changes.version;
  writeFileSync(base, '{}');
  emit(path.join(file('future', 'nested'), 'base.json'), 'create');
  expect(session.changes.since(before).files).toEqual([base, next]);
});

it('keeps the source role of client inputs and ignores a client-only version change', async () => {
  const { root, session, source, sourceDirectory, file } = await fixture();
  session.bindWorkspaceInputs(root, [
    source,
    file('project', 'src', 'client.ts'),
  ]);
  const handle = stream(sourceDirectory);
  emit(path.join(sourceDirectory, 'client.ts'), 'update', handle);
  expect(session.changes.version).toBe(0);
  writeFileSync(source, 'export const n = 1');
  emit(path.join(sourceDirectory, 'index.ts'), 'update', handle);
  expect(session.changes.since(0).files).toEqual([source]);
});

it('keeps lookup events scoped to the active plan and draft, then ignores late callbacks after close', async () => {
  const { file, root, session, sourceDirectory, prepare } = await fixture();
  const install = await prepare();
  const handle = stream(sourceDirectory);
  const candidate = file('project', 'src', 'component.custom');
  const key = (name: string) => name;
  const draft = session.beginBatch();
  await install();
  await session.observeLookups([new Set([candidate])], key);
  draft.discard();
  emit(path.join(sourceDirectory, 'component.custom'), 'update', handle);
  expect(session.changes.version).toBe(0);
  const next = session.beginBatch();
  await install();
  await session.observeLookups([new Set([candidate])], key);
  next.commit();
  emit(path.join(sourceDirectory, 'component.custom'), 'update', handle);
  expect(session.batchChanges(0)).toMatchObject({
    files: [candidate],
    contentOnly: false,
  });
  await install();
  emit(path.join(sourceDirectory, 'component.custom'), 'update', handle);
  expect(session.changes.version).toBe(1);
  const closing = session.beginBatch();
  session.close();
  closing.commit();
  emit(path.join(sourceDirectory, 'another.ts'), 'update', handle);
  handle(new Error('closed'), []);
  session.close();
  session.bindWorkspaceInputs(root);
  expect(streams.size).toBe(0);
  expect(session.changes.version).toBe(1);
});

it('checks a new listing again at commit and rejects changes during registration', async () => {
  const { file, session, prepare, sourceDirectory } = await fixture();
  const folder = file('project', 'src', 'future');
  mkdirSync(folder);
  session.observePaths([file('project', 'src', 'future', 'exact.json')]);
  await session.flushWatches();
  const exact = stream(folder);
  const install = await prepare();
  const stale = session.beginBatch();
  await install();
  writeFileSync(file('project', 'src', 'future', 'missed.ts'), 'export {}');
  expect(() => stale.commit()).toThrow('Analysis input changed');
  stale.discard();
  expect(stream(folder)).toBe(exact);
  expect(session.membershipDirectories()).not.toContain(folder);
  const updated = await prepare();
  const interrupted = session.beginBatch();
  await updated();
  emit(path.join(sourceDirectory, 'arrived.ts'), 'create');
  expect(() => interrupted.commit()).toThrow('Analysis input changed');
  interrupted.discard();
  expect(session.membershipDirectories()).not.toContain(folder);
  await (
    await prepare()
  )();
  expect(session.membershipDirectories()).toContain(folder);
  const ready = session.changes.version;
  emit(path.join(folder, 'missed.ts'));
  expect(session.changes.since(ready).files).toEqual([
    file('project', 'src', 'future', 'missed.ts'),
  ]);
});

it.each(['unchanged', 'added source', 'renamed source'] as const)(
  'rechecks an arriving listing with unchanged metadata (%s)',
  async (change) => {
    const { file, session, prepare } = await fixture();
    const folder = file('project', 'src', 'future');
    mkdirSync(folder);
    if (change !== 'added source')
      writeFileSync(file('project', 'src', 'future', 'before.ts'), 'export {}');
    session.observePaths([file('project', 'src', 'future', 'exact.json')]);
    await session.flushWatches();
    const exact = stream(folder);
    const metadata = lstatSync(folder, { bigint: true });
    // The real, non-linked directory keeps its identity. Only its metadata
    // observations are pinned; directory entries and watcher state stay real.
    const pinMetadata = (read: typeof fs.statSync): typeof fs.statSync =>
      ((...arguments_: Parameters<typeof fs.statSync>) =>
        arguments_[1]?.bigint &&
        toPortablePath(String(arguments_[0])) === folder
          ? metadata
          : read(...arguments_)) as typeof fs.statSync;
    const readLstat = fs.lstatSync;
    const readStat = fs.statSync;
    const lstats = vi
      .spyOn(fs, 'lstatSync')
      .mockImplementation(pinMetadata(readLstat));
    const stats = vi
      .spyOn(fs, 'statSync')
      .mockImplementation(pinMetadata(readStat));
    syncBuiltinESMExports();
    let draft: ReturnType<WorkspaceSession['beginBatch']> | undefined;
    try {
      const install = await prepare();
      const batch = session.beginBatch();
      draft = batch;
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      try {
        // Select the non-Linux registration policy without pretending that
        // the host filesystem implements Windows or macOS semantics.
        if (process.platform === 'linux')
          Object.defineProperty(process, 'platform', { value: 'win32' });
        await install();
      } finally {
        Object.defineProperty(process, 'platform', platform);
      }
      const version = session.changes.version;
      if (change === 'added source')
        writeFileSync(
          file('project', 'src', 'future', 'after.ts'),
          'export {}',
        );
      else if (change === 'renamed source')
        renameSync(
          file('project', 'src', 'future', 'before.ts'),
          file('project', 'src', 'future', 'after.ts'),
        );
      expect(session.changes.version).toBe(version);
      const commit = () => batch.commit();
      if (change === 'unchanged') {
        expect(commit).not.toThrow();
        expect(session.membershipDirectories()).toContain(folder);
      } else {
        expect(commit).toThrow('Analysis input changed');
        batch.discard();
        expect(session.membershipDirectories()).not.toContain(folder);
        expect(stream(folder)).toBe(exact);
      }
    } finally {
      draft?.discard();
      stats.mockRestore();
      lstats.mockRestore();
      syncBuiltinESMExports();
    }
  },
);

it('keeps the previous coverage when final analysis admission rejects the draft', async () => {
  const { file, session, sourceDirectory, prepare } = await fixture();
  const original = stream(sourceDirectory);
  const sibling = file('project', 'temporary');
  mkdirSync(sibling);
  const install = await prepare();
  const draft = session.beginBatch();
  await install();
  expect(session.watchedDirectories()).toContain(sibling);
  expect(() =>
    draft.commit(() => {
      throw new Error('cancelled analysis');
    }),
  ).toThrow('cancelled analysis');
  draft.discard();
  expect(session.watchedDirectories()).not.toContain(sibling);
  if (process.platform !== 'linux')
    expect(stream(sourceDirectory)).toBe(original);
  expect(session.watchedDirectories()).toContain(sourceDirectory);
  expect(session.membershipDirectories()).not.toContain(sibling);
});

it('rejects retargeting of a linked activation inside the registration window', async () => {
  const { file, project, session, prepare, refresh, source } = await fixture();
  renameSync(project, file('old-physical'));
  symlinkSync(file('old-physical'), project, 'junction');
  emit(project, 'delete');
  const install = await prepare();
  const draft = session.beginBatch();
  await install();
  mkdirSync(file('new-physical', 'src'), { recursive: true });
  writeFileSync(file('new-physical', 'package.json'), '{"name":"project"}');
  rmSync(project);
  symlinkSync(file('new-physical'), project, 'junction');
  const admit = vi.fn();
  expect(() => draft.commit(admit)).toThrow('Analysis input changed');
  expect(admit).not.toHaveBeenCalled();
  draft.discard();
  expect(session.watchedDirectories()).not.toContain(file('old-physical'));
  await refresh();
  const start = session.changes.version;
  writeFileSync(source, 'export const active = true;');
  emit(path.join(file('new-physical', 'src'), 'index.ts'), 'create');
  expect(session.changes.since(start).files).toEqual([source]);
});

it('routes new names in a linked activation and retires the physical handle on retarget', async () => {
  const { file, project, root, session, refresh, source } = await fixture();
  renameSync(project, file('first'));
  symlinkSync(file('first'), project, 'junction');
  emit(project, 'delete');
  await refresh();
  const first = stream(file('first'));
  const ready = session.changes.version;
  writeFileSync(file('first', 'src', 'addition.ts'), 'export {}');
  emit(file('first', 'src', 'addition.ts'), 'create', first);
  expect(session.changes.since(ready).files).toEqual([
    file('project', 'src', 'addition.ts'),
  ]);
  mkdirSync(file('second', 'src'), { recursive: true });
  writeFileSync(file('second', 'package.json'), '{"name":"project"}');
  writeFileSync(file('second', 'src', 'index.ts'), 'export {}');
  rmSync(project);
  symlinkSync(file('second'), project, 'junction');
  emit(path.join(root, 'project'), 'create');
  expect(session.watchedDirectories()).not.toContain(file('first', 'src'));
  expect(session.isDegraded).toBe(true);
  await refresh();
  const version = session.changes.version;
  emit(file('first', 'src', 'ghost.ts'), 'update', first);
  writeFileSync(source, 'export const value = 3;');
  emit(path.join(file('second', 'src'), 'index.ts'));
  expect(session.changes.since(version).files).toEqual([source]);
});

it.each(['package', 'ancestor', 'aliased parent'])(
  'retires an activation under .limina when its %s link moves',
  async (kind) => {
    const { config, project, session, file } = await fixture();
    const parent = file('project', '.limina');
    const root = kind === 'aliased parent' ? 'alias' : 'project';
    if (root === 'alias') symlinkSync(project, file(root), 'junction');
    const shared = file(root, '.limina', 'shared');
    const subscribe = vi.fn(async () => ({ unsubscribe: async () => {} }));
    native.subscribe = subscribe;
    const link = kind === 'package' ? shared : parent;
    const physical = (root: string, ...parts: string[]) =>
      file(root, kind === 'package' ? '.' : 'shared', ...parts);
    if (kind === 'package') mkdirSync(parent);
    for (const directory of ['first', 'second']) {
      mkdirSync(physical(directory, 'src'), { recursive: true });
      writeFileSync(physical(directory, 'package.json'), '{"name":"shared"}');
    }
    symlinkSync(file('first'), link, 'junction');
    const install = async () => {
      const context = await collectValidatedWorkspaceContext({
        config: { ...config, regions: undefined },
        rawPackages: [
          {
            directory: file(root),
            name: 'project',
            manifest: { name: 'project' },
          },
          { directory: shared, name: 'shared', manifest: { name: 'shared' } },
        ],
      });
      await session.observeRegions(
        context,
        new WorkspaceRegionPathIndex(context),
      );
    };
    await install();
    expect(session.membershipDirectories()).not.toContain(parent);
    if (kind === 'package') expect(streams.has(parent)).toBe(true);
    else
      expect(subscribe).toHaveBeenCalledWith(
        project,
        expect.any(Set),
        false,
        expect.any(Function),
        ['.limina'],
      );
    const reportedLink =
      kind === 'aliased parent' && process.platform !== 'linux'
        ? file('project', '.LIMINA')
        : link;
    if (reportedLink !== link) {
      emit(reportedLink, 'create');
      expect(session.isDegraded).toBe(false);
    }
    const first = stream(physical('first'));
    const start = session.changes.version;
    emit(file('project', '.limina', 'unrelated.ts'), 'create');
    emit(physical('first', 'src', 'new.ts'), 'create', first);
    expect(session.changes.since(start).files).toEqual([
      file(root, '.limina', 'shared', 'src', 'new.ts'),
    ]);
    rmSync(link);
    symlinkSync(file('second'), link, 'junction');
    emit(reportedLink, 'create');
    expect(session.isDegraded).toBe(true);
    await install();
    const version = session.changes.version;
    emit(physical('first', 'src', 'stale.ts'), 'create', first);
    emit(physical('second', 'src', 'next.ts'), 'create');
    expect(session.changes.since(version).files).toEqual([
      file(root, '.limina', 'shared', 'src', 'next.ts'),
    ]);
  },
);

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
  await session.flushWatches();
  const handle = stream(file('links'));
  expect(handle).toBeDefined();
  emit(path.join(file('links'), 'unrelated.json'), 'update', handle);
  expect(session.changes.version).toBe(0);
  renameSync(bridge, file('previous'));
  symlinkSync(pending, bridge, 'junction');
  emit(path.join(file('links'), 'middle'), 'create', handle);
  expect(session.changes.since(0).files).toEqual([base, config]);
  const install = await prepare();
  const next = session.beginBatch();
  await install();
  session.observeExtendedConfigs(config, [], [base]);
  await session.flushWatches();
  next.commit();
  expect(session.watchedDirectories()).not.toContain(original);
  const before = session.changes.version;
  mkdirSync(pending);
  writeFileSync(file('policies', 'next', 'base.json'), '{}');
  emit(path.join(file('policies'), 'next'), 'create');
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
  await session.flushWatches();
  session.observeExtendedConfigs(config, [resolved]);
  await session.flushWatches();
  expect(session.getExtendedDependents(missing)).toEqual([config]);
  const before = session.changes.version;
  writeFileSync(missing, '{}');
  emit(path.join(root, 'future.json'), 'create');
  expect(session.changes.since(before).files).toEqual([missing, config]);
});

it('retires old streams immediately and watches the replacement directory on a forced rebind', async () => {
  const { session, sourceDirectory, source, root, file, refresh, project } =
    await fixture();
  const original = stream(project);
  const originalRoot = stream(root);
  session.resetForConfigChange();
  const reset = session.changes.version;
  emit(source, 'update', original);
  emit(file('knip.json'), 'update', originalRoot);
  expect(session.changes.version).toBe(reset);
  renameSync(sourceDirectory, file('old'));
  mkdirSync(sourceDirectory);
  writeFileSync(source, 'export const fresh = 1;');
  session.bindWorkspaceInputs(root);
  expect(streams.size).toBe(0);
  await refresh();
  expect(stream(project)).not.toBe(original);
  emit(file('project', 'src', 'late.ts'), 'create', original);
  writeFileSync(source, 'export const fresh = 2;');
  emit(source);
  expect(session.changes.since(reset).files).toEqual([source]);
});

it('stops at the first active owner and gates re-entry, sibling and boundary inputs', async () => {
  const { config, root, project, file, session } = await fixture();
  const excluded = file('project', 'legacy');
  const child = file('project', 'legacy', 'child');
  const sibling = file('sibling');
  const local = file('project', 'local');
  const manifest = file('project', 'local', 'package.json');
  for (const folder of [excluded, child, sibling, local]) {
    mkdirSync(path.join(folder, 'src'), { recursive: true });
    writeFileSync(
      path.join(folder, 'package.json'),
      JSON.stringify({ name: path.basename(folder) }),
    );
  }
  const rawPackages = [root, project, excluded, child, sibling].map(
    (directory) => {
      const name = path.basename(directory);
      return { directory, name, manifest: { name } };
    },
  );
  const install = async (exclude: string[]) => {
    const context = await collectValidatedWorkspaceContext({
      config: {
        ...config,
        regions: {
          scope: {
            exclude: [
              { kind: 'workspace-package', include: exclude, reason: 'test' },
            ],
          },
        },
      },
      rawPackages,
    });
    await session.observeRegions(
      context,
      new WorkspaceRegionPathIndex(context),
    );
  };
  const cut = 'project/legacy';
  await install(['.', cut]);
  expect(session.status().watch).toMatchObject({
    regionSubscriptions: 2,
    anchorSubscriptions: 1,
  });
  expect(new Set(streams.keys())).toEqual(new Set([root, project, sibling]));
  expect(stream(child)).toBe(stream(project));
  expect(session.membershipDirectories()).toContain(
    file('project', 'legacy', 'child', 'src'),
  );
  expect(session.membershipDirectories()).not.toContain(
    file('project', 'legacy', 'src'),
  );
  const version = session.changes.version;
  const generation = session.cache.generation;
  emit(path.join(excluded, 'src', 'ignored.ts'));
  emit(path.join(local, 'src', 'ignored.ts'));
  expect(session.changes.version).toBe(version);
  expect(session.cache.generation).toBe(generation);
  const source = file('project', 'legacy', 'child', 'src', 'valid.ts');
  emit(source, 'create');
  rmSync(manifest);
  emit(manifest, 'delete');
  expect(new Set(session.changes.since(version).files)).toEqual(
    new Set([manifest, source]),
  );

  await install([cut]);
  expect(session.status().watch).toMatchObject({
    regionSubscriptions: 1,
    anchorSubscriptions: 0,
  });
  expect(streams.keys().toArray()).toEqual([root]);
  const registered = registering.mock.calls.length;
  const original = stream(root);
  await install([cut]);
  expect(registering.mock.calls).toHaveLength(registered);
  expect(stream(root)).toBe(original);
  const next = session.changes.version;
  emit(source);
  emit(path.join(excluded, 'src', 'ignored.ts'));
  expect(session.changes.since(next).files).toEqual([source]);
});

it('replaces the stream when literal outputs change and retires its old callback', async () => {
  const output = (directory: string) =>
    JSON.stringify({
      liminaOptions: { outputs: { outDir: directory } },
      include: ['src'],
    });
  const { project, session, file, refresh } = await fixture((at) => {
    mkdirSync(at('project', 'dist[beta]'));
    mkdirSync(at('project', 'distb'));
    writeFileSync(at('project', 'tsconfig.json'), output('./dist[beta]'));
  });
  const old = stream(project);
  const before = session.changes.version;
  const literal = file('project', 'dist[beta]', 'value.ts');
  const similar = file('project', 'distb', 'value.ts');
  emit(literal);
  emit(similar);
  expect(session.changes.since(before).files).toEqual([similar]);

  const config = file('project', 'tsconfig.json');
  writeFileSync(config, output('./distb'));
  emit(config);
  await refresh();
  const current = stream(project);
  expect(current).not.toBe(old);
  expect(streams.get(project)?.has(old)).toBe(false);
  const after = session.changes.version;
  emit(literal, 'update', old);
  emit(similar, 'update', current);
  expect(session.changes.version).toBe(after);
  emit(literal, 'update', current);
  expect(session.changes.since(after).files).toEqual([literal]);
});

it('keeps a linked activation outside an active root on its own physical branch', async () => {
  const { config, root, project, session, file } = await fixture();
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-external-'));
  const external = toPortablePath(realpathSync.native(temporary));
  onTestFinished(() => rmSync(external, { recursive: true, force: true }));
  mkdirSync(path.join(external, 'src'));
  writeFileSync(path.join(external, 'package.json'), '{"name":"shared"}');
  const link = file('shared');
  symlinkSync(external, link, 'junction');
  const context = await collectValidatedWorkspaceContext({
    config: { ...config, regions: undefined },
    rawPackages: [
      { directory: root, name: 'root', manifest: { name: 'root' } },
      { directory: project, name: 'project', manifest: { name: 'project' } },
      { directory: link, name: 'shared', manifest: { name: 'shared' } },
    ],
  });
  await session.observeRegions(context, new WorkspaceRegionPathIndex(context));
  expect(session.status().watch).toMatchObject({
    regionSubscriptions: 2,
    anchorSubscriptions: 0,
  });
  expect(new Set(streams.keys())).toEqual(new Set([root, external]));
  expect(stream(project)).toBe(stream(root));
  const version = session.changes.version;
  emit(path.join(external, 'src', 'changed.ts'), 'create', stream(external));
  expect(session.changes.since(version).files).toEqual([
    file('shared', 'src', 'changed.ts'),
  ]);
  const source = file('shared', 'src', 'real.ts');
  const alias = file('shared', 'src', 'alias.ts');
  const physical = toPortablePath(path.join(external, 'src', 'real.ts'));
  writeFileSync(source, 'export {}');
  symlinkSync(physical, alias, 'file');
  session.observeSources([source, alias]);
  expect(session.matchesOrdinarySource(source)).toBe(true);
  const before = session.changes.version;
  writeFileSync(physical, 'export const value = 1;');
  emit(physical);
  expect(new Set(session.batchChanges(before).files)).toEqual(
    new Set([source, alias]),
  );
  expect(session.status().watch).toMatchObject({
    regionSubscriptions: 2,
    anchorSubscriptions: 0,
  });
});

it('prunes literal outputs and nested installs before native events enter the session', async () => {
  const { loadWatcherBackend } = await vi.importActual<
    typeof import('../daemon/watcher-backend')
  >('../daemon/watcher-backend');
  const actual = await loadWatcherBackend();
  const delivered = new Set<string>();
  // A native stream can report fixture creation before observeRegions
  // commits. Deliver that batch after setup, before measuring the edits.
  const pending: (() => void)[] = [];
  let isInstalling = true;
  native.subscribe = (directory, names, isAnchor, notify, links) =>
    actual.subscribe(
      directory,
      names,
      isAnchor,
      (error, events) => {
        if (!error) {
          for (const event of events) delivered.add(toPortablePath(event.path));
          if (isInstalling) {
            pending.push(() => notify(null, events));
            return;
          }
        }
        notify(error, events);
      },
      links,
    );
  native.anchor = native.subscribe;
  const { session, file, root } = await fixture((at) => {
    mkdirSync(at('unrelated'));
    writeFileSync(
      at('project', 'tsconfig.json'),
      JSON.stringify({
        liminaOptions: { outputs: { outDir: './dist[beta]' } },
        include: ['src'],
      }),
    );
    for (const name of [
      'dist[beta]',
      'distb',
      'src/node_modules/ignored',
      'nested/child',
    ])
      mkdirSync(at('project', name), { recursive: true });
    writeFileSync(at('project', 'nested', 'package.json'), '{"name":"local"}');
  });
  expect(session.status().watch).toMatchObject({
    regionSubscriptions: 1,
    degraded: false,
  });
  expect(session.watchedDirectories()).toContain(root);
  const policy = file('policy[beta].json');
  const knip = file('knip.json');
  session.observePaths([policy]);
  await session.flushWatches();
  expect(session.status().watch).toMatchObject({ anchorSubscriptions: 1 });
  isInstalling = false;
  for (const deliver of pending) deliver();
  // FSEvents can still deliver a fixture creation after subscribe resolves.
  // Establish a delivery boundary on this stream before testing the gate.
  const ready = file('project', 'ready.txt');
  writeFileSync(ready, '');
  await vi.waitFor(() => expect(delivered.has(ready)).toBe(true), {
    timeout: 5000,
  });
  const gated = file('project', 'nested', 'child', 'ignore.ts');
  const ignored = ['dist[beta]', 'src/node_modules/ignored'].map((name) =>
    file('project', name, 'ignore.ts'),
  );
  ignored.push(file('policyb.json'), file('unrelated', 'knip.json'));
  const version = session.changes.version;
  for (const name of [...ignored, gated]) writeFileSync(name, 'export {};');
  const control = file('project', 'distb', 'keep.ts');
  writeFileSync(control, 'export {};');
  writeFileSync(knip, '{}');
  writeFileSync(policy, '{}');
  const expected = new Set([control, knip, policy]);
  await vi.waitFor(
    () => {
      expect(delivered.has(gated)).toBe(true);
      expect(new Set(session.changes.since(version).files)).toEqual(expected);
    },
    { timeout: 5000 },
  );
  expect(delivered.has(knip)).toBe(true);
  expect(delivered.has(policy)).toBe(true);
  expect(delivered.has(control)).toBe(true);
  for (const name of ignored) expect(delivered.has(name)).toBe(false);
});

it('retires a failed native stream, rejects its late callbacks and keeps the next registration live', async () => {
  const callbacks: SubscribeCallback[] = [];
  const unsubscribe = vi.fn(async () => {});
  native.subscribe = async (_directory, _names, _isAnchor, callback) => {
    callbacks.push(callback);
    return { unsubscribe };
  };
  const { session, sourceDirectory, refresh, file } = await fixture();
  await refresh();
  expect(callbacks).toHaveLength(1);
  callbacks[0]!(new Error('stream lost'), []);
  expect(session.isDegraded).toBe(true);
  expect(session.watchedDirectories()).not.toContain(sourceDirectory);
  expect(unsubscribe).toHaveBeenCalledTimes(
    process.platform === 'darwin' ? 0 : 1,
  );
  const versionBeforeRefresh = session.changes.version;
  callbacks[0]!(null, [
    { path: file('project', 'src', 'discard.ts'), type: 'create' },
  ]);
  expect(session.changes.version).toBe(versionBeforeRefresh);
  await refresh();
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(session.isDegraded).toBe(false);
  const version = session.changes.version;
  const late = file('project', 'src', 'late.ts');
  callbacks[0]!(null, [{ path: late, type: 'create' }]);
  expect(session.changes.version).toBe(version);
  writeFileSync(late, 'export {}');
  callbacks[1]!(null, [{ path: late, type: 'create' }]);
  expect(session.changes.since(version).files).toEqual([late]);
});

it('closes a native subscription that finishes opening after the session closes', async () => {
  const { session, prepare } = await fixture();
  const install = await prepare();
  session.resetForConfigChange();
  const opening = Promise.withResolvers<AsyncSubscription>();
  const started = Promise.withResolvers<void>();
  const unsubscribe = vi.fn(async () => {});
  native.subscribe = () => {
    started.resolve();
    return opening.promise;
  };
  const installing = install();
  await started.promise;
  session.close();
  opening.resolve({ unsubscribe });
  await expect(installing).rejects.toThrow('Analysis input changed');
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(session.watchedDirectories()).toEqual([]);
});

it('blocks reuse after native registration fails without widening the watch', async () => {
  const { session, prepare, root } = await fixture();
  const install = await prepare();
  session.resetForConfigChange();
  session.bindWorkspaceInputs(root);
  native.subscribe = async () => {
    throw new Error('unavailable stream');
  };
  await expect(install()).rejects.toThrow('unavailable stream');
  expect(session.status().watch).toMatchObject({
    limited: true,
    degraded: true,
    regionSubscriptions: 0,
  });
  expect(session.watchedDirectories()).toEqual([]);
  expect(() => session.beginBatch()).toThrow('watcher coverage is incomplete');
});

it('retires inotify coverage when a watched subtree moves into an installation', async () => {
  const callbacks: SubscribeCallback[] = [];
  const unsubscribe = vi.fn(async () => {});
  native.subscribe = async (_directory, _names, _isAnchor, callback) => {
    callbacks.push(callback);
    return { unsubscribe };
  };
  const { session, file, sourceDirectory, refresh } = await fixture();
  mkdirSync(file('project', 'node_modules'));
  renameSync(sourceDirectory, file('project', 'node_modules', 'installed'));
  const before = session.changes.version;
  callbacks[0]!(null, [{ type: 'delete', path: sourceDirectory }]);
  expect(session.watchedDirectories()).not.toContain(sourceDirectory);
  expect(session.isDegraded).toBe(true);
  const shouldReset = process.platform === 'linux';
  expect(session.batchChanges(before).overflow).toBe(shouldReset);
  expect(unsubscribe).toHaveBeenCalledTimes(shouldReset ? 1 : 0);
  await refresh();
  expect(session.isDegraded).toBe(false);
  const version = session.changes.version;
  const control = file('project', 'active.ts');
  writeFileSync(control, 'export {};');
  callbacks.at(-1)!(null, [{ type: 'create', path: control }]);
  expect(session.changes.since(version).files).toEqual([control]);
});

it('keeps case-folded Windows drive lookup probes inside member directories without anchoring', () => {
  const watches = new DirectoryWatches({
    change: vi.fn(),
    lost: vi.fn(),
    unknown: vi.fn(),
  });
  const inputs = new WatchInputs(watches);
  const memberDirectory = 'C:/Workspace/packages/pkg-a/src';
  inputs.scope = {
    directories: new Map([
      [memberDirectory, { logical: memberDirectory, stamp: undefined }],
    ]),
    excludesLookup: () => false,
    ignores: () => false,
    ignoresName: () => false,
  } as unknown as WatchInputs['scope'];
  const key = (value: string) => value.toLowerCase();
  const lookup = key(`${memberDirectory}/local.ts`);
  inputs.observeLookups([new Set([lookup])], key);
  expect(inputs.contains(`${memberDirectory}/local.ts`)).toBe(true);
  expect(inputs.targets(`${memberDirectory}/local.ts`)).toBeUndefined();
  expect(inputs.hasPending).toBe(false);
});

it('accepts equivalent canonical workspace root spellings and rejects foreign roots on bind', async () => {
  const { config, root, session } = await fixture();
  const alias = `${root}-alias`;
  symlinkSync(root, alias, 'junction');
  onTestFinished(() => rmSync(alias, { force: true, recursive: true }));
  writeFileSync(config.configPath, 'export default {};');
  const service = new DaemonComputeService({ root: alias, session });
  onTestFinished(() => service.close());
  const signal = new AbortController().signal;
  await expect(
    service.bindWorkspace(
      { config: transferConfig(config)!, configHash: 'alias', rootDir: root },
      signal,
    ),
  ).resolves.toMatchObject({ configHash: 'alias' });
  const other = mkdtempSync(path.join(tmpdir(), 'limina-watch-other-'));
  onTestFinished(() => rmSync(other, { force: true, recursive: true }));
  await expect(
    service.bindWorkspace(
      {
        config: transferConfig(config)!,
        configHash: 'foreign',
        rootDir: toPortablePath(other),
      },
      signal,
    ),
  ).rejects.toThrow('Invalid workspace root for daemon bind request.');
});

it('reuses unchanged subscriptions across non-forced config resets on Windows and retires changed or forced ones', async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', {
    configurable: true,
    value: 'win32',
  });
  const unsubscribes: ReturnType<typeof vi.fn<() => Promise<void>>>[] = [];
  const subscribeSpy = vi.fn(async () => {
    const unsubscribe = vi.fn(async () => {});
    unsubscribes.push(unsubscribe);
    return { unsubscribe };
  });
  try {
    const { config, file, project, root, session, source } = await fixture(
      (at) => {
        writeFileSync(
          at('project', 'tsconfig.json'),
          JSON.stringify({
            compilerOptions: { types: [], noEmit: true },
            include: ['src'],
          }),
        );
        writeFileSync(at('limina.config.ts'), 'export default {};');
      },
    );
    session.resetForConfigChange();
    native.subscribe = subscribeSpy;
    native.anchor = subscribeSpy;

    const service = new DaemonComputeService({ root, session });
    onTestFinished(() => service.close());
    const signal = new AbortController().signal;
    const check = (id: string) =>
      service.requestGovernanceTask(
        { ...coverageRule(id), profile: true },
        signal,
      );

    await service.bindWorkspace(
      { config: transferConfig(config)!, configHash: 'v1', rootDir: root },
      signal,
    );
    expect(await check('v1')).toMatchObject({ payload: { files: 1 } });
    const initialSubscribes = subscribeSpy.mock.calls.length;
    const initialRegion = stream(project);
    expect(initialSubscribes).toBeGreaterThan(0);

    // Non-forced configHash reset keeps healthy Windows handles parked and
    // re-adopts unchanged roots without calling unsubscribe().
    await service.bindWorkspace(
      { config: transferConfig(config)!, configHash: 'v2', rootDir: root },
      signal,
    );
    expect(
      unsubscribes.every((unsubscribe) => unsubscribe.mock.calls.length === 0),
    ).toBe(true);
    const parkedVersion = session.changes.version;
    emit(source, 'update', initialRegion);
    emit(project, 'update', initialRegion);
    expect(session.changes.version).toBe(parkedVersion);
    expect(session.isDegraded).toBe(false);

    expect(await check('v2')).toMatchObject({ payload: { files: 1 } });
    expect(subscribeSpy).toHaveBeenCalledTimes(initialSubscribes);
    expect(
      unsubscribes.every((unsubscribe) => unsubscribe.mock.calls.length === 0),
    ).toBe(true);
    expect(stream(project)).toBe(initialRegion);

    // Re-adopted stream continues delivering real edits after rebind.
    const beforeEdit = session.changes.version;
    writeFileSync(source, 'export const updated = 1;');
    emit(source, 'update', initialRegion);
    expect(session.changes.since(beforeEdit).files).toContain(source);

    // Changing output ignores on a non-forced reset opens a new stream and
    // retires the superseded one at commit.
    writeFileSync(
      file('project', 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { types: [], noEmit: true },
        include: ['src'],
        liminaOptions: { outputs: { outDir: './dist' } },
      }),
    );
    await service.bindWorkspace(
      { config: transferConfig(config)!, configHash: 'v3', rootDir: root },
      signal,
    );
    expect(await check('v3')).toMatchObject({ payload: { files: 1 } });
    expect(subscribeSpy.mock.calls.length).toBeGreaterThan(initialSubscribes);
    expect(
      unsubscribes.some((unsubscribe) => unsubscribe.mock.calls.length === 1),
    ).toBe(true);
    const updatedRegion = stream(project);
    expect(updatedRegion).not.toBe(initialRegion);

    // A stream error arriving while parked drops only that parked handle and
    // does not leave the next rebind degraded.
    session.resetForConfigChange({ isForced: false });
    updatedRegion(new Error('parked error'), []);
    expect(session.isDegraded).toBe(false);
    session.bindWorkspaceInputs(root, [config.configPath]);
    await service.bindWorkspace(
      { config: transferConfig(config)!, configHash: 'v4', rootDir: root },
      signal,
    );
    expect(await check('v4')).toMatchObject({ payload: { files: 1 } });
    expect(session.isDegraded).toBe(false);

    // Forced rebind immediately unsubscribes all live handles.
    const unsubscribesBeforeForce = unsubscribes.reduce(
      (sum, unsubscribe) => sum + unsubscribe.mock.calls.length,
      0,
    );
    session.resetForConfigChange({ isForced: true });
    const unsubscribesAfterForce = unsubscribes.reduce(
      (sum, unsubscribe) => sum + unsubscribe.mock.calls.length,
      0,
    );
    expect(unsubscribesAfterForce).toBeGreaterThan(unsubscribesBeforeForce);
    expect(streams.size).toBe(0);
  } finally {
    if (originalPlatform)
      Object.defineProperty(process, 'platform', originalPlatform);
  }
});

it('closes all anchor subscriptions without leaking when WatchInputs.flush aborts mid-flight', async () => {
  const { file, session } = await fixture();
  session.close();
  await vi.waitFor(() => expect(streams.size).toBe(0));
  const anchorDirectories: string[] = [];
  for (let index = 0; index < 12; index += 1) {
    const directory = file('external-anchors', `dir-${index}`);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, 'base.json'), '{}');
    anchorDirectories.push(directory);
  }

  let openedCount = 0;
  let isActive = true;
  const watches = new DirectoryWatches({
    change() {},
    lost() {},
    unknown() {},
  });
  native.anchor = async () => {
    openedCount += 1;
    const current = openedCount;
    await new Promise((resolve) => {
      setTimeout(resolve, current === 3 ? 5 : 20);
    });
    if (current === 3) {
      isActive = false;
    }
    return { unsubscribe: async () => {} };
  };

  try {
    const inputs = new WatchInputs(watches);
    for (const directory of anchorDirectories) {
      inputs.observe(
        file('external-anchors', path.basename(directory), 'base.json'),
      );
    }
    await expect(inputs.flush(() => isActive)).rejects.toThrow(
      'Analysis input changed',
    );
    watches.close();
    await vi.waitFor(() => expect(streams.size).toBe(0));
    expect(watches.anchorCount).toBe(0);
  } finally {
    watches.close();
    session.close();
  }
});

it('reuses shared directory stamps in captureStamps while preserving custom readLstat and detecting directory changes', async () => {
  const { file, sourceDirectory } = await fixture();
  const missingProbe = file('project', 'src', 'absent-probe.ts');
  const sharedDirectoryStamps = new Map<string, string>();
  const missingObservedFirst: string[] = [];
  const missingObservedSecond: string[] = [];

  const first = captureStamps(
    [sourceDirectory, missingProbe],
    undefined,
    (targetPath) => {
      const stat = lstatSync(targetPath, {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (!stat) missingObservedFirst.push(targetPath);
      return stat;
    },
    sharedDirectoryStamps,
  );
  const second = captureStamps(
    [sourceDirectory, missingProbe],
    undefined,
    (targetPath) => {
      const stat = lstatSync(targetPath, {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (!stat) missingObservedSecond.push(targetPath);
      return stat;
    },
    sharedDirectoryStamps,
  );

  expect(missingObservedFirst).toEqual([missingProbe]);
  expect(missingObservedSecond).toEqual([missingProbe]);
  expect(second.get(sourceDirectory)).toBe(first.get(sourceDirectory));

  writeFileSync(file('project', 'src', 'added.ts'), 'export const added = 1;');
  const third = captureStamps(
    [sourceDirectory],
    undefined,
    undefined,
    sharedDirectoryStamps,
  );
  expect(third.get(sourceDirectory)).not.toBe(first.get(sourceDirectory));
});

it('revalidates unchanged sources across refresh and reset without redundant digestFile reads while detecting edits and replacements', async () => {
  const { file, root, session, source } = await fixture();
  const extraSource = file('project', 'src', 'extra.ts');
  writeFileSync(extraSource, 'export const extra = 1;');
  session.observeSources([source, extraSource]);

  const digestSpy = vi.spyOn(fileDigest, 'digestFile');
  try {
    const refreshBatch = session.beginBatch(true);
    session.observeSources([source, extraSource]);
    refreshBatch.discard();
    expect(digestSpy).not.toHaveBeenCalled();

    session.resetForConfigChange();
    session.bindWorkspaceInputs(root);
    session.observeSources([source, extraSource]);
    expect(digestSpy).not.toHaveBeenCalled();

    const saved = lstatSync(extraSource);
    writeFileSync(extraSource, 'export const extra = 2;');
    utimesSync(extraSource, saved.atime, saved.mtime);
    const sameMtimeBatch = session.beginBatch(true);
    session.observeSources([source, extraSource]);
    sameMtimeBatch.discard();
    expect(digestSpy).toHaveBeenCalledWith(extraSource);

    digestSpy.mockClear();
    const replacement = file('project', 'replacement.ts');
    writeFileSync(replacement, 'export const extra = 2;');
    renameSync(replacement, extraSource);
    session.resetForConfigChange();
    session.bindWorkspaceInputs(root);
    session.observeSources([source, extraSource]);
    expect(digestSpy).toHaveBeenCalledWith(extraSource);
    expect(session.matchesOrdinarySource(extraSource)).toBe(true);
  } finally {
    digestSpy.mockRestore();
  }
});

it('anchors batched absent probes, chained symlinks, and dangling links accurately across observeLookups passes', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'limina-lookup-cache-'));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  // Canonicalize the temporary base without resolving the probe's link hops.
  const file = createFixturePathResolver(realpathSync.native(root));
  const realDirectory = file('real-dir');
  const targetDirectory = file('target-dir');
  mkdirSync(realDirectory, { recursive: true });
  mkdirSync(targetDirectory, { recursive: true });
  const linkOne = file('link-one');
  const linkTwo = file('real-dir', 'link-two');
  const danglingLink = file('target-dir', 'dangling-link');
  symlinkSync(realDirectory, linkOne, 'junction');
  symlinkSync(targetDirectory, linkTwo, 'junction');
  symlinkSync(file('nonexistent-destination'), danglingLink);

  const watches = new DirectoryWatches({
    change: vi.fn(),
    lost: vi.fn(),
    unknown: vi.fn(),
  });
  const inputs = new WatchInputs(watches);
  const key = (value: string) => value;
  const absentSiblings = Array.from({ length: 12 }, (_, index) =>
    file('real-dir', `missing-${index}.d.ts`),
  );
  const chainedProbe = file('link-one', 'link-two', 'dangling-link', 'x.ts');
  const deepAbsentProbe = file(
    'link-one',
    'missing-tree',
    'nested',
    'index.d.ts',
  );
  inputs.observeLookups(
    [new Set([...absentSiblings, chainedProbe, deepAbsentProbe])],
    key,
  );

  // Absent siblings anchor on their existing canonical directory.
  expect(inputs.targets(absentSiblings[0]!)).toEqual(
    new Set([absentSiblings[0]!]),
  );
  expect(inputs.targets(absentSiblings[11]!)).toEqual(
    new Set([absentSiblings[11]!]),
  );
  // Deep absent probe through symlink anchors both the symlink and missing root.
  expect(inputs.targets(file('real-dir', 'missing-tree'))).toEqual(
    new Set([deepAbsentProbe]),
  );
  expect(inputs.targets(linkOne)?.has(deepAbsentProbe)).toBe(true);
  // Chained symlink ending in a dangling link anchors every hop and the destination parent.
  expect(inputs.targets(linkOne)?.has(chainedProbe)).toBe(true);
  expect(inputs.targets(linkTwo)?.has(chainedProbe)).toBe(true);
  expect(inputs.targets(danglingLink)?.has(chainedProbe)).toBe(true);
  expect(
    inputs.targets(file('nonexistent-destination'))?.has(chainedProbe),
  ).toBe(true);

  // A file created after the first pass is observed freshly on a subsequent call.
  const laterTarget = file('later-target.ts');
  const laterLink = file('real-dir', 'later-link.ts');
  writeFileSync(laterTarget, 'export const ok = 1;');
  symlinkSync(laterTarget, laterLink);
  inputs.observeLookups([new Set([laterLink])], key);
  expect(inputs.targets(laterLink)?.has(laterLink)).toBe(true);
  expect(inputs.targets(laterTarget)?.has(laterLink)).toBe(true);
});
