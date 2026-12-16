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
  endpoint,
  hasExited,
  newToken,
  readOwner,
  runtimeIdentity,
} from '../daemon/endpoint';
import { acquireCrossProcessWriteLease } from '../utils/mutation/cross-process-lease';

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
  const initial = runtimeIdentity(root);
  writeFileSync(entry, 'exports.version = 22;');
  expect(runtimeIdentity(root)).not.toBe(initial);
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
