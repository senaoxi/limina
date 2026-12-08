import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { copyOutputDeclarationInputs } from '../typecheck/output/copy';
import { createOutputDeclarationCopyPlan } from '../typecheck/output/plan';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

const fault = vi.hoisted(() => ({
  kind: '',
  target: '',
  directory: '',
  syncDescriptor: -1,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    fsync: (...[descriptor, done]: Parameters<typeof actual.fsync>) => {
      if (descriptor !== fault.syncDescriptor) {
        actual.fsync(descriptor, done);
        return;
      }
      fault.syncDescriptor = -1;
      if (fault.kind === 'replacement') {
        actual.renameSync(fault.target, `${fault.target}.original`);
        actual.writeFileSync(fault.target, 'user replacement');
      }
      done(new Error(`injected ${fault.kind} failure`));
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    mkdir: async (...arguments_: Parameters<typeof actual.mkdir>) => {
      if (
        fault.kind === 'directory' &&
        String(arguments_[0]) === fault.directory
      ) {
        throw new Error('injected directory failure');
      }
      return actual.mkdir(...arguments_);
    },
    open: async (...arguments_: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...arguments_);
      if (arguments_[1] !== 'wx+' || String(arguments_[0]) !== fault.target)
        return handle;
      const write = handle.writeFile.bind(handle);
      switch (fault.kind) {
        case 'partial': {
          handle.writeFile = async () => {
            await write('export');
            throw new Error('injected partial failure');
          };

          break;
        }
        case 'readback': {
          handle.read = async () => {
            throw new Error('injected readback failure');
          };

          break;
        }
        case 'sync':
        case 'replacement': {
          fault.syncDescriptor = handle.fd;
          break;
        }
        // No default
      }
      return handle;
    },
  };
});

it.each(['partial', 'sync', 'readback', 'directory'])(
  'rolls back transaction-owned paths after %s failure and permits retry',
  async (kind) => {
    const fixture = await createSemanticRepairFixture({
      'package.json': '{}',
      'src/nested/deeper/env.d.ts': 'export declare const value: number;\n',
      'dist/user.txt': 'keep',
    });
    const plan = createOutputDeclarationCopyPlan({
      fileNames: [fixture.path('src/nested/deeper/env.d.ts')],
      outDir: fixture.path('dist'),
      rootDir: fixture.path('src'),
      projectRootDir: fixture.root,
    });
    fault.kind = kind;
    fault.target = fixture.path('dist/nested/deeper/env.d.ts');
    fault.directory = fixture.path('dist/nested/deeper');
    try {
      await expect(
        copyOutputDeclarationInputs(plan, { projectRootDir: fixture.root }),
      ).rejects.toThrow(`injected ${kind}`);
      expect(existsSync(fault.target)).toBe(false);
      expect(existsSync(fixture.path('dist/nested'))).toBe(false);
      expect(await readFile(fixture.path('dist/user.txt'), 'utf8')).toBe(
        'keep',
      );
      fault.kind = '';
      await copyOutputDeclarationInputs(plan, { projectRootDir: fixture.root });
      expect(await readFile(fault.target, 'utf8')).toBe(
        'export declare const value: number;\n',
      );
    } finally {
      fault.kind = '';
      await fixture.cleanup();
    }
  },
);

it('preserves a replacement file when an unverified publication fails', async () => {
  const fixture = await createSemanticRepairFixture({
    'package.json': '{}',
    'src/env.d.ts': 'export declare const value: number;',
  });
  await mkdir(fixture.path('dist'));
  await writeFile(fixture.path('dist/user.txt'), 'keep');
  const plan = createOutputDeclarationCopyPlan({
    fileNames: [fixture.path('src/env.d.ts')],
    outDir: fixture.path('dist'),
    rootDir: fixture.path('src'),
    projectRootDir: fixture.root,
  });
  fault.kind = 'replacement';
  fault.target = fixture.path('dist/env.d.ts');
  try {
    await expect(
      copyOutputDeclarationInputs(plan, { projectRootDir: fixture.root }),
    ).rejects.toBeInstanceOf(AggregateError);
    expect(await readFile(fault.target, 'utf8')).toBe('user replacement');
  } finally {
    fault.kind = '';
    await fixture.cleanup();
  }
});
