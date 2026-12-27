import type { ResolvedLiminaConfig } from '#config/runner';
import { formatConfigFileStamp } from '#utils/config-file-stamp';
import { digestFile } from '#utils/file-digest';
import {
  isInsideNodeModules,
  isPathInsideDirectory,
  normalizeAbsolutePath,
} from '#utils/path';
import { realpathSync, statSync } from 'node:fs';
import path from 'pathe';
import type { WorkspaceRegionPathIndex } from '../core/workspace/validated-context';
import type { SelectedKnipTarget } from '../source-check/knip/analysis-plan';
import { assertKnipCacheDependencyFile } from '../source-check/knip/cache-dependencies';
import {
  getRootKnipConfigPath,
  readRootKnipConfigDigest,
} from '../source-check/knip/root-config';
import type { ChangeJournal } from './change-journal';
import type { PendingKnipWorkspacePackage } from './protocol';

export interface KnipPackageGovernanceRecord {
  completed: boolean;
  clearKnipCache: boolean;
  checks: number;
  membersDigest?: string;
  structureDigest?: string;
}

export interface KnipBatchClassification {
  readonly incremental: readonly string[];
  readonly invalidated: readonly string[];
}

interface KnipPackageFingerprint {
  readonly membersDigest: string;
  readonly structureDigest: string;
}

export interface KnipGovernanceReport {
  readonly cacheRefreshed: readonly string[];
  readonly completed: readonly {
    readonly checks: number;
    readonly packageDirectory: string;
  }[];
}

// These files need no Source role or watcher coverage. Observe only exact
// declarations, including absent files and inputs outside the workspace.
function dependencyStamp(file: string): string {
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined) return 'missing';
  assertKnipCacheDependencyFile(file, stat);
  const identity = formatConfigFileStamp(stat) ?? digestFile(file).hash;
  return `${identity}\0${realpathSync.native(file)}`;
}

export function changedKnipDependency(
  stamps: ReadonlyMap<string, string>,
): string | undefined {
  for (const [file, stamp] of stamps) {
    try {
      if (dependencyStamp(file) !== stamp) return file;
    } catch {
      // An input that became unreadable cannot approve a previously read result.
      return file;
    }
  }
  return undefined;
}

function isIgnoredKnipPath(filePath: string): boolean {
  if (isInsideNodeModules(filePath)) return true;
  const segments = filePath.split('/');
  return (
    segments.includes('.git') ||
    segments.includes('.limina') ||
    segments.includes('.tsbuild') ||
    segments.at(-1) === '.gitignore'
  );
}

// Knip compares only size and mtime rounded to milliseconds. A rewrite or
// replacement visible in our stamps can leave its cached imports unchanged.
function canMatchKnipCache(
  before: string | undefined,
  after: string | undefined,
): boolean {
  if (!before || !after || !/^[fl]:/u.test(before) || !/^[fl]:/u.test(after))
    return false;
  // Both file and link stamps end with the target's size, mtime and ctime.
  const [size, time] = before.split(':').slice(-3);
  const [nextSize, nextTime] = after.split(':').slice(-3);
  if (size !== nextSize) return false;
  const difference = BigInt(time!) - BigInt(nextTime!);
  return difference > -1_000_000n && difference < 1_000_000n;
}

function collectChangedStampedFiles(
  previous: ReadonlyMap<string, string>,
  current: ReadonlyMap<string, string>,
): string[] {
  const changed: string[] = [];
  for (const [file, currentStamp] of current) {
    if (currentStamp.startsWith('d:')) continue;
    const previousStamp = previous.get(file);
    if (previousStamp !== currentStamp) changed.push(file);
  }
  for (const [file, previousStamp] of previous) {
    if (previousStamp.startsWith('d:')) continue;
    if (!current.has(file)) changed.push(file);
  }
  return changed;
}

export class KnipGovernanceTracker {
  #rootKnipDigest: string | undefined;
  #dependencyStamps: ReadonlyMap<string, string> | undefined;
  #journalVersion = 0;
  #lastSyncedStamps: ReadonlyMap<string, string> | undefined;
  readonly #packages = new Map<string, KnipPackageGovernanceRecord>();
  readonly #configOwners = new Map<string, string>();

  #refreshConfigOwners(
    sourceConfigPaths: Iterable<string>,
    pathIndex: WorkspaceRegionPathIndex,
  ): void {
    this.#configOwners.clear();
    for (const rawConfigPath of sourceConfigPaths) {
      const configPath = normalizeAbsolutePath(rawConfigPath);
      const owner = pathIndex.findPackageForPath(configPath);
      if (owner !== null) {
        this.#configOwners.set(
          configPath,
          normalizeAbsolutePath(owner.directory),
        );
      }
    }
  }

  #resolveConfigOwner(
    rawConfigPath: string,
    pathIndex: WorkspaceRegionPathIndex,
  ): string | undefined {
    const configPath = normalizeAbsolutePath(rawConfigPath);
    const current = pathIndex.findPackageForPath(configPath);
    return current === null
      ? this.#configOwners.get(configPath)
      : normalizeAbsolutePath(current.directory);
  }

  #applyFileChanges(options: {
    readonly currentStamps?: ReadonlyMap<string, string>;
    readonly directories: readonly string[];
    readonly files: readonly string[];
    readonly pathIndex: WorkspaceRegionPathIndex;
    readonly rootKnipPath: string;
  }): boolean {
    const { directories, files, pathIndex, rootKnipPath } = options;
    for (const rawFile of files) {
      const file = normalizeAbsolutePath(rawFile);
      if (file === rootKnipPath) {
        this.resetAll();
        return true;
      }
      if (isIgnoredKnipPath(file)) continue;
      const owner = pathIndex.findPackageForPath(file);
      if (owner === null) {
        const formerOwner = this.#configOwners.get(file);
        if (formerOwner !== undefined) {
          this.invalidatePackage(formerOwner, { clearCache: true });
        }
        continue;
      }
      const packageDirectory = normalizeAbsolutePath(owner.directory);
      const isPackageManifest =
        file ===
        normalizeAbsolutePath(path.join(packageDirectory, 'package.json'));
      const isTrackedConfig = this.#configOwners.has(file);
      this.invalidatePackage(packageDirectory, {
        clearCache:
          isPackageManifest ||
          isTrackedConfig ||
          (options.currentStamps !== undefined &&
            canMatchKnipCache(
              this.#lastSyncedStamps?.get(file),
              options.currentStamps.get(file),
            )),
      });
    }
    for (const rawDirectory of directories) {
      const directory = normalizeAbsolutePath(rawDirectory);
      if (isIgnoredKnipPath(directory)) continue;
      const owner = pathIndex.findPackageForPath(directory);
      if (owner !== null) {
        this.invalidatePackage(owner.directory, { clearCache: false });
      }
      for (const packageDirectory of this.#packages.keys()) {
        if (
          packageDirectory === directory ||
          isPathInsideDirectory(packageDirectory, directory)
        ) {
          this.invalidatePackage(packageDirectory, { clearCache: false });
        }
      }
    }
    return false;
  }

  resetAll(journalVersion?: number): void {
    this.#packages.clear();
    this.#dependencyStamps = undefined;
    this.#configOwners.clear();
    this.#rootKnipDigest = undefined;
    this.#lastSyncedStamps = undefined;
    if (journalVersion !== undefined) {
      this.#journalVersion = Math.max(this.#journalVersion, journalVersion);
    }
  }

  invalidatePackage(
    packageDirectory: string,
    options: { readonly clearCache: boolean },
  ): void {
    const normalized = normalizeAbsolutePath(packageDirectory);
    const existing = this.#packages.get(normalized);
    if (existing === undefined) {
      this.#packages.set(normalized, {
        checks: 0,
        clearKnipCache: true,
        completed: false,
      });
      return;
    }
    existing.completed = false;
    if (options.clearCache) existing.clearKnipCache = true;
  }

  applyProjectBatchImpact(options: {
    readonly changedFiles: readonly string[];
    readonly classified: KnipBatchClassification;
    readonly config: ResolvedLiminaConfig;
    readonly directories: readonly string[];
    readonly journalVersion: number;
    readonly overflow: boolean;
    readonly pathIndex: WorkspaceRegionPathIndex;
    readonly sourceConfigPaths: Iterable<string>;
  }): void {
    const {
      changedFiles,
      classified,
      config,
      directories,
      journalVersion,
      overflow,
      pathIndex,
      sourceConfigPaths,
    } = options;
    const rootKnipPath = getRootKnipConfigPath(config);
    const currentRootKnipDigest = readRootKnipConfigDigest(rootKnipPath);
    if (
      overflow ||
      (this.#rootKnipDigest !== undefined &&
        this.#rootKnipDigest !== currentRootKnipDigest)
    ) {
      this.resetAll(journalVersion);
      this.#rootKnipDigest = currentRootKnipDigest;
      this.#refreshConfigOwners(sourceConfigPaths, pathIndex);
      return;
    }
    this.#rootKnipDigest = currentRootKnipDigest;
    for (const configPath of classified.invalidated) {
      const ownerDirectory = this.#resolveConfigOwner(configPath, pathIndex);
      if (ownerDirectory !== undefined) {
        this.invalidatePackage(ownerDirectory, { clearCache: true });
      }
    }
    for (const configPath of classified.incremental) {
      const ownerDirectory = this.#resolveConfigOwner(configPath, pathIndex);
      if (ownerDirectory !== undefined) {
        this.invalidatePackage(ownerDirectory, { clearCache: false });
      }
    }
    const didReset = this.#applyFileChanges({
      directories,
      files: changedFiles,
      pathIndex,
      rootKnipPath,
    });
    if (didReset) {
      this.#rootKnipDigest = currentRootKnipDigest;
    }
    this.#refreshConfigOwners(sourceConfigPaths, pathIndex);
    this.#journalVersion = Math.max(this.#journalVersion, journalVersion);
  }

  syncBeforeQuery(options: {
    readonly config: ResolvedLiminaConfig;
    readonly currentStamps?: ReadonlyMap<string, string>;
    readonly isDegraded: boolean;
    readonly journal: ChangeJournal;
    readonly packageFingerprints: ReadonlyMap<string, KnipPackageFingerprint>;
    readonly pathIndex: WorkspaceRegionPathIndex;
    readonly sourceConfigPaths: Iterable<string>;
  }): void {
    const {
      config,
      currentStamps,
      isDegraded,
      journal,
      packageFingerprints,
      pathIndex,
      sourceConfigPaths,
    } = options;
    const previousStamps = this.#lastSyncedStamps;
    const rootKnipPath = getRootKnipConfigPath(config);
    const currentRootKnipDigest = readRootKnipConfigDigest(rootKnipPath);

    if (
      isDegraded ||
      (this.#rootKnipDigest !== undefined &&
        this.#rootKnipDigest !== currentRootKnipDigest)
    ) {
      this.resetAll(journal.version);
      this.#rootKnipDigest = currentRootKnipDigest;
    } else {
      this.#rootKnipDigest = currentRootKnipDigest;
      const batch = journal.batchSince(this.#journalVersion);
      if (batch.overflow) {
        this.resetAll(batch.version);
        this.#rootKnipDigest = currentRootKnipDigest;
      } else {
        const changedStampedFiles =
          previousStamps !== undefined &&
          currentStamps !== undefined &&
          previousStamps !== currentStamps
            ? collectChangedStampedFiles(previousStamps, currentStamps)
            : undefined;
        const didReset = this.#applyFileChanges({
          directories: batch.directories,
          files: batch.files,
          pathIndex,
          rootKnipPath,
        });
        if (didReset) {
          this.#rootKnipDigest = currentRootKnipDigest;
        }
        if (
          !didReset &&
          changedStampedFiles &&
          changedStampedFiles.length > 0
        ) {
          const didStampReset = this.#applyFileChanges({
            currentStamps,
            directories: [],
            files: changedStampedFiles,
            pathIndex,
            rootKnipPath,
          });
          if (didStampReset) {
            this.#rootKnipDigest = currentRootKnipDigest;
          }
        }
        this.#journalVersion = batch.version;
      }
    }

    for (const packageDirectory of this.#packages.keys()) {
      if (!packageFingerprints.has(packageDirectory)) {
        this.#packages.delete(packageDirectory);
      }
    }
    for (const [packageDirectory, fingerprint] of packageFingerprints) {
      const existing = this.#packages.get(packageDirectory);
      if (existing === undefined) {
        this.#packages.set(packageDirectory, {
          checks: 0,
          clearKnipCache: true,
          completed: false,
          membersDigest: fingerprint.membersDigest,
          structureDigest: fingerprint.structureDigest,
        });
        continue;
      }
      if (
        existing.structureDigest !== undefined &&
        existing.structureDigest !== fingerprint.structureDigest
      ) {
        existing.completed = false;
        existing.clearKnipCache = true;
      } else if (
        existing.membersDigest !== undefined &&
        existing.membersDigest !== fingerprint.membersDigest
      ) {
        existing.completed = false;
      }
      existing.structureDigest = fingerprint.structureDigest;
      existing.membersDigest = fingerprint.membersDigest;
    }
    this.#refreshConfigOwners(sourceConfigPaths, pathIndex);
    this.#lastSyncedStamps = currentStamps;
  }

  selectPendingPackages(options: {
    readonly canCache: boolean;
    readonly targets: readonly SelectedKnipTarget[];
  }): {
    readonly dependencyStamps: ReadonlyMap<string, string>;
    readonly pendingPackages: PendingKnipWorkspacePackage[];
    readonly reusedChecks: number;
    readonly reusedPackages: number;
    readonly totalTargets: number;
  } {
    const dependencyStamps = new Map<string, string>();
    const pendingPackages: PendingKnipWorkspacePackage[] = [];
    let reusedChecks = 0;
    let reusedPackages = 0;

    for (const target of options.targets) {
      const packageDirectory = normalizeAbsolutePath(target.directory);
      if (!target.cacheEnabled) {
        // Packages opting out of Knip caching never reuse completion state or
        // Knip's persistent cache. Clear any prior state before rerunning.
        this.invalidatePackage(packageDirectory, { clearCache: true });
        pendingPackages.push({
          clearKnipCache: true,
          ownerIdentity: target.target,
          packageDirectory,
        });
        continue;
      }
      // Resolve fan-out in the existing target walk. A shared file costs one
      // observation and affects only the packages that declared it.
      if (target.cacheDependencies) {
        for (const file of target.cacheDependencies) {
          let stamp = dependencyStamps.get(file);
          if (stamp === undefined) {
            stamp = dependencyStamp(file);
            dependencyStamps.set(file, stamp);
          }
          if (this.#dependencyStamps?.get(file) !== stamp)
            this.invalidatePackage(packageDirectory, { clearCache: true });
        }
      }
      const record = this.#packages.get(packageDirectory);
      if (options.canCache && record?.completed) {
        reusedPackages++;
        reusedChecks += record.checks;
      } else {
        pendingPackages.push({
          clearKnipCache: !options.canCache || (record?.clearKnipCache ?? true),
          ownerIdentity: target.target,
          packageDirectory,
        });
      }
    }

    this.#dependencyStamps = dependencyStamps;
    return {
      dependencyStamps,
      pendingPackages,
      reusedChecks,
      reusedPackages,
      totalTargets: options.targets.length,
    };
  }

  commitReport(report: KnipGovernanceReport): void {
    for (const rawDirectory of report.cacheRefreshed) {
      const record = this.#packages.get(normalizeAbsolutePath(rawDirectory));
      if (record !== undefined) {
        record.clearKnipCache = false;
      }
    }
    for (const entry of report.completed) {
      const packageDirectory = normalizeAbsolutePath(entry.packageDirectory);
      const record = this.#packages.get(packageDirectory);
      if (record === undefined) {
        this.#packages.set(packageDirectory, {
          checks: entry.checks,
          clearKnipCache: false,
          completed: true,
        });
      } else {
        record.completed = true;
        record.clearKnipCache = false;
        record.checks = entry.checks;
      }
    }
  }
}
