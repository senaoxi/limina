import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const renameFailure = vi.hoisted(() => ({
  codes: [] as string[],
  afterCollision: undefined as (() => Promise<void>) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();

  return {
    ...actual,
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
