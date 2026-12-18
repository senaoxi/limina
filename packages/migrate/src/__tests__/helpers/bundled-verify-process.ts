import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';
import { afterAll, beforeAll, beforeEach, vi } from 'vitest';
import * as processEntry from '../../migration/process-entry';

const packageRoot = fileURLToPath(new URL('../../..', import.meta.url));
const runnersBaseDirectory = path.join(packageRoot, '.smoke', 'test-runners');

const migrateManifest = JSON.parse(
  readFileSync(path.join(packageRoot, 'package.json'), 'utf8'),
) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

const externalPackageNames = new Set(
  [
    ...Object.keys(migrateManifest.dependencies ?? {}),
    ...Object.keys(migrateManifest.devDependencies ?? {}),
    ...Object.keys(migrateManifest.optionalDependencies ?? {}),
    ...Object.keys(migrateManifest.peerDependencies ?? {}),
  ].filter((name) => name !== 'limina' && !name.startsWith('@limina/')),
);

function isExternalSpecifier(id: string): boolean {
  if (id.startsWith('node:')) return true;
  if (
    id.startsWith('.') ||
    id.startsWith('/') ||
    id.startsWith('#') ||
    id.startsWith('\0') ||
    id.startsWith('file:') ||
    /^[A-Za-z]:[/\\]/u.test(id)
  ) {
    return false;
  }
  for (const name of externalPackageNames) {
    if (id === name || id.startsWith(`${name}/`)) return true;
  }
  return false;
}

export interface BundledMigrateEntries {
  readonly cliPath: string;
  readonly verifyProcessPath: string;
  cleanup(): void;
}

export async function bundleMigrateTestEntries(
  prefix = 'migrate',
): Promise<BundledMigrateEntries> {
  mkdirSync(runnersBaseDirectory, { recursive: true });
  const directory = mkdtempSync(path.join(runnersBaseDirectory, `${prefix}-`));
  let isCleaned = false;
  const cleanup = (): void => {
    if (isCleaned) return;
    isCleaned = true;
    rmSync(directory, { recursive: true, force: true });
  };
  process.once('exit', cleanup);

  try {
    const bundle = await rolldown({
      cwd: packageRoot,
      external: isExternalSpecifier,
      input: {
        cli: fileURLToPath(new URL('../../cli.ts', import.meta.url)),
        'flow-renderer-process': fileURLToPath(
          import.meta.resolve('limina/internal/flow/renderer-process'),
        ),
        'migration-verify-process': fileURLToPath(
          new URL('../../migration/verify-process.ts', import.meta.url),
        ),
      },
      platform: 'node',
      preserveEntrySignatures: 'strict',
      resolve: {
        conditionNames: ['development', 'node', 'import', 'default'],
      },
    });
    try {
      await bundle.write({
        chunkFileNames: 'chunks/[name]-[hash].js',
        dir: directory,
        entryFileNames: '[name].js',
        exports: 'named',
        format: 'esm',
      });
    } finally {
      await bundle.close();
    }
    return {
      cleanup,
      cliPath: path.join(directory, 'cli.js'),
      verifyProcessPath: path.join(directory, 'migration-verify-process.js'),
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

export function useBundledVerifyProcess(prefix: string): {
  readonly getCliPath: () => string;
} {
  let bundled: BundledMigrateEntries | undefined;

  beforeAll(async () => {
    bundled = await bundleMigrateTestEntries(prefix);
  });

  beforeEach(() => {
    if (bundled === undefined) return;
    const entryPath = bundled.verifyProcessPath;
    vi.spyOn(processEntry, 'resolveMigrationProcessEntry').mockReturnValue({
      args: [entryPath],
      command: process.execPath,
    });
  });

  afterAll(() => {
    bundled?.cleanup();
    bundled = undefined;
  });

  return {
    getCliPath: () => {
      if (bundled === undefined) {
        throw new Error('Bundled migration CLI has not been initialized.');
      }
      return bundled.cliPath;
    },
  };
}
