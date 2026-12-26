import { withRequestSignal } from '#utils/request-signal';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  mkdir,
  readFile,
  rename,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import {
  ArtifactNamespaceContainmentError,
  createLiminaArtifactNamespace,
} from '../domain/artifacts/namespace';
import {
  resolveKnipPackageCacheDirectory,
  withKnipPackageCache,
} from '../source-check/knip/cache-location';
import { withTemporaryDirectory } from './helpers/fixture-files';
import { createFixturePathResolver } from './helpers/path';

function cacheFor(root: string) {
  const file = createFixturePathResolver(root);
  const cache = {
    namespace: createLiminaArtifactNamespace({
      rootDir: file(),
      generation: 0,
    }),
    configPath: file('limina.config.mjs'),
    packageDirectory: file('app'),
    policy: 'reuse' as const,
  };
  return { cache, file, stable: resolveKnipPackageCacheDirectory(cache) };
}

it('orders a concurrent clear after publication while a sibling can still run', async () => {
  await withTemporaryDirectory('limina-knip-writers-', async (root) => {
    const { cache, file, stable } = cacheFor(root);
    const sibling = { ...cache, packageDirectory: file('lib') };
    const started = Promise.withResolvers<void>();
    const siblingDone = Promise.withResolvers<void>();
    const first = withKnipPackageCache(cache, async (work) => {
      await writeFile(path.join(work!, 'entry'), 'app');
      started.resolve();
      await siblingDone.promise;
      expect(await readFile(path.join(work!, 'entry'), 'utf8')).toBe('app');
    });
    await Promise.race([started.promise, first]);
    const cleared = withKnipPackageCache(
      { ...cache, policy: 'clear' },
      async (location) => {
        expect(location).toBeUndefined();
        expect(existsSync(stable)).toBe(false);
        await withKnipPackageCache(cache, async (work) => {
          expect(existsSync(path.join(work!, 'entry'))).toBe(false);
          await writeFile(path.join(work!, 'entry'), 'next');
        });
      },
    );
    try {
      await withKnipPackageCache(sibling, async (work) => {
        await writeFile(path.join(work!, 'entry'), 'lib');
      });
    } finally {
      siblingDone.resolve();
      await Promise.all([first, cleared]);
    }
    expect(await readFile(path.join(stable, 'entry'), 'utf8')).toBe('next');
    const other = resolveKnipPackageCacheDirectory(sibling);
    expect(await readFile(path.join(other, 'entry'), 'utf8')).toBe('lib');
  });
});

it('keeps late writes to an abandoned working directory out of the next publication', async () => {
  await withTemporaryDirectory('limina-knip-exit-', async (root) => {
    const { cache, file, stable } = cacheFor(root);
    const namespace = new URL(
      '../domain/artifacts/namespace.ts',
      import.meta.url,
    );
    const location = new URL(
      '../source-check/knip/cache-location.ts',
      import.meta.url,
    );
    await promisify(execFile)(process.execPath, [
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      `
        import { writeFileSync } from 'node:fs';
        import { createLiminaArtifactNamespace } from ${JSON.stringify(namespace.href)};
        import { withKnipPackageCache } from ${JSON.stringify(location.href)};
        const namespace = createLiminaArtifactNamespace({ rootDir: process.argv[1], generation: 1 });
        await withKnipPackageCache({
          namespace, configPath: process.argv[2], packageDirectory: process.argv[3], policy: 'refresh',
        }, async work => {
          writeFileSync(process.argv[4], work);
          process.exit(0);
        });
      `,
      file(),
      cache.configPath,
      cache.packageDirectory,
      file('abandoned'),
    ]);
    const abandoned = await readFile(file('abandoned'), 'utf8');
    await writeFile(path.join(abandoned, 'entry'), 'partial');
    expect(existsSync(stable)).toBe(false);
    await withKnipPackageCache(cache, async (work) => {
      expect(existsSync(path.join(work!, 'entry'))).toBe(false);
      await writeFile(path.join(work!, 'entry'), 'new');
    });
    await writeFile(path.join(abandoned, 'entry'), 'old');
    expect(await readFile(path.join(stable, 'entry'), 'utf8')).toBe('new');
  });
});

it('does not publish cancelled work or remove a replacement directory', async () => {
  await withTemporaryDirectory('limina-knip-cancel-', async (root) => {
    const { cache, file, stable } = cacheFor(root);
    const controller = new AbortController();
    const reason = new Error('cancel Knip');
    await expect(
      withRequestSignal(controller.signal, () =>
        withKnipPackageCache(cache, async (work) => {
          await writeFile(path.join(work!, 'partial'), 'cancelled');
          controller.abort(reason);
        }),
      ),
    ).rejects.toBe(reason);
    expect(existsSync(stable)).toBe(false);
    let replacement: string;
    await expect(
      withKnipPackageCache(cache, async (work) => {
        await rename(work!, file('moved'));
        await mkdir(work!);
        replacement = path.join(work!, 'other');
        await writeFile(replacement, 'keep');
      }),
    ).rejects.toThrow(ArtifactNamespaceContainmentError);
    expect(await readFile(replacement!, 'utf8')).toBe('keep');
    expect(existsSync(stable)).toBe(false);
  });
});

it('rejects links inside a warm cache before handing files to Knip', async () => {
  await withTemporaryDirectory('limina-knip-link-', async (root) => {
    const { cache, file, stable } = cacheFor(root);
    await mkdir(stable, { recursive: true });
    await mkdir(file('external'));
    await symlink(file('external'), path.join(stable, 'redirect'), 'junction');
    await expect(
      withKnipPackageCache(cache, async () => {
        throw new Error('unsafe cache reached Knip');
      }),
    ).rejects.toThrow(ArtifactNamespaceContainmentError);
  });
});

it('refuses to clear a store if the config root now points outside the leased root', async () => {
  await withTemporaryDirectory('limina-knip-root-', async (root) => {
    const file = createFixturePathResolver(root);
    await mkdir(file('original'));
    await mkdir(file('other'));
    await symlink(file('original'), file('config'), 'junction');
    const { cache, stable } = cacheFor(file('config'));
    await unlink(file('config'));
    await symlink(file('other'), file('config'), 'junction');
    await mkdir(stable, { recursive: true });
    const entry = path.join(stable, 'entry');
    await writeFile(entry, 'other');
    await expect(
      withKnipPackageCache({ ...cache, policy: 'clear' }, async () => {}),
    ).rejects.toThrow(ArtifactNamespaceContainmentError);
    expect(await readFile(entry, 'utf8')).toBe('other');
  });
});
