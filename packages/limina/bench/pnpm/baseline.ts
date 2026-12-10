import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

export const PNPM_BENCHMARK_REPO = 'senaoxi/pnpm';
export const PNPM_BENCHMARK_REF = 'benchmark/limina';
export const PNPM_BUILD_TARGET = 'pnpm/tsconfig.json';
export const BASELINE_RELATIVE_PATH =
  'benchmarks/limina/baseline/pnpm-origin-outputs.json';

export type OutputBaselineScope = 'all' | 'pnpm';

export interface BaselineFileEntry {
  readonly bytes: number;
  readonly sha256: string;
}

export interface BaselineDivergenceEntry {
  readonly expectedBytes: number;
  readonly expectedSha256: string;
  readonly originBytes: number;
  readonly originSha256: string;
  readonly reason: string;
  readonly sourceFile: string;
}

export interface BaselinePackageEntry {
  readonly fileCount: number;
  readonly files: Record<string, BaselineFileEntry>;
  readonly libDir: string;
  readonly scope: 'pnpm' | 'standalone';
}

export interface OutputBaseline {
  readonly allowedSourceDivergences?: Record<string, BaselineDivergenceEntry>;
  readonly description: string;
  readonly packages: Record<string, BaselinePackageEntry>;
  readonly schemaVersion: number;
  readonly source: {
    readonly buildTarget: string;
    readonly originCommit: string | null;
    readonly originRef: string | null;
    readonly tsgoVersion: string;
  };
  readonly summary: {
    readonly pnpmScopeBytes: number;
    readonly pnpmScopeFiles: number;
    readonly pnpmScopePackages: number;
    readonly standalonePackages: number;
    readonly totalBytes: number;
    readonly totalFiles: number;
    readonly totalPackages: number;
  };
}

export interface MatchedDivergence {
  readonly file: string;
  readonly reason: string;
  readonly sourceFile: string;
}

export interface MismatchedOutputFile {
  readonly actualBytes: number;
  readonly actualSha256: string;
  readonly expectedBytes: number;
  readonly expectedSha256: string;
  readonly file: string;
}

export interface BuildOutputVerificationReport {
  readonly baseline: {
    readonly buildTarget: string;
    readonly originCommit: string | null;
    readonly originRef: string | null;
    readonly tsgoVersion: string;
  };
  readonly counts: {
    readonly checkedPackages: number;
    readonly exactOriginMatches: number;
    readonly expectedFiles: number;
    readonly extraFiles: number;
    readonly matchedDivergences: number;
    readonly mismatchedFiles: number;
    readonly missingDirs: number;
    readonly missingFiles: number;
  };
  readonly extraFiles: string[];
  readonly matchedDivergences: MatchedDivergence[];
  readonly mismatchedFiles: MismatchedOutputFile[];
  readonly missingDirs: string[];
  readonly missingFiles: string[];
  readonly ok: boolean;
  readonly scope: OutputBaselineScope;
}

function toPosix(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

function hashFile(filePath: string): BaselineFileEntry {
  const buffer = readFileSync(filePath);
  return {
    bytes: buffer.byteLength,
    sha256: createHash('sha256').update(buffer).digest('hex'),
  };
}

function listFilesRecursive(
  directory: string,
  baseDirectory = directory,
): string[] {
  const files: string[] = [];
  const entries = readdirSync(directory, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(fullPath, baseDirectory));
    } else if (entry.isFile()) {
      files.push(toPosix(path.relative(baseDirectory, fullPath)));
    }
  }
  return files.sort((left, right) => left.localeCompare(right));
}

export function resolveBaselinePath(fixtureRoot: string): string {
  return path.join(fixtureRoot, BASELINE_RELATIVE_PATH);
}

export function loadOutputBaseline(
  fixtureRoot: string,
  baselinePath = resolveBaselinePath(fixtureRoot),
): OutputBaseline {
  assert.ok(
    existsSync(baselinePath),
    `Missing pnpm-origin output baseline at ${baselinePath}`,
  );
  const parsed = JSON.parse(
    readFileSync(baselinePath, 'utf8'),
  ) as OutputBaseline;
  assert.equal(
    parsed.schemaVersion,
    1,
    `Unsupported output baseline schema version: ${String(parsed.schemaVersion)}`,
  );
  return parsed;
}

function selectTargetPackages(
  baseline: OutputBaseline,
  scope: OutputBaselineScope,
): [string, BaselinePackageEntry][] {
  const selected: [string, BaselinePackageEntry][] = [];
  for (const [packageDirectory, packageInfo] of Object.entries(
    baseline.packages,
  )) {
    if (scope === 'all' || packageInfo.scope === scope) {
      selected.push([packageDirectory, packageInfo]);
    }
  }
  return selected;
}

export function cleanBuildOutputs(options: {
  readonly baseline?: OutputBaseline;
  readonly cleanBuildInfo?: boolean;
  readonly fixtureRoot: string;
  readonly scope?: OutputBaselineScope;
}): { readonly removedDirs: number } {
  const scope = options.scope ?? 'pnpm';
  const baseline = options.baseline ?? loadOutputBaseline(options.fixtureRoot);
  const targetPackages = selectTargetPackages(baseline, scope);
  let removedDirectories = 0;

  for (const [, packageInfo] of targetPackages) {
    const absoluteLibrary = path.join(options.fixtureRoot, packageInfo.libDir);
    if (!existsSync(absoluteLibrary)) {
      continue;
    }
    rmSync(absoluteLibrary, { force: true, recursive: true });
    removedDirectories++;
  }

  if (options.cleanBuildInfo !== false) {
    const buildInfoDirectory = path.join(
      options.fixtureRoot,
      '.limina/tsbuildinfo/build',
    );
    if (existsSync(buildInfoDirectory)) {
      rmSync(buildInfoDirectory, { force: true, recursive: true });
    }
  }

  return { removedDirs: removedDirectories };
}

export function verifyBuildOutputs(options: {
  readonly baseline?: OutputBaseline;
  readonly baselinePath?: string;
  readonly fixtureRoot: string;
  readonly scope?: OutputBaselineScope;
}): BuildOutputVerificationReport {
  const scope = options.scope ?? 'pnpm';
  const baseline =
    options.baseline ??
    loadOutputBaseline(options.fixtureRoot, options.baselinePath);
  const targetPackages = selectTargetPackages(baseline, scope);
  const divergences = baseline.allowedSourceDivergences ?? {};

  const missingDirectories: string[] = [];
  const missingFiles: string[] = [];
  const extraFiles: string[] = [];
  const mismatchedFiles: MismatchedOutputFile[] = [];
  const matchedDivergences: MatchedDivergence[] = [];

  let checkedPackages = 0;
  let expectedFiles = 0;
  let exactOriginMatches = 0;

  for (const [, packageInfo] of targetPackages) {
    checkedPackages++;
    const absoluteLibrary = path.join(options.fixtureRoot, packageInfo.libDir);
    if (!existsSync(absoluteLibrary)) {
      missingDirectories.push(packageInfo.libDir);
      for (const relativeFile of Object.keys(packageInfo.files)) {
        expectedFiles++;
        missingFiles.push(`${packageInfo.libDir}/${relativeFile}`);
      }
      continue;
    }

    const actualFiles = new Set(listFilesRecursive(absoluteLibrary));

    for (const [relativeFile, expected] of Object.entries(packageInfo.files)) {
      expectedFiles++;
      const repoRelative = `${packageInfo.libDir}/${relativeFile}`;
      if (!actualFiles.has(relativeFile)) {
        missingFiles.push(repoRelative);
        continue;
      }
      actualFiles.delete(relativeFile);

      const actual = hashFile(path.join(absoluteLibrary, relativeFile));
      if (
        actual.sha256 === expected.sha256 &&
        actual.bytes === expected.bytes
      ) {
        exactOriginMatches++;
        continue;
      }

      const divergence = divergences[repoRelative];
      if (
        divergence &&
        actual.sha256 === divergence.expectedSha256 &&
        actual.bytes === divergence.expectedBytes
      ) {
        matchedDivergences.push({
          file: repoRelative,
          reason: divergence.reason,
          sourceFile: divergence.sourceFile,
        });
        continue;
      }

      mismatchedFiles.push({
        actualBytes: actual.bytes,
        actualSha256: actual.sha256,
        expectedBytes: divergence ? divergence.expectedBytes : expected.bytes,
        expectedSha256: divergence
          ? divergence.expectedSha256
          : expected.sha256,
        file: repoRelative,
      });
    }

    const sortedUnexpectedFiles = [...actualFiles].sort((left, right) =>
      left.localeCompare(right),
    );
    for (const unexpectedFile of sortedUnexpectedFiles) {
      extraFiles.push(`${packageInfo.libDir}/${unexpectedFile}`);
    }
  }

  const isCompliant =
    missingDirectories.length === 0 &&
    missingFiles.length === 0 &&
    extraFiles.length === 0 &&
    mismatchedFiles.length === 0;

  return {
    baseline: {
      buildTarget: baseline.source.buildTarget,
      originCommit: baseline.source.originCommit,
      originRef: baseline.source.originRef,
      tsgoVersion: baseline.source.tsgoVersion,
    },
    counts: {
      checkedPackages,
      exactOriginMatches,
      expectedFiles,
      extraFiles: extraFiles.length,
      matchedDivergences: matchedDivergences.length,
      mismatchedFiles: mismatchedFiles.length,
      missingDirs: missingDirectories.length,
      missingFiles: missingFiles.length,
    },
    extraFiles,
    matchedDivergences,
    mismatchedFiles,
    missingDirs: missingDirectories,
    missingFiles,
    ok: isCompliant,
    scope,
  };
}

export function formatVerificationFailure(
  report: BuildOutputVerificationReport,
): string {
  const lines = [
    `Limina build output compliance failed (${report.scope} scope vs ${report.baseline.originRef ?? 'origin'}):`,
    `  packages checked:   ${String(report.counts.checkedPackages)}`,
    `  files verified:     ${String(report.counts.expectedFiles)}`,
    `  exact origin match: ${String(report.counts.exactOriginMatches)}`,
    `  known divergences:  ${String(report.counts.matchedDivergences)}`,
    `  missing dirs/files: ${String(report.counts.missingDirs)} / ${String(report.counts.missingFiles)}`,
    `  extra files:        ${String(report.counts.extraFiles)}`,
    `  content mismatches: ${String(report.counts.mismatchedFiles)}`,
  ];
  if (report.missingDirs.length > 0) {
    lines.push(
      `  first missing dirs: ${report.missingDirs.slice(0, 10).join(', ')}`,
    );
  }
  if (report.missingFiles.length > 0) {
    lines.push(
      `  first missing files: ${report.missingFiles.slice(0, 10).join(', ')}`,
    );
  }
  if (report.extraFiles.length > 0) {
    lines.push(
      `  first extra files: ${report.extraFiles.slice(0, 10).join(', ')}`,
    );
  }
  if (report.mismatchedFiles.length > 0) {
    lines.push(
      '  first mismatched files:',
      ...report.mismatchedFiles
        .slice(0, 10)
        .map(
          (entry) =>
            `    - ${entry.file}: expected ${entry.expectedSha256.slice(0, 12)} (${String(entry.expectedBytes)}B), actual ${entry.actualSha256.slice(0, 12)} (${String(entry.actualBytes)}B)`,
        ),
    );
  }
  return lines.join('\n');
}

export function assertCompliantBuildOutputs(
  report: BuildOutputVerificationReport,
): void {
  assert.ok(report.ok, formatVerificationFailure(report));
}
