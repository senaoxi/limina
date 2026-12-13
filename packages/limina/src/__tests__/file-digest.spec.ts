import { createHash } from 'node:crypto';
import fs, {
  linkSync,
  mkdirSync,
  mkdtempSync,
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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnalysisToolObservation } from '../preflight/analysis-cache-tools';
import {
  captureConfigDependencyIdentity,
  getCheckerImplementationFingerprint,
} from '../typecheck/managed/identity';
import { createCheckerTargetId } from '../typecheck/target-types';
import { configFileStamp } from '../utils/config-file-stamp';
import {
  digestAnalysisTool,
  digestFile,
  withCheckFileDigests,
} from '../utils/file-digest';
import { createFixturePathResolver, toPortablePath } from './helpers/path';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-file-digest-'));
  const root = realpathSync.native(temporary);
  roots.push(root);
  return createFixturePathResolver(root);
}

describe('bounded file hashing', () => {
  it.skipIf(process.platform === 'win32')(
    'avoids walking a canonical tool path and detects a newly linked ancestor',
    () => {
      const file = fixture();
      const folder = file('node_modules/typescript');
      const entry = file('node_modules/typescript/index.js');
      mkdirSync(folder, { recursive: true });
      writeFileSync(entry, 'module.exports = {};');
      const tools = new AnalysisToolObservation(file('limina.config.mjs'));
      const stats = vi.spyOn(fs, 'lstatSync');
      syncBuiltinESMExports();
      try {
        tools.assertStable();
        expect(
          stats.mock.calls.some(
            ([name]) => toPortablePath(String(name)) === folder,
          ),
        ).toBe(false);
      } finally {
        stats.mockRestore();
        syncBuiltinESMExports();
      }
      renameSync(folder, file('moved'));
      symlinkSync(file('moved'), folder, 'dir');
      expect(() => tools.assertStable()).toThrow(/tool identity changed/);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'uses a precise tool stamp for analysis and rejects equal-size rewrites with a restored mtime',
    () => {
      const file = fixture();
      const entry = file('node_modules/typescript/index.js');
      mkdirSync(path.dirname(entry), { recursive: true });
      writeFileSync(entry, 'module.exports = 1;');
      utimesSync(entry, 1, 1);
      const canStamp =
        configFileStamp(entry) !== undefined && statSync(entry).dev !== 0;
      const opens = vi.spyOn(fs, 'openSync');
      syncBuiltinESMExports();
      try {
        const capture = () =>
          new AnalysisToolObservation(file('limina.config.mjs'));
        const tools = capture();
        if (canStamp)
          expect(opens.mock.calls.some(([name]) => name === entry)).toBe(false);
        writeFileSync(entry, 'module.exports = 2;');
        utimesSync(entry, 1, 1);
        expect(capture().identity).not.toEqual(tools.identity);
        if (canStamp)
          expect(() => tools.assertStable()).toThrow(/tool identity changed/);
      } finally {
        opens.mockRestore();
        syncBuiltinESMExports();
      }
    },
  );

  it('checks the interpreter entry independently of the running Node executable', async () => {
    const file = fixture();
    const entry = file('checker.js');
    writeFileSync(entry, 'first');
    const before = statSync(entry);
    const fingerprint = () =>
      getCheckerImplementationFingerprint({
        checker: { name: 'tsc' },
        projectRootDir: file(),
        target: {
          args: [entry],
          command: process.execPath,
          configPath: file('tsconfig.json'),
          cwd: file(),
          id: createCheckerTargetId([entry]),
        },
      });
    const opens = vi.spyOn(fs, 'openSync');
    syncBuiltinESMExports();
    try {
      await withCheckFileDigests(async () => {
        const tools = new AnalysisToolObservation();
        const first = fingerprint();
        writeFileSync(entry, 'other');
        utimesSync(entry, before.atime, before.mtime);
        expect(fingerprint()).not.toBe(first);
        tools.assertStable();
      });
      const node = process.execPath;
      const didReadNode = opens.mock.calls.some(
        ([name]) => toPortablePath(String(name)) === toPortablePath(node),
      );
      const stats = statSync(node);
      const canUseStamp =
        process.platform !== 'win32' &&
        configFileStamp(node) !== undefined &&
        toPortablePath(realpathSync.native(node)) === toPortablePath(node) &&
        stats.nlink === 1 &&
        stats.dev !== 0;
      expect(didReadNode).toBe(!canUseStamp);
    } finally {
      opens.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it.each([0, 1, 4095, 4096, 262_143, 262_144, 262_145, 1_048_593])(
    'hashes all %i binary bytes including the final partial read',
    (length) => {
      const file = fixture()('input.bin');
      const bytes = Buffer.from(
        Array.from({ length }, (_, index) => index % 251),
      );
      writeFileSync(file, bytes);
      expect(digestFile(file)).toEqual({
        hash: createHash('sha256').update(bytes).digest('hex'),
        length,
      });
    },
  );

  it('shares a stable tool read only within the originating check', async () => {
    const file = fixture()('command');
    writeFileSync(file, 'original');
    const expected = createHash('sha256').update('original').digest('hex');
    const opens = vi.spyOn(fs, 'openSync');
    syncBuiltinESMExports();
    const reads = () =>
      opens.mock.calls.filter(([name]) => name === file).length;
    try {
      await withCheckFileDigests(async () => {
        expect(digestAnalysisTool(file).hash).toBe(expected);
        await Promise.resolve();
        expect(captureConfigDependencyIdentity(file).hash).toBe(expected);
        expect(reads()).toBe(configFileStamp(file) === undefined ? 2 : 1);
      });
      const before = reads();
      await withCheckFileDigests(async () => {
        expect(captureConfigDependencyIdentity(file).hash).toBe(expected);
        expect(reads()).toBe(before + 1);
        expect(digestAnalysisTool(file).hash).toBe(expected);
        expect(reads()).toBe(before + 2);
      });
    } finally {
      opens.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('checks the opened tool even if a link switches back before use', async () => {
    const file = fixture();
    const link = file('command');
    writeFileSync(file('selected'), 'selected');
    writeFileSync(file('switched'), 'switched');
    symlinkSync(file('selected'), link, 'file');
    const open = fs.openSync;
    const opens = vi
      .spyOn(fs, 'openSync')
      .mockImplementationOnce((target, flags, mode) => {
        rmSync(link);
        symlinkSync(file('switched'), link, 'file');
        try {
          return open(target, flags, mode);
        } finally {
          rmSync(link);
          symlinkSync(file('selected'), link, 'file');
        }
      });
    syncBuiltinESMExports();
    try {
      await withCheckFileDigests(async () => {
        expect(digestAnalysisTool(link).hash).toBe(
          createHash('sha256').update('switched').digest('hex'),
        );
        expect(captureConfigDependencyIdentity(link).targetHash).toBe(
          createHash('sha256').update('selected').digest('hex'),
        );
      });
    } finally {
      opens.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('retains byte-sensitive identities with unchanged size and mtime', () => {
    const file = fixture()('command');
    writeFileSync(file, Buffer.alloc(131_073, 1));
    const before = statSync(file);
    const first = captureConfigDependencyIdentity(file);
    const changed = Buffer.alloc(131_073, 1);
    changed[changed.length - 1] = 2;
    writeFileSync(file, changed);
    utimesSync(file, before.atime, before.mtime);
    const second = captureConfigDependencyIdentity(file);
    expect(second.hash).not.toBe(first.hash);
    expect(second).toEqual({ ...first, hash: second.hash });
    expect(second.length).toBe(changed.length);
  });

  it('retains link identities and rereads a changed symlink target', () => {
    const file = fixture();
    writeFileSync(file('first'), Buffer.alloc(65_537, 1));
    writeFileSync(file('second'), Buffer.alloc(65_537, 2));
    linkSync(file('first'), file('hardlink'));
    expect(captureConfigDependencyIdentity(file('first')).nlink).toBe(2);
    symlinkSync(file('first'), file('link'), 'file');
    const first = captureConfigDependencyIdentity(file('link'));
    expect(first.kind).toBe('symlink');
    expect(first.targetHash).toBe(digestFile(file('first')).hash);
    expect(first.targetLength).toBe(65_537);
    expect(first.targetNlink).toBe(2);
    rmSync(file('link'));
    symlinkSync(file('second'), file('link'), 'file');
    const second = captureConfigDependencyIdentity(file('link'));
    expect(second.canonicalPath).toBe(file('second'));
    expect(second.targetHash).not.toBe(first.targetHash);
    expect(second.targetHash).toBe(digestFile(file('second')).hash);
  });
});
