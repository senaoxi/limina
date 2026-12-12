import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { AnalysisProfile } from '../src/application/analysis/observability';

// Both arms use the candidate's drivers and fixture tools. Only the measured
// distribution and its identity come from the selected checkout.
export const cliRepo = realpathSync(
  process.env.LIMINA_BENCH_CLI_ROOT ??
    path.resolve(import.meta.dirname, '../../..'),
);

export function createBenchmarkCliEntry(
  cli: string,
  name: string,
  isWalltime: boolean,
  basePath = process.env.PATH,
): { readonly args: readonly string[]; readonly executable: string } {
  if (!isWalltime) return { args: [cli], executable: process.execPath };

  // Set PATH inside exec-harness so compiler shims find the real Node before
  // CodSpeed's wrappers. The wrappers can recurse or write V8 profiling
  // files into the fixture while Limina is checking it.
  const cliPath = [path.dirname(process.execPath), basePath]
    .filter(Boolean)
    .join(path.delimiter);
  return {
    args: [
      'exec-harness',
      '--warmup-time',
      '0s',
      '--max-rounds',
      '1',
      '--name',
      name,
      '--',
      '/usr/bin/env',
      `PATH=${cliPath}`,
      process.execPath,
      cli,
    ],
    executable: 'codspeed',
  };
}

export function createBenchmarkChildEnvironment(): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.startsWith('LIMINA_PROFILE'),
      ),
    ),
    CI: process.env.CI ?? 'true',
    FORCE_COLOR: undefined,
    NO_COLOR: '1',
    NODE_OPTIONS: '',
  };
}

export function digest(file: string) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

// Like pathlib.Path sorting, visit sibling names in lexical order, then descend.
export function hashFiles(root: string, entries: readonly string[]): string {
  const hash = createHash('sha256');
  function visit(relative: string) {
    const file = path.join(root, relative);
    if (statSync(file).isDirectory()) {
      const children = readdirSync(file, { withFileTypes: true }).sort((a, b) =>
        Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)),
      );
      for (const child of children) {
        const entry = path.join(relative, child.name);
        if (
          child.isDirectory() ||
          child.isFile() ||
          (child.isSymbolicLink() &&
            statSync(path.join(root, entry), {
              throwIfNoEntry: false,
            })?.isFile())
        )
          visit(entry);
      }
    } else {
      hash.update(`${relative.split(path.sep).join('/')}\0${digest(file)}`);
    }
  }
  for (const relative of entries) visit(relative);
  return hash.digest('hex');
}

export function codeIdentity(repo: string, entry: 'dist' | 'source') {
  return hashFiles(repo, [
    ...(entry === 'dist'
      ? ['packages/limina/dist', 'packages/limina/package.json']
      : [
          'packages/limina/bin',
          'packages/limina/package.json',
          'packages/limina/src',
        ]),
    'pnpm-lock.yaml',
  ]);
}

export function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function pnpm(cwd: string, arguments_: string[]): string {
  const entry = process.env.npm_execpath;
  // Package scripts expose pnpm's actual JS or native executable, including on Windows.
  const name = entry && path.basename(entry).toLowerCase();
  if (entry && name && /^pnpm\.[cm]?js$/u.test(name)) {
    return execFileSync(process.execPath, [entry, ...arguments_], {
      cwd,
      encoding: 'utf8',
    }).trim();
  }
  return execFileSync(
    entry && name && /^pnpm(?:-native)?(?:\.exe)?$/u.test(name)
      ? entry
      : 'pnpm',
    arguments_,
    { cwd, encoding: 'utf8' },
  ).trim();
}

// Resolve even a not-yet-created output directory through its existing parent symlinks.
export function physicalPath(file: string): string {
  return existsSync(file)
    ? realpathSync(file)
    : path.join(physicalPath(path.dirname(file)), path.basename(file));
}

export function describe(values: number[]) {
  const sorted = values.sort((a, b) => a - b);
  const n = sorted.length;
  return {
    median: (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2,
    min: sorted[0],
    max: sorted[n - 1],
    p95: sorted[Math.ceil(n * 0.95) - 1],
  };
}

export function firstPreparation(profile: AnalysisProfile) {
  const parents = new Map(profile.work.map((work) => [work.id, work.parent]));
  const preflights = new Set(
    profile.graphs
      .filter((g) => g.requestGate === 'preflight' && g.request)
      .map((g) => g.request),
  );
  function isIndependentCore(producerId: string | undefined): boolean {
    let producer = producerId;
    if (!producer || !parents.has(producer)) return false;
    const seen = new Set<string>();
    while (producer && !seen.has(producer)) {
      if (preflights.has(producer)) return false;
      seen.add(producer);
      producer = parents.get(producer);
    }
    return true;
  }
  return profile.graphs
    .filter((graph) => graph.purpose === 'complete')
    .flatMap((graph) =>
      (graph.prepared ?? []).filter(
        (mark) =>
          mark.gate === 'preflight' ||
          (mark.gate === 'core' && isIndependentCore(graph.producer)),
      ),
    )
    .sort((a, b) => a.atUs - b.atUs)[0];
}
