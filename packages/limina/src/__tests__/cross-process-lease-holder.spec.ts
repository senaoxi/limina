import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toPortablePath } from './helpers/path';

const renameFailure = vi.hoisted(() => ({
  codes: [] as string[],
  afterCollision: undefined as (() => Promise<void>) | undefined,
}));

const readFailure = vi.hoisted(() => ({
  file: undefined as string | undefined,
  code: undefined as string | undefined,
  remaining: 0,
  afterFailure: undefined as (() => Promise<void>) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();

  return {
    ...actual,
    readFile: async (...arguments_: Parameters<typeof actual.readFile>) => {
      if (
        toPortablePath(String(arguments_[0])) === readFailure.file &&
        readFailure.remaining > 0
      ) {
        const code = readFailure.code;
        if (Number.isFinite(readFailure.remaining)) readFailure.remaining -= 1;
        const afterFailure = readFailure.afterFailure;
        readFailure.afterFailure = undefined;
        await afterFailure?.();
        throw Object.assign(new Error(`simulated owner read ${code}`), {
          code,
        });
      }
      return actual.readFile(...arguments_);
    },
    rename: async (...arguments_: Parameters<typeof actual.rename>) => {
      const code = renameFailure.codes.shift();
      if (code !== undefined) {
        throw Object.assign(new Error(`simulated rename ${code}`), { code });
      }
      try {
        return await actual.rename(...arguments_);
      } catch (error) {
        const afterCollision = renameFailure.afterCollision;
        renameFailure.afterCollision = undefined;
        await afterCollision?.();
        throw error;
      }
    },
  };
});

const temporaryDirectories: string[] = [];

async function createFixture() {
  const rootPath = await mkdtemp(path.join(tmpdir(), 'limina-lease-holder-'));
  temporaryDirectories.push(rootPath);
  const owner = {
    hostname: 'test-host',
    pid: process.pid,
    startedAt: '2026-07-31T00:00:00.000Z',
    token: 'test-owner-token',
  };
  return {
    holderPath: path.join(rootPath, 'writer'),
    owner,
    rootPath,
  };
}

afterEach(async () => {
  renameFailure.codes.length = 0;
  renameFailure.afterCollision = undefined;
  readFailure.file = undefined;
  readFailure.code = undefined;
  readFailure.remaining = 0;
  readFailure.afterFailure = undefined;
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe('cross-process lease holder publication', () => {
  it.each(['EEXIST', 'ENOTEMPTY'])(
    'retries a definite %s collision even after the holder has exited',
    async (code) => {
      const fixture = await createFixture();
      const { isPublishHolder: publishHolder, releaseOwnedHolder } =
        await import('../utils/mutation/cross-process-lease-holder');
      renameFailure.codes.push(code);

      await expect(publishHolder(fixture)).resolves.toBe(false);
      await expect(
        access(
          path.join(fixture.rootPath, `.candidate-${fixture.owner.token}`),
        ),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(publishHolder(fixture)).resolves.toBe(true);
      await releaseOwnedHolder(fixture.holderPath, fixture.owner);
    },
  );

  it('acquires after a real rename collision when the holder releases before inspection', async () => {
    const fixture = await createFixture();
    const { isPublishHolder: publishHolder, releaseOwnedHolder } = await import(
      '../utils/mutation/cross-process-lease-holder'
    );
    const competingOwner = { ...fixture.owner, token: 'competing-owner' };
    await publishHolder({ ...fixture, owner: competingOwner });
    renameFailure.afterCollision = () =>
      releaseOwnedHolder(fixture.holderPath, competingOwner);

    const isPublished = await publishHolder(fixture);
    expect(renameFailure.afterCollision).toBeUndefined();
    if (!isPublished) await expect(publishHolder(fixture)).resolves.toBe(true);
    await releaseOwnedHolder(fixture.holderPath, fixture.owner);
  });

  it.each(['EACCES', 'EBUSY', 'EPERM'])(
    'treats a Windows-style %s rename failure as contention when the holder exists',
    async (code) => {
      const fixture = await createFixture();
      const { isPublishHolder: publishHolder, releaseOwnedHolder } =
        await import('../utils/mutation/cross-process-lease-holder');
      await mkdir(fixture.holderPath);
      await writeFile(
        path.join(fixture.holderPath, 'owner.json'),
        `${JSON.stringify(fixture.owner)}\n`,
      );
      renameFailure.codes.push(code);

      await expect(publishHolder(fixture)).resolves.toBe(false);
      await expect(
        access(
          path.join(fixture.rootPath, `.candidate-${fixture.owner.token}`),
        ),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(
        releaseOwnedHolder(fixture.holderPath, fixture.owner),
      ).resolves.toBeUndefined();
    },
  );

  it.each(['EACCES', 'EBUSY', 'EPERM'])(
    'publishes after a transient %s when the competing holder is gone',
    async (code) => {
      const fixture = await createFixture();
      const { isPublishHolder: publishHolder, releaseOwnedHolder } =
        await import('../utils/mutation/cross-process-lease-holder');
      renameFailure.codes.push(code);

      await expect(publishHolder(fixture)).resolves.toBe(true);
      await releaseOwnedHolder(fixture.holderPath, fixture.owner);
    },
  );

  it('preserves persistent permission errors without leaving a candidate', async () => {
    const fixture = await createFixture();
    const { isPublishHolder: publishHolder } = await import(
      '../utils/mutation/cross-process-lease-holder'
    );
    renameFailure.codes.push('EPERM', 'EPERM');

    await expect(publishHolder(fixture)).rejects.toMatchObject({
      code: 'EPERM',
    });
    expect(await readdir(fixture.rootPath)).toEqual([]);
  });

  it('leaves an empty slot for the normal reclamation path', async () => {
    const fixture = await createFixture();
    const { isPublishHolder: publishHolder } = await import(
      '../utils/mutation/cross-process-lease-holder'
    );
    await mkdir(fixture.holderPath);
    renameFailure.codes.push('EPERM');

    await expect(publishHolder(fixture)).resolves.toBe(false);
    expect(await readdir(fixture.holderPath)).toEqual([]);
  });

  it('preserves a non-retryable rename failure', async () => {
    const fixture = await createFixture();
    const { isPublishHolder: publishHolder } = await import(
      '../utils/mutation/cross-process-lease-holder'
    );
    renameFailure.codes.push('EINVAL');

    await expect(publishHolder(fixture)).rejects.toMatchObject({
      code: 'EINVAL',
    });
    await expect(
      access(path.join(fixture.rootPath, `.candidate-${fixture.owner.token}`)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('cross-process lease owner reads', () => {
  it.each(['EACCES', 'EBUSY', 'EPERM'])(
    'validates the owner and releases after a transient %s read failure',
    async (code) => {
      const fixture = await createFixture();
      const { isPublishHolder, releaseOwnedHolder } = await import(
        '../utils/mutation/cross-process-lease-holder'
      );
      await isPublishHolder(fixture);
      readFailure.file = toPortablePath(
        path.join(fixture.holderPath, 'owner-test-owner-token.json'),
      );
      readFailure.code = code;
      readFailure.remaining = 1;

      await expect(
        releaseOwnedHolder(fixture.holderPath, fixture.owner),
      ).resolves.toBeUndefined();
      expect(readFailure.remaining).toBe(0);
      await expect(access(fixture.holderPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );

  it.each(['EACCES', 'EBUSY', 'EPERM'])(
    'preserves the owner and rejects a persistent %s read failure',
    async (code) => {
      const fixture = await createFixture();
      const { isPublishHolder, releaseOwnedHolder } = await import(
        '../utils/mutation/cross-process-lease-holder'
      );
      await isPublishHolder(fixture);
      const file = path.join(fixture.holderPath, 'owner-test-owner-token.json');
      readFailure.file = toPortablePath(file);
      readFailure.code = code;
      readFailure.remaining = Infinity;

      await expect(
        releaseOwnedHolder(fixture.holderPath, fixture.owner),
      ).rejects.toThrow('owner is corrupt');
      readFailure.remaining = 0;
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(fixture.owner);
      await releaseOwnedHolder(fixture.holderPath, fixture.owner);
    },
  );

  it('rejects malformed owner bytes after a transient access failure', async () => {
    const fixture = await createFixture();
    const { isPublishHolder, isRemoveDeadHolder } = await import(
      '../utils/mutation/cross-process-lease-holder'
    );
    await isPublishHolder(fixture);
    const file = path.join(fixture.holderPath, 'owner-test-owner-token.json');
    await writeFile(file, '{');
    readFailure.file = toPortablePath(file);
    readFailure.code = 'EPERM';
    readFailure.remaining = 1;

    await expect(isRemoveDeadHolder(fixture.holderPath)).rejects.toThrow(
      'owner is corrupt',
    );
    expect(await readFile(file, 'utf8')).toBe('{');
  });

  it.each([false, true])(
    'does not remove a successor when the holder exits during a failed read (replacement=%s)',
    async (replacement) => {
      const fixture = await createFixture();
      const { isPublishHolder, isRemoveDeadHolder, releaseOwnedHolder } =
        await import('../utils/mutation/cross-process-lease-holder');
      await isPublishHolder(fixture);
      const next = { ...fixture.owner, token: 'next-owner' };
      readFailure.file = toPortablePath(
        path.join(fixture.holderPath, 'owner-test-owner-token.json'),
      );
      readFailure.code = 'EPERM';
      readFailure.remaining = 1;
      readFailure.afterFailure = async () => {
        await releaseOwnedHolder(fixture.holderPath, fixture.owner);
        if (replacement) await isPublishHolder({ ...fixture, owner: next });
      };

      await expect(isRemoveDeadHolder(fixture.holderPath)).resolves.toBe(
        !replacement,
      );
      if (replacement) {
        expect(await readdir(fixture.holderPath)).toEqual([
          'owner-next-owner.json',
        ]);
        await releaseOwnedHolder(fixture.holderPath, next);
      } else {
        await expect(access(fixture.holderPath)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      }
    },
  );

  it('does not retry an unrelated owner read error', async () => {
    const fixture = await createFixture();
    const { isPublishHolder, releaseOwnedHolder } = await import(
      '../utils/mutation/cross-process-lease-holder'
    );
    await isPublishHolder(fixture);
    const file = path.join(fixture.holderPath, 'owner-test-owner-token.json');
    readFailure.file = toPortablePath(file);
    readFailure.code = 'EIO';
    readFailure.remaining = 1;

    await expect(
      releaseOwnedHolder(fixture.holderPath, fixture.owner),
    ).rejects.toThrow('owner is corrupt');
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(fixture.owner);
    await releaseOwnedHolder(fixture.holderPath, fixture.owner);
  });
});
