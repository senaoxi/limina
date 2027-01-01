import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';

const packageRoot = fileURLToPath(new URL('../../..', import.meta.url));
const runnersBaseDirectory = path.join(packageRoot, '.smoke', 'test-runners');
const typescriptPeerPath = fileURLToPath(
  new URL('../../cli/typescript-peer.ts', import.meta.url),
);

function isBareExternalSpecifier(id: string): boolean {
  return !(
    id.startsWith('.') ||
    id.startsWith('/') ||
    id.startsWith('#') ||
    id.startsWith('\0') ||
    id.startsWith('file:') ||
    /^[A-Za-z]:[/\\]/u.test(id)
  );
}

export interface BundledTestRunner {
  readonly dir: string;
  readonly entryPath: string;
  readonly entryPaths: Readonly<Record<string, string>>;
  cleanup(): void;
}

function createRunnerDirectory(prefix: string): {
  readonly dir: string;
  cleanup(): void;
} {
  mkdirSync(runnersBaseDirectory, { recursive: true });
  const directory = mkdtempSync(path.join(runnersBaseDirectory, `${prefix}-`));
  let isCleaned = false;
  const cleanup = (): void => {
    if (isCleaned) return;
    rmSync(directory, { recursive: true, force: true });
    isCleaned = true;
    process.off('exit', cleanup);
  };
  process.once('exit', cleanup);
  return { dir: directory, cleanup };
}

export async function bundleLiminaTestEntries(options: {
  readonly entries: Readonly<Record<string, string>>;
  readonly name: string;
  readonly primaryEntry?: string;
  readonly useTypeScriptPeerPlugin?: boolean;
}): Promise<BundledTestRunner> {
  const { dir, cleanup } = createRunnerDirectory(options.name);
  const isUseTypeScriptPeer = options.useTypeScriptPeerPlugin === true;
  const isExternal = (id: string): boolean =>
    !(isUseTypeScriptPeer && id === 'typescript') &&
    isBareExternalSpecifier(id);
  try {
    const bundle = await rolldown({
      cwd: packageRoot,
      external: isExternal,
      input: { ...options.entries },
      platform: 'node',
      preserveEntrySignatures: 'strict',
      ...(options.useTypeScriptPeerPlugin === true && {
        plugins: [
          {
            name: 'test-typescript-peer',
            resolveId(source, _importer, { kind }) {
              return source === 'typescript'
                ? kind === 'import-statement' && typescriptPeerPath
                : null;
            },
          },
        ],
      }),
    });
    try {
      await bundle.write({
        chunkFileNames: 'chunks/[name]-[hash].js',
        dir,
        entryFileNames: '[name].js',
        exports: 'named',
        format: 'esm',
      });
    } finally {
      await bundle.close();
    }
    const entryPaths = Object.fromEntries(
      Object.keys(options.entries).map((key) => [
        key,
        path.join(dir, `${key}.js`),
      ]),
    );
    const primaryKey = options.primaryEntry ?? Object.keys(options.entries)[0]!;
    return {
      cleanup,
      dir,
      entryPath: entryPaths[primaryKey]!,
      entryPaths,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

export async function bundleLiminaTestSource(options: {
  readonly code: string;
  readonly name: string;
}): Promise<BundledTestRunner> {
  const { dir, cleanup } = createRunnerDirectory(`${options.name}-src`);
  const sourcePath = path.join(dir, 'entry.ts');
  writeFileSync(sourcePath, options.code, 'utf8');
  try {
    const bundled = await bundleLiminaTestEntries({
      entries: { runner: sourcePath },
      name: options.name,
      primaryEntry: 'runner',
    });
    cleanup();
    return bundled;
  } catch (error) {
    cleanup();
    throw error;
  }
}

export async function createBundledLiminaCli(
  name = 'cli',
): Promise<BundledTestRunner & { readonly cliPath: string }> {
  const bundled = await bundleLiminaTestEntries({
    entries: {
      'checker-host-process': fileURLToPath(
        new URL('../../typecheck/host-process.ts', import.meta.url),
      ),
      cli: fileURLToPath(new URL('../../cli.ts', import.meta.url)),
      'flow-renderer-process': fileURLToPath(
        new URL('../../flow/renderer-process.ts', import.meta.url),
      ),
    },
    name,
    primaryEntry: 'cli',
    useTypeScriptPeerPlugin: true,
  });
  try {
    const binDirectory = path.join(bundled.dir, 'bin');
    mkdirSync(binDirectory, { recursive: true });
    const cliPath = path.join(binDirectory, 'limina.js');
    copyFileSync(path.join(packageRoot, 'bin/limina.js'), cliPath);
    return { ...bundled, cliPath };
  } catch (error) {
    bundled.cleanup();
    throw error;
  }
}
