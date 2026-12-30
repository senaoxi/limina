import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import {
  createExplicitMutationAuthority,
  createMechanicalExactMutationAuthority,
  preflightMutationBoundary,
  recheckMutationBoundary,
} from '../utils/mutation-boundary';
import { toPortablePath } from './helpers/path';

const filesystem = vi.hoisted(() => ({
  beforeOpen: undefined as ((filePath: string) => Promise<void>) | undefined,
  inodes: new Map<string, bigint>(),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: async (...arguments_: Parameters<typeof actual.lstat>) => {
      const stats = await actual.lstat(...arguments_);
      const ino = filesystem.inodes.get(toPortablePath(String(arguments_[0])));
      if (ino !== undefined) {
        stats.ino = typeof stats.ino === 'bigint' ? ino : Number(ino);
      }
      return stats;
    },
    open: async (...arguments_: Parameters<typeof actual.open>) => {
      await filesystem.beforeOpen?.(String(arguments_[0]));
      return actual.open(...arguments_);
    },
  };
});

async function createFixture(): Promise<{
  cleanup: () => Promise<void>;
  path: (...segments: string[]) => string;
  rootDir: string;
}> {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), 'limina-mutation-boundary-'),
  );
  const rootDirectory = await realpath(temporaryDirectory);
  return {
    cleanup: () => rm(rootDirectory, { force: true, recursive: true }),
    path: (...segments) => path.join(rootDirectory, ...segments),
    rootDir: rootDirectory,
  };
}

describe('mutation boundary', () => {
  it('allows an explicitly trusted symlink alias while rejecting links below it', async () => {
    const fixture = await createFixture();
    await mkdir(fixture.path('physical'), { recursive: true });
    await symlink(fixture.path('physical'), fixture.path('logical'));
    const authority = await createExplicitMutationAuthority({
      logicalMutationRoot: fixture.path('logical/dist'),
      scope: 'directory',
      trustedBasePath: fixture.path('logical'),
    });

    try {
      await expect(
        preflightMutationBoundary([
          {
            authority,
            kind: 'directory',
            path: fixture.path('logical/dist'),
            recursive: true,
          },
        ]),
      ).resolves.toBeDefined();

      await mkdir(fixture.path('external'), { recursive: true });
      await symlink(fixture.path('external'), fixture.path('physical/dist'));
      await expect(
        preflightMutationBoundary([
          {
            authority,
            kind: 'directory',
            path: fixture.path('logical/dist'),
            recursive: true,
          },
        ]),
      ).rejects.toThrow('symbolic link or junction');
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects nested links during a recursive directory preflight', async () => {
    const fixture = await createFixture();
    const markerPath = fixture.path('external/marker.txt');
    await mkdir(fixture.path('out/nested'), { recursive: true });
    await mkdir(fixture.path('external'), { recursive: true });
    await writeFile(markerPath, 'marker bytes\n');
    await symlink(fixture.path('external'), fixture.path('out/nested/link'));
    const authority = await createExplicitMutationAuthority({
      logicalMutationRoot: fixture.path('out'),
      scope: 'directory',
      trustedBasePath: fixture.rootDir,
    });

    try {
      await expect(
        preflightMutationBoundary([
          {
            authority,
            kind: 'directory',
            path: fixture.path('out'),
            recursive: true,
          },
        ]),
      ).rejects.toThrow('symbolic link or junction');
      await expect(readFile(markerPath, 'utf8')).resolves.toBe(
        'marker bytes\n',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('waits for an in-flight file read before reporting a sibling error', async () => {
    const fixture = await createFixture();
    const directory = fixture.path('out');
    const readable = fixture.path('out', 'readable.d.ts');
    const denied = fixture.path('out', 'denied.d.ts');
    const reading = Promise.withResolvers<void>();
    const finishReading = Promise.withResolvers<void>();
    const failed = Promise.withResolvers<void>();
    const error = Object.assign(new Error('Cannot open output file'), {
      code: 'EACCES',
    });

    try {
      await mkdir(directory);
      await writeFile(readable, 'export {};');
      await writeFile(denied, 'export {};');
      const authority = await createExplicitMutationAuthority({
        logicalMutationRoot: directory,
        scope: 'directory',
        trustedBasePath: fixture.rootDir,
      });
      filesystem.beforeOpen = async (filePath) => {
        const portablePath = toPortablePath(filePath);
        if (portablePath === toPortablePath(readable)) {
          reading.resolve();
          await finishReading.promise;
          return;
        }
        if (portablePath !== toPortablePath(denied)) return;
        await reading.promise;
        failed.resolve();
        throw error;
      };
      const settled = (async () => {
        try {
          await preflightMutationBoundary([
            { authority, kind: 'directory', path: directory, recursive: true },
          ]);
        } catch (error_) {
          return error_;
        }
        return 'accepted';
      })();

      try {
        await failed.promise;
        await expect(
          Promise.race([settled, setImmediate('pending')]),
        ).resolves.toBe('pending');
      } finally {
        finishReading.resolve();
        await settled;
      }
      expect(await settled).toBe(error);
    } finally {
      filesystem.beforeOpen = undefined;
      await fixture.cleanup();
    }
  });

  it('drains concurrent direct file targets before reporting a sibling error', async () => {
    const fixture = await createFixture();
    const directory = fixture.path('out');
    const readable = fixture.path('out', 'a-readable.d.ts');
    const denied = fixture.path('out', 'b-denied.d.ts');
    const reading = Promise.withResolvers<void>();
    const finishReading = Promise.withResolvers<void>();
    const failed = Promise.withResolvers<void>();
    const error = Object.assign(new Error('Cannot open sibling target'), {
      code: 'EACCES',
    });

    try {
      await mkdir(directory);
      await writeFile(readable, 'export {};');
      await writeFile(denied, 'export {};');
      const authority = await createExplicitMutationAuthority({
        logicalMutationRoot: directory,
        scope: 'directory',
        trustedBasePath: fixture.rootDir,
      });
      filesystem.beforeOpen = async (filePath) => {
        const portablePath = toPortablePath(filePath);
        if (portablePath === toPortablePath(readable)) {
          reading.resolve();
          await finishReading.promise;
          return;
        }
        if (portablePath !== toPortablePath(denied)) return;
        await reading.promise;
        failed.resolve();
        throw error;
      };
      const settled = (async () => {
        try {
          await preflightMutationBoundary([
            { authority, kind: 'file', path: readable },
            { authority, kind: 'file', path: denied },
          ]);
        } catch (error_) {
          return error_;
        }
        return 'accepted';
      })();

      try {
        await failed.promise;
        await expect(
          Promise.race([settled, setImmediate('pending')]),
        ).resolves.toBe('pending');
      } finally {
        finishReading.resolve();
        await settled;
      }
      expect(await settled).toBe(error);
    } finally {
      filesystem.beforeOpen = undefined;
      await fixture.cleanup();
    }
  });
});

describe('mutation boundary file identity', () => {
  it('rejects a directory inode change that rounds to the same number', async () => {
    const fixture = await createFixture();
    const directory = toPortablePath(fixture.path('out'));
    const inode = 2n ** 53n;
    try {
      await mkdir(directory);
      const authority = await createExplicitMutationAuthority({
        logicalMutationRoot: directory,
        scope: 'directory',
        trustedBasePath: fixture.rootDir,
      });
      filesystem.inodes.set(directory, inode);
      const snapshot = await preflightMutationBoundary([
        { authority, kind: 'directory', path: directory },
      ]);
      await expect(recheckMutationBoundary(snapshot)).resolves.toBeUndefined();

      filesystem.inodes.set(directory, inode + 1n);
      await expect(recheckMutationBoundary(snapshot)).rejects.toThrow(
        'drifted after preflight',
      );
    } finally {
      filesystem.inodes.delete(directory);
      await fixture.cleanup();
    }
  });

  it('rejects an equal-content replacement between inspecting and opening a directory entry', async () => {
    const fixture = await createFixture();
    const directory = fixture.path('out');
    const target = fixture.path('out', 'index.d.ts');
    const replacement = fixture.path('replacement.d.ts');
    try {
      await mkdir(directory);
      await writeFile(target, 'export {};');
      await writeFile(replacement, 'export {};');
      const authority = await createExplicitMutationAuthority({
        logicalMutationRoot: directory,
        scope: 'directory',
        trustedBasePath: fixture.rootDir,
      });
      filesystem.beforeOpen = async (filePath) => {
        if (toPortablePath(filePath) !== toPortablePath(target)) return;
        filesystem.beforeOpen = undefined;
        await rename(replacement, target);
      };

      await expect(
        preflightMutationBoundary([
          { authority, kind: 'directory', path: directory, recursive: true },
        ]),
      ).rejects.toThrow('Regular file identity drifted while it was inspected');
    } finally {
      filesystem.beforeOpen = undefined;
      await fixture.cleanup();
    }
  });

  it('rejects a final file symlink before mutation', async () => {
    const fixture = await createFixture();
    const markerPath = fixture.path('external-marker.txt');
    const targetPath = fixture.path('out/index.d.ts');
    await mkdir(path.dirname(targetPath), { recursive: true });
    await writeFile(markerPath, 'marker bytes\n');
    await symlink(markerPath, targetPath);
    const authority = await createExplicitMutationAuthority({
      logicalMutationRoot: fixture.path('out'),
      scope: 'directory',
      trustedBasePath: fixture.rootDir,
    });

    try {
      await expect(
        preflightMutationBoundary([
          { authority, kind: 'file', path: targetPath },
        ]),
      ).rejects.toThrow('symbolic link or junction');
      await expect(readFile(markerPath, 'utf8')).resolves.toBe(
        'marker bytes\n',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not treat a trusted directory nlink change as identity drift', async () => {
    const fixture = await createFixture();
    const targetPath = fixture.path('missing.txt');
    const authority = await createExplicitMutationAuthority({
      logicalMutationRoot: targetPath,
      scope: 'file',
      trustedBasePath: fixture.rootDir,
    });
    const snapshot = await preflightMutationBoundary([
      { authority, kind: 'file', path: targetPath },
    ]);

    try {
      await mkdir(fixture.path('transaction-created-directory'));
      await expect(recheckMutationBoundary(snapshot)).resolves.toBeUndefined();
      await rm(fixture.path('transaction-created-directory'), {
        recursive: true,
      });
      await expect(recheckMutationBoundary(snapshot)).resolves.toBeUndefined();
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps regular-file nlink in the stable identity', async () => {
    const fixture = await createFixture();
    const targetPath = fixture.path('target.txt');
    const hardlinkPath = fixture.path('target-hardlink.txt');
    await writeFile(targetPath, 'owned bytes\n');
    const authority = await createExplicitMutationAuthority({
      logicalMutationRoot: targetPath,
      scope: 'file',
      trustedBasePath: fixture.rootDir,
    });
    const snapshot = await preflightMutationBoundary([
      { authority, kind: 'file', path: targetPath },
    ]);

    try {
      await link(targetPath, hardlinkPath);
      await expect(recheckMutationBoundary(snapshot)).rejects.toThrow(
        'drifted after preflight',
      );
      await unlink(hardlinkPath);
    } finally {
      await fixture.cleanup();
    }
  });

  it('detects content drift and symlink replacement across a multi-file batch', async () => {
    const fixture = await createFixture();
    const outputDirectory = fixture.path('out');
    const externalMarker = fixture.path('external-marker.txt');
    await mkdir(outputDirectory, { recursive: true });
    await writeFile(externalMarker, 'external\n');
    const authority = await createExplicitMutationAuthority({
      logicalMutationRoot: outputDirectory,
      scope: 'directory',
      trustedBasePath: fixture.rootDir,
    });
    const filePaths: string[] = [];
    for (let index = 0; index < 40; index += 1) {
      const filePath = fixture.path('out', `entry-${index}.d.ts`);
      await writeFile(filePath, `export declare const v${index}: number;\n`);
      filePaths.push(filePath);
    }
    const targets = filePaths.map((filePath) => ({
      authority,
      kind: 'file' as const,
      path: filePath,
    }));

    try {
      const snapshot = await preflightMutationBoundary(targets);
      await expect(recheckMutationBoundary(snapshot)).resolves.toBeUndefined();

      await writeFile(filePaths[25]!, 'export declare const v25: string;\n');
      await expect(recheckMutationBoundary(snapshot)).rejects.toThrow(
        'drifted after preflight',
      );

      await unlink(filePaths[12]!);
      await symlink(externalMarker, filePaths[12]!);
      await expect(preflightMutationBoundary(targets)).rejects.toThrow(
        'symbolic link or junction',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('captures disjoint and nested recursive directories concurrently while authenticating every authority', async () => {
    const fixture = await createFixture();
    const outA = fixture.path('out/pkg-a');
    const outANested = fixture.path('out/pkg-a/nested');
    const outB = fixture.path('out/pkg-b');
    await mkdir(outANested, { recursive: true });
    await mkdir(outB, { recursive: true });
    await writeFile(path.join(outA, 'index.d.ts'), 'export const a = 1;\n');
    await writeFile(
      path.join(outANested, 'sub.d.ts'),
      'export const sub = 1;\n',
    );
    await writeFile(path.join(outB, 'index.d.ts'), 'export const b = 1;\n');

    const authA = await createExplicitMutationAuthority({
      logicalMutationRoot: outA,
      scope: 'directory',
      trustedBasePath: fixture.rootDir,
    });
    const authANested = await createExplicitMutationAuthority({
      logicalMutationRoot: outANested,
      scope: 'directory',
      trustedBasePath: fixture.rootDir,
    });
    const authB = await createExplicitMutationAuthority({
      logicalMutationRoot: outB,
      scope: 'directory',
      trustedBasePath: fixture.rootDir,
    });

    try {
      const snapshot = await preflightMutationBoundary([
        { authority: authA, kind: 'directory', path: outA, recursive: true },
        {
          authority: authANested,
          kind: 'directory',
          path: outANested,
          recursive: true,
        },
        { authority: authB, kind: 'directory', path: outB, recursive: true },
      ]);
      await expect(recheckMutationBoundary(snapshot)).resolves.toBeUndefined();

      // A forged authority sharing the same trusted base must still be rejected.
      const forged = { ...authB };
      await expect(
        preflightMutationBoundary([
          { authority: authA, kind: 'directory', path: outA, recursive: true },
          { authority: forged, kind: 'directory', path: outB, recursive: true },
        ]),
      ).rejects.toThrow('Unauthenticated filesystem mutation authority');

      // Modifying a file inside a nested recursive directory must trigger drift.
      await writeFile(
        path.join(outANested, 'sub.d.ts'),
        'export const sub = 2;\n',
      );
      await expect(recheckMutationBoundary(snapshot)).rejects.toThrow(
        'drifted after preflight',
      );
    } finally {
      await fixture.cleanup();
    }
  });
});

describe('mutation boundary mechanical anchors', () => {
  it('does not promote a mechanically discovered parent symlink to an anchor', async () => {
    const fixture = await createFixture();
    await mkdir(fixture.path('external'), { recursive: true });
    await symlink(fixture.path('external'), fixture.path('artifacts'));

    try {
      await expect(
        createMechanicalExactMutationAuthority({
          logicalMutationRoot: fixture.path('artifacts/pkg'),
          scope: 'directory',
        }),
      ).rejects.toThrow('symbolic link or junction');
    } finally {
      await fixture.cleanup();
    }
  });

  it.skipIf(process.platform !== 'win32')(
    'rejects a descendant Windows junction',
    async () => {
      const fixture = await createFixture();
      await mkdir(fixture.path('out'), { recursive: true });
      await mkdir(fixture.path('external'), { recursive: true });
      await symlink(
        fixture.path('external'),
        fixture.path('out/junction'),
        'junction',
      );
      const authority = await createExplicitMutationAuthority({
        logicalMutationRoot: fixture.path('out'),
        scope: 'directory',
        trustedBasePath: fixture.rootDir,
      });

      try {
        await expect(
          preflightMutationBoundary([
            {
              authority,
              kind: 'directory',
              path: fixture.path('out'),
              recursive: true,
            },
          ]),
        ).rejects.toThrow('symbolic link or junction');
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('produces identical snapshots for duplicate and nested recursive targets under one authority without re-walking', async () => {
    const fixture = await createFixture();
    const outDirectory = fixture.path('out');
    const nestedDirectory = fixture.path('out', 'nested');
    const fileA = fixture.path('out', 'a.d.ts');
    const fileB = fixture.path('out', 'nested', 'b.d.ts');
    await mkdir(nestedDirectory, { recursive: true });
    await writeFile(fileA, 'export declare const a: 1;\n');
    await writeFile(fileB, 'export declare const b: 2;\n');
    const authority = await createExplicitMutationAuthority({
      logicalMutationRoot: outDirectory,
      scope: 'directory',
      trustedBasePath: fixture.rootDir,
    });
    const otherAuthority = await createExplicitMutationAuthority({
      logicalMutationRoot: nestedDirectory,
      scope: 'directory',
      trustedBasePath: fixture.rootDir,
    });
    try {
      const single = await preflightMutationBoundary([
        { authority, kind: 'directory', path: outDirectory, recursive: true },
      ]);
      const duplicated = await preflightMutationBoundary([
        { authority, kind: 'directory', path: outDirectory, recursive: true },
        { authority, kind: 'directory', path: outDirectory, recursive: true },
        {
          authority,
          kind: 'directory',
          path: nestedDirectory,
          recursive: true,
        },
        { authority, kind: 'file', path: fileA },
        { authority, kind: 'file', path: fileB },
      ]);
      expect(duplicated.entries).toEqual(single.entries);
      expect(duplicated.fingerprint).toBe(single.fingerprint);

      // A nested target with a distinct authority still records both authorities.
      const mixed = await preflightMutationBoundary([
        { authority, kind: 'directory', path: outDirectory, recursive: true },
        {
          authority: otherAuthority,
          kind: 'directory',
          path: nestedDirectory,
          recursive: true,
        },
      ]);
      expect(mixed.authorityFingerprints).toHaveLength(2);
      expect(mixed.entries).toEqual(single.entries);
    } finally {
      await fixture.cleanup();
    }
  });
});
