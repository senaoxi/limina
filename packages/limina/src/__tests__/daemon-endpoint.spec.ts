import { spawnSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  claimEndpoint,
  clientRuntimeHello,
  endpoint,
  hasExited,
  newToken,
  readOwner,
  runtimeEnvironmentDigest,
} from '../daemon/endpoint';
import { lastExit, recordExit } from '../daemon/exit';
import { DaemonRuntimeMonitor } from '../daemon/runtime-monitor';
import { acquireCrossProcessWriteLease } from '../utils/mutation/cross-process-lease';
import { notifyToolchainResolved } from '../utils/toolchain-observation';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, lstatSync: vi.fn(actual.lstatSync) };
});

const roots: string[] = [];
function fixture() {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-owner-'));
  const root = realpathSync.native(temporary);
  roots.push(root);
  const location = endpoint(root);
  // Lease artifacts and hostile records stay inside the disposable directory.
  return { ...location, file: path.join(root, path.basename(location.file)) };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0))
    rmSync(root, { force: true, recursive: true });
});

it.skipIf(process.platform === 'win32')(
  'rejects a non-private runtime directory before opening an owner',
  () => {
    const { root } = fixture();
    const stat = lstatSync(root);
    stat.mode |= 0o077;
    vi.mocked(lstatSync).mockReturnValueOnce(stat);
    expect(() => endpoint(root, false)).toThrow(
      expect.objectContaining({
        stage: 'read-owner',
        code: 'private-directory',
      }),
    );
  },
);

it('detects a tool implementation replacement with an unchanged manifest', () => {
  const { root } = fixture();
  const compiler = path.join(root, 'node_modules', 'typescript');
  mkdirSync(compiler, { recursive: true });
  writeFileSync(
    path.join(compiler, 'package.json'),
    JSON.stringify({ name: 'typescript', main: 'index.js' }),
  );
  const entry = path.join(compiler, 'index.js');
  writeFileSync(entry, 'exports.version = 1;');
  const monitor = new DaemonRuntimeMonitor(root);
  expect(monitor.checkProcessRuntime()).toBeUndefined();
  writeFileSync(entry, 'exports.version = 22;');
  expect(monitor.checkProcessRuntime()).toBe('toolchain');
});

it('tracks lazy leaf toolchains by deduplicated physical file and leaf symlink retargeting', () => {
  const { root } = fixture();
  const storeV1 = path.join(root, 'store', 'svelte-1');
  const storeV2 = path.join(root, 'store', 'svelte-2');
  mkdirSync(storeV1, { recursive: true });
  mkdirSync(storeV2, { recursive: true });
  writeFileSync(
    path.join(storeV1, 'package.json'),
    JSON.stringify({ name: 'svelte', version: '5.1.0' }),
  );
  writeFileSync(path.join(storeV1, 'index.js'), 'export const v = 1;\n');
  writeFileSync(
    path.join(storeV2, 'package.json'),
    JSON.stringify({ name: 'svelte', version: '5.2.0' }),
  );
  writeFileSync(path.join(storeV2, 'index.js'), 'export const v = 22;\n');

  const leafA = path.join(root, 'packages', 'app-a');
  const leafB = path.join(root, 'packages', 'app-b');
  mkdirSync(path.join(leafA, 'node_modules'), { recursive: true });
  mkdirSync(path.join(leafB, 'node_modules'), { recursive: true });
  symlinkSync(storeV1, path.join(leafA, 'node_modules', 'svelte'), 'junction');
  symlinkSync(storeV1, path.join(leafB, 'node_modules', 'svelte'), 'junction');

  const monitor = new DaemonRuntimeMonitor(root, { observeToolchains: true });
  try {
    notifyToolchainResolved({
      packageNames: ['svelte'],
      resolvedFiles: [path.join(leafA, 'node_modules', 'svelte', 'index.js')],
      scopeDir: leafA,
    });
    notifyToolchainResolved({
      packageNames: ['svelte'],
      resolvedFiles: [path.join(leafB, 'node_modules', 'svelte', 'index.js')],
      scopeDir: leafB,
    });
    expect(monitor.checkProcessRuntime()).toBeUndefined();

    // Retarget only app-a while app-b still points to the untouched v1 physical directory.
    rmSync(path.join(leafA, 'node_modules', 'svelte'), {
      force: true,
      recursive: true,
    });
    symlinkSync(
      storeV2,
      path.join(leafA, 'node_modules', 'svelte'),
      'junction',
    );
    expect(monitor.checkProcessRuntime()).toBe('toolchain');
  } finally {
    monitor.close();
  }
});

it('separates config closure idle invalidation from process-level runtime checks', () => {
  const { root } = fixture();
  const manifestPath = path.join(root, 'package.json');
  const configPath = path.join(root, 'limina.config.mjs');
  const helperPath = path.join(root, 'helper.mjs');
  writeFileSync(manifestPath, JSON.stringify({ name: 'cfg', private: true }));
  writeFileSync(configPath, "import './helper.mjs'; export default {};\n");
  writeFileSync(helperPath, 'export const flag = 1;\n');

  const monitor = new DaemonRuntimeMonitor(root);
  monitor.syncConfigClosure(
    {
      configPath,
      governanceRoot: {
        kind: 'single-package',
        manifest: { name: 'cfg', private: true },
        manifestPath,
        rootDir: root,
      },
    },
    {
      complete: true,
      dependencies: [],
      files: [
        {
          binding: 'b1',
          contentHash: 'h1',
          format: 'module',
          metadata: { kind: 'file' },
          path: configPath,
          role: 'module',
        },
        {
          binding: 'b2',
          contentHash: 'h2',
          format: 'module',
          metadata: { kind: 'file' },
          path: helperPath,
          role: 'module',
        },
      ],
      loader: 'native',
      otherUnknownReasons: [],
      resolutions: [],
    },
  );
  expect(monitor.checkIdle()).toBeUndefined();

  writeFileSync(helperPath, 'export const flag = 222;\n');
  expect(monitor.checkProcessRuntime()).toBeUndefined();
  expect(monitor.checkIdle()).toBe('config');

  monitor.refreshConfigClosure();
  expect(monitor.checkIdle()).toBeUndefined();

  // Lockfiles and foreground-only optional executors (tsgo) are intentionally
  // ignored; toolchain checks track installed packages that run in the daemon.
  writeFileSync(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  mkdirSync(path.join(root, 'node_modules', '@typescript', 'native-preview'), {
    recursive: true,
  });
  expect(monitor.checkProcessRuntime()).toBeUndefined();
  expect(monitor.checkIdle()).toBeUndefined();
});

it('rejects a same-version peer from before batched Knip reads and indexed snapshots', () => {
  const { root } = fixture();
  const environment = process.env;
  try {
    process.env = {};
    const monitor = new DaemonRuntimeMonitor(root);
    const hello = clientRuntimeHello();
    expect(monitor.checkClientHello(hello)).toBeUndefined();
    expect(
      monitor.checkClientHello({
        ...hello,
        // Captured from c2e17276 with an empty environment.
        envDigest:
          '40b7b1ffc7405513ed423bb03ef2f75f5d4d40ead83ede91fc4018e51ec9bc4d',
      }),
    ).toBe('env');
  } finally {
    process.env = environment;
  }
});

it('classifies handshake runtime mismatches, root limina entry changes, and validates persisted exit triggers', () => {
  const location = fixture();
  const monitor = new DaemonRuntimeMonitor(location.root);
  const hello = clientRuntimeHello();
  expect(monitor.checkClientHello(hello)).toBeUndefined();
  expect(
    monitor.checkClientHello({ ...hello, liminaVersion: '0.0.0-other' }),
  ).toBe('toolchain');
  expect(monitor.checkClientHello({ ...hello, nodeVersion: 'v0.0.0' })).toBe(
    'node',
  );
  expect(monitor.checkClientHello({ ...hello, envDigest: 'different' })).toBe(
    'env',
  );

  mkdirSync(path.join(location.root, 'node_modules', 'limina'), {
    recursive: true,
  });
  expect(monitor.checkProcessRuntime()).toBe('toolchain');

  recordExit(location, newToken(), 'incompatible', 'toolchain');
  expect(lastExit(location)).toMatchObject({
    reason: 'incompatible',
    trigger: 'toolchain',
    pid: process.pid,
  });

  recordExit(location, newToken(), 'idle', 'config');
  const idleRecord = lastExit(location);
  expect(idleRecord).toMatchObject({ reason: 'idle', pid: process.pid });
  expect(idleRecord).not.toHaveProperty('trigger');

  writeFileSync(
    `${location.file}.exit`,
    JSON.stringify({
      reason: 'incompatible',
      trigger: 'secret-path',
      pid: process.pid,
      at: Date.now(),
      rss: 1,
    }),
  );
  expect(lastExit(location)).toBeUndefined();
});

it.each([
  'private-invalid-json',
  JSON.stringify({ pid: 0, token: newToken() }),
  JSON.stringify({ pid: 2 ** 32 + 1, token: newToken() }),
  JSON.stringify({ pid: process.pid, token: 'private-invalid-token' }),
  JSON.stringify({ pid: process.pid, token: [newToken()] }),
])('retains an invalid owner without quoting the damaged record', (text) => {
  const location = fixture();
  writeFileSync(location.file, text);
  expect(() => readOwner(location)).toThrow(
    expect.objectContaining({
      stage: 'parse-owner',
      code: 'corrupt-record',
      message: expect.not.stringContaining('private-'),
    }),
  );
  expect(readFileSync(location.file, 'utf8')).toBe(text);
});

it.skipIf(process.platform === 'win32')(
  'rejects a replacement between the owner metadata check and the read',
  () => {
    const location = fixture();
    const uid = process.getuid!();
    const owner = { pid: process.pid, token: newToken() };
    const replacement = { ...owner, token: newToken() };
    writeFileSync(location.file, JSON.stringify(owner));
    const next = `${location.file}.next`;
    writeFileSync(next, JSON.stringify(replacement));
    // Replace the real file while validating the uid of the original inode.
    vi.spyOn(process, 'getuid').mockImplementationOnce(() => {
      renameSync(next, location.file);
      return uid;
    });
    expect(() => readOwner(location)).toThrow(
      expect.objectContaining({ stage: 'read-owner', code: 'corrupt-record' }),
    );
    expect(readOwner(location)).toMatchObject(replacement);
  },
);

it('rejects an owner symlink even when it names a valid record', () => {
  const location = fixture();
  const target = `${location.file}.target`;
  writeFileSync(
    target,
    JSON.stringify({ pid: process.pid, token: newToken() }),
  );
  symlinkSync(target, location.file, 'file');
  expect(() => readOwner(location)).toThrow(
    expect.objectContaining({ stage: 'read-owner', code: 'corrupt-record' }),
  );
});

it('bounds the owner record by bytes before parsing it', () => {
  const location = fixture();
  const owner = { pid: process.pid, token: newToken() };
  const text = JSON.stringify(owner).padEnd(4096);
  writeFileSync(location.file, text);
  expect(readOwner(location)).toMatchObject(owner);
  writeFileSync(location.file, `${text} `);
  expect(() => readOwner(location)).toThrow(
    expect.objectContaining({ stage: 'read-owner', code: 'corrupt-record' }),
  );
});

it('requires positive process exit evidence before claiming an owner', async () => {
  const location = fixture();
  const original = JSON.stringify({ pid: process.pid, token: newToken() });
  writeFileSync(location.file, original);
  const expected = readOwner(location)!.revision;
  const claim = () =>
    claimEndpoint(location, newToken(), expected, Date.now() + 10_000);
  expect(await claim()).toBeUndefined();
  const denied = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('private'), { code: 'EPERM' });
  });
  try {
    expect(() => hasExited(process.pid)).toThrow(
      expect.objectContaining({
        stage: 'probe-owner',
        code: 'permission-denied',
      }),
    );
    await expect(claim()).rejects.toMatchObject({
      stage: 'probe-owner',
      code: 'permission-denied',
    });
  } finally {
    denied.mockRestore();
  }
  expect(readFileSync(location.file, 'utf8')).toBe(original);
});

it.each(['bytes', 'token', 'inode'])(
  'rechecks the recorded %s after contending for ownership',
  async (change) => {
    const location = fixture();
    const dead = spawnSync(process.execPath, ['-e', '']);
    expect(dead.status).toBe(0);
    const initial = { pid: dead.pid, token: newToken() };
    writeFileSync(location.file, JSON.stringify(initial));
    const expected = readOwner(location)!.revision;
    const held = await acquireCrossProcessWriteLease(location.root, {
      leaseName: path.basename(location.file),
    });
    const contender = claimEndpoint(
      location,
      newToken(),
      expected,
      Date.now() + 10_000,
    );
    const contents =
      JSON.stringify(
        change === 'token' ? { ...initial, token: newToken() } : initial,
      ) + (change === 'bytes' ? '\n' : '');
    try {
      if (change === 'inode') {
        writeFileSync(`${location.file}.next`, contents);
        renameSync(`${location.file}.next`, location.file);
      } else writeFileSync(location.file, contents);
    } finally {
      await held.release();
    }
    expect(await contender).toBeUndefined();
    expect(readFileSync(location.file, 'utf8')).toBe(contents);
  },
);

it('retains a replacement record and its exit history when the old service closes late', async () => {
  const location = fixture();
  const release = await claimEndpoint(
    location,
    newToken(),
    undefined,
    Date.now() + 10_000,
  );
  expect(release).toBeDefined();
  await expect(
    acquireCrossProcessWriteLease(location.root, {
      leaseName: path.basename(location.file),
      timeoutMs: 0,
    }),
  ).rejects.toThrow('Timed out');
  writeFileSync(
    location.file,
    JSON.stringify({ pid: process.pid, token: newToken() }),
  );
  writeFileSync(`${location.file}.exit`, 'other');
  const replacement = readOwner(location);
  await release!('stop');
  expect(readOwner(location)).toEqual(replacement);
  expect(readFileSync(`${location.file}.exit`, 'utf8')).toBe('other');
});

it('matches Windows runtime environment digests across SystemRoot casing differences', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const originalSystemRoot = process.env.SystemRoot;
  const originalUpper = process.env.SYSTEMROOT;
  try {
    Object.defineProperty(process, 'platform', {
      configurable: true,
      value: 'win32',
    });
    delete process.env.SystemRoot;
    delete process.env.SYSTEMROOT;
    process.env.SystemRoot = String.raw`C:\Windows`;
    const mixedCase = runtimeEnvironmentDigest();
    delete process.env.SystemRoot;
    process.env.SYSTEMROOT = String.raw`C:\Windows`;
    const upperCase = runtimeEnvironmentDigest();
    expect(upperCase).toBe(mixedCase);
    process.env.SYSTEMROOT = String.raw`D:\Windows`;
    expect(runtimeEnvironmentDigest()).not.toBe(mixedCase);
  } finally {
    delete process.env.SystemRoot;
    delete process.env.SYSTEMROOT;
    if (originalSystemRoot !== undefined)
      process.env.SystemRoot = originalSystemRoot;
    if (originalUpper !== undefined) process.env.SYSTEMROOT = originalUpper;
    if (originalPlatform)
      Object.defineProperty(process, 'platform', originalPlatform);
  }
});
