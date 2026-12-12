import { realpathSync } from 'node:fs';
import path from 'node:path';
import { createBenchmarkChildEnvironment } from '../cli-benchmark';
import {
  casesFor,
  leafEdit,
  memoryStats,
  runFixtureBenchmark,
} from '../fixture-runner';
import { isInside } from '../walltime-harness';

const ASTRO_PIPELINE = 'astro-pilot';
const repo = path.resolve(import.meta.dirname, '../../../..');
const astroChildNodeOptions = '--max-old-space-size=8192';

function resolvePathKey(environment: NodeJS.ProcessEnv): string {
  return (
    Object.keys(environment).find((key) => key.toLowerCase() === 'path') ??
    'PATH'
  );
}

function canonicalDirectory(directory: string): string {
  const resolved = path.resolve(directory);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function createSanitizedAstroPath(rawPath: string | undefined): string {
  const nodeBinDirectory = canonicalDirectory(path.dirname(process.execPath));
  const parentPackageManagerEntry =
    process.env.npm_execpath ??
    Object.entries(process.env).find(
      ([key]) => key.toLowerCase() === 'npm_execpath',
    )?.[1];
  const parentPackageManagerBin = parentPackageManagerEntry
    ? canonicalDirectory(path.dirname(parentPackageManagerEntry))
    : undefined;
  const repoRoot = canonicalDirectory(repo);

  const filteredEntries = (rawPath ?? '')
    .split(path.delimiter)
    .filter(Boolean)
    .filter((entry) => {
      const canonical = canonicalDirectory(entry);
      if (isInside(repoRoot, canonical)) return false;
      if (
        parentPackageManagerBin !== undefined &&
        parentPackageManagerBin !== nodeBinDirectory &&
        canonical === parentPackageManagerBin
      ) {
        return false;
      }
      return true;
    });

  return filteredEntries.join(path.delimiter);
}

function createAstroChildEnvironment(): NodeJS.ProcessEnv {
  const base = createBenchmarkChildEnvironment();
  const pathKey = resolvePathKey(base);
  const sanitized = Object.fromEntries(
    Object.entries(base).filter(([key]) => {
      const name = key.toLowerCase();
      return (
        name !== 'init_cwd' &&
        name !== 'pnpm_package_name' &&
        !name.startsWith('npm_') &&
        !name.startsWith('pnpm_config_')
      );
    }),
  );
  sanitized[pathKey] = createSanitizedAstroPath(base[pathKey]);
  sanitized.NODE_OPTIONS = astroChildNodeOptions;
  return sanitized;
}

const check = casesFor({
  kind: 'check',
  pipeline: ASTRO_PIPELINE,
  edits: [leafEdit('examples/blog/src/consts.ts')],
  snapshot: { allowWarnings: true, requireAnalysisCache: false },
});

await runFixtureBenchmark(process.env, {
  checkout: 'astro',
  fixtureRef: 'senaoxi/astro@benchmark/limina',
  usage: 'astro -- [--suite check|all]',
  suites: { all: check, check },
  invocation() {
    const environment = createAstroChildEnvironment();
    return {
      basePath: environment[resolvePathKey(environment)],
      diagnosticTimeoutMs: 300_000,
      env: environment,
    };
  },
  metadata: (version) => ({
    ...memoryStats(),
    astroCheckVersion: version('packages/language-tools/astro-check'),
    astroVersion: version('packages/astro'),
    nodeOptions: astroChildNodeOptions,
    pipeline: ASTRO_PIPELINE,
    tscVersion: version('node_modules/typescript'),
  }),
});
