import type { ResolvedLiminaConfig } from '#config/runner';
import { formatConfigFileStamp } from '#utils/config-file-stamp';
import { digestFile } from '#utils/file-digest';
import {
  isInsideNodeModules,
  isPathInsideDirectory,
  normalizeAbsolutePath,
} from '#utils/path';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'pathe';
import { currentIncrementalTrace } from '../application/analysis/incremental-trace';
import type { WorkspaceRegionPathIndex } from '../core/workspace/validated-context';
import type {
  KnipTraceInput,
  KnipTraceReason,
} from '../profiling/incremental-facts';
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
  retiredProbes?: Set<string>;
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

function firstUnconfirmedAbsence(
  files: Iterable<string>,
  phase: 'selection' | 'validation',
): string | undefined {
  const trace = currentIncrementalTrace();
  const started = trace?.now();
  let visited = 0;
  let changed: string | undefined;
  for (const file of files) {
    visited++;
    try {
      if (lstatSync(file, { throwIfNoEntry: false }) !== undefined)
        changed = file;
    } catch {
      changed = file;
    }
    if (changed !== undefined) break;
  }
  if (visited)
    trace?.emit({
      kind: 'knip-probe-check',
      phase,
      visited,
      changed: changed !== undefined,
      durationUs: trace.elapsed(started),
    });
  return changed;
}

export function changedKnipDependency(
  stamps: ReadonlyMap<string, string>,
  retiredProbes: readonly string[],
): string | undefined {
  for (const [file, stamp] of stamps) {
    try {
      if (dependencyStamp(file) !== stamp) return file;
    } catch {
      // An input that became unreadable cannot approve a previously read result.
      return file;
    }
  }
  return retiredProbes.length > 0
    ? firstUnconfirmedAbsence(retiredProbes, 'validation')
    : undefined;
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
  // A dangling link ends in arbitrary target text, with no size or mtime
  // to rule out a collision when the link is repaired or redirected.
  if (before?.includes(':dangling:') || after?.includes(':dangling:'))
    return true;
  if (!before || !after || !/^[fl]:/u.test(before) || !/^[fl]:/u.test(after))
    return false;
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
    const previousStamp = previous.get(file);
    if (
      currentStamp.startsWith('d:') &&
      (!previousStamp || previousStamp.startsWith('d:'))
    )
      continue;
    if (previousStamp !== currentStamp) changed.push(file);
  }
  for (const [file, previousStamp] of previous) {
    if (previousStamp.startsWith('d:')) continue;
    if (!current.has(file)) changed.push(file);
  }
  return changed;
}

function stampState(value: string | undefined) {
  if (value === undefined) return 'untracked';
  return value === 'missing' ? 'missing' : 'stamped';
}

export class KnipGovernanceTracker {
  #rootKnipDigest: string | undefined;
  #dependencyStamps: ReadonlyMap<string, string> | undefined;
  #journalVersion = 0;
  #lastSyncedStamps: ReadonlyMap<string, string> | undefined;
  #lastProbeOwners?: ReadonlyMap<string, string>;
  readonly #packages = new Map<string, KnipPackageGovernanceRecord>();
  readonly #configOwners = new Map<string, string>();
  // A batch can invalidate a package before the next command selects it.
  // Retain only the cause, without extending either record or trace lifetime.
  #pendingReasons?: WeakMap<KnipPackageGovernanceRecord, KnipTraceReason>;

  #notePending(
    packageDirectory: string,
    record: KnipPackageGovernanceRecord,
    reason: KnipTraceReason = 'incomplete',
    input?: KnipTraceInput,
  ): void {
    const trace = currentIncrementalTrace();
    if (!trace) {
      this.#pendingReasons?.delete(record);
      return;
    }
    (this.#pendingReasons ??= new WeakMap()).set(record, reason);
    if (reason !== 'new-package')
      trace.emit({
        kind: 'knip-package',
        packageDirectory: trace.path(packageDirectory),
        action: 'invalidated',
        reason,
        ...(input && { input: { ...input, path: trace.path(input.path) } }),
        clearKnipCache: record.clearKnipCache,
      });
  }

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

  #sameProbeParent(
    file: string,
    current: ReadonlyMap<string, string> | undefined,
  ): boolean {
    const parent = path.dirname(file);
    const prior = this.#lastSyncedStamps?.get(parent);
    return prior?.startsWith('d:') === true && current?.get(parent) === prior;
  }

  #applyFileChanges(options: {
    readonly via: 'batch' | 'journal' | 'stamp';
    readonly currentStamps?: ReadonlyMap<string, string>;
    readonly missingProbeOwners?: ReadonlyMap<string, string>;
    readonly directories: readonly string[];
    readonly files: readonly string[];
    readonly pathIndex: WorkspaceRegionPathIndex;
    readonly rootKnipPath: string;
  }): boolean {
    const { directories, files, pathIndex, rootKnipPath } = options;
    const trace = currentIncrementalTrace();
    for (const rawFile of files) {
      const file = normalizeAbsolutePath(rawFile);
      if (file === rootKnipPath) {
        this.resetAll(undefined, 'root-config');
        return true;
      }
      if (isIgnoredKnipPath(file)) continue;
      const input: KnipTraceInput | undefined =
        trace &&
        (options.via === 'stamp'
          ? {
              via: 'stamp',
              path: file,
              before: stampState(this.#lastSyncedStamps?.get(file)),
              after: stampState(options.currentStamps?.get(file)),
            }
          : { via: options.via, path: file });
      const owner = pathIndex.findPackageForPath(file);
      const priorOwner =
        options.via === 'stamp' ? this.#lastProbeOwners?.get(file) : undefined;
      if (priorOwner !== undefined && priorOwner !== owner?.directory)
        this.invalidatePackage(priorOwner, {
          clearCache: true,
          reason: 'file',
          input,
        });
      if (owner === null) {
        const formerOwner = this.#configOwners.get(file);
        if (formerOwner !== undefined) {
          this.invalidatePackage(formerOwner, {
            clearCache: true,
            reason: 'config',
            input,
          });
        }
        continue;
      }
      const packageDirectory = normalizeAbsolutePath(owner.directory);
      const isPackageManifest =
        file ===
        normalizeAbsolutePath(path.join(packageDirectory, 'package.json'));
      const isTrackedConfig = this.#configOwners.has(file);
      if (!isTrackedConfig && !isPackageManifest && options.via === 'stamp') {
        const record = this.#packages.get(packageDirectory);
        if (record && !record.clearKnipCache) {
          if (
            priorOwner === packageDirectory &&
            this.#lastSyncedStamps?.get(file) === 'missing' &&
            !options.currentStamps?.has(file) &&
            this.#sameProbeParent(file, options.currentStamps)
          ) {
            (record.retiredProbes ??= new Set()).add(file);
            continue;
          }
          if (
            options.missingProbeOwners?.get(file) === packageDirectory &&
            record.retiredProbes?.delete(file)
          )
            continue;
        }
      }
      const shouldClearCache =
        isPackageManifest ||
        isTrackedConfig ||
        (options.currentStamps !== undefined &&
          canMatchKnipCache(
            this.#lastSyncedStamps?.get(file),
            options.currentStamps.get(file),
          ));
      this.invalidatePackage(packageDirectory, {
        clearCache: shouldClearCache,
        input,
        reason: isPackageManifest
          ? 'manifest'
          : isTrackedConfig
            ? 'config'
            : shouldClearCache
              ? 'stamp-collision'
              : 'file',
      });
    }
    for (const rawDirectory of directories) {
      const directory = normalizeAbsolutePath(rawDirectory);
      if (isIgnoredKnipPath(directory)) continue;
      const input =
        trace && options.via !== 'stamp'
          ? { via: options.via, path: directory }
          : undefined;
      const owner = pathIndex.findPackageForPath(directory);
      if (owner !== null) {
        this.invalidatePackage(owner.directory, {
          clearCache: false,
          reason: 'directory',
          input,
        });
      }
      for (const packageDirectory of this.#packages.keys()) {
        if (
          packageDirectory === directory ||
          isPathInsideDirectory(packageDirectory, directory)
        ) {
          this.invalidatePackage(packageDirectory, {
            clearCache: false,
            reason: 'directory',
            input,
          });
        }
      }
    }
    return false;
  }

  resetAll(journalVersion?: number, reason: KnipTraceReason = 'reset'): void {
    const trace = currentIncrementalTrace();
    if (trace)
      for (const directory of this.#packages.keys())
        trace.emit({
          kind: 'knip-package',
          packageDirectory: trace.path(directory),
          action: 'dropped',
          reason,
        });
    this.#packages.clear();
    this.#dependencyStamps = undefined;
    this.#configOwners.clear();
    this.#rootKnipDigest = undefined;
    this.#lastSyncedStamps = undefined;
    this.#lastProbeOwners = undefined;
    if (journalVersion !== undefined) {
      this.#journalVersion = Math.max(this.#journalVersion, journalVersion);
    }
  }

  invalidatePackage(
    packageDirectory: string,
    options: {
      readonly clearCache: boolean;
      readonly reason?: KnipTraceReason;
      readonly input?: KnipTraceInput | undefined;
    },
  ): void {
    const normalized = normalizeAbsolutePath(packageDirectory);
    const existing = this.#packages.get(normalized);
    if (existing === undefined) {
      const record = {
        checks: 0,
        clearKnipCache: true,
        completed: false,
      };
      this.#packages.set(normalized, record);
      this.#notePending(normalized, record, options.reason, options.input);
      return;
    }
    existing.completed = false;
    if (options.clearCache) existing.clearKnipCache = true;
    this.#notePending(normalized, existing, options.reason, options.input);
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
      this.resetAll(
        journalVersion,
        overflow ? 'journal-overflow' : 'root-config',
      );
      this.#rootKnipDigest = currentRootKnipDigest;
      this.#refreshConfigOwners(sourceConfigPaths, pathIndex);
      return;
    }
    this.#rootKnipDigest = currentRootKnipDigest;
    for (const configPath of classified.invalidated) {
      const ownerDirectory = this.#resolveConfigOwner(configPath, pathIndex);
      if (ownerDirectory !== undefined) {
        this.invalidatePackage(ownerDirectory, {
          clearCache: true,
          reason: 'project-invalidated',
          input: { via: 'project', path: configPath },
        });
      }
    }
    for (const configPath of classified.incremental) {
      const ownerDirectory = this.#resolveConfigOwner(configPath, pathIndex);
      if (ownerDirectory !== undefined) {
        this.invalidatePackage(ownerDirectory, {
          clearCache: false,
          reason: 'project-incremental',
          input: { via: 'project', path: configPath },
        });
      }
    }
    const didReset = this.#applyFileChanges({
      via: 'batch',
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
    readonly missingProbeOwners?: ReadonlyMap<string, string>;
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
      this.resetAll(
        journal.version,
        isDegraded ? 'watch-degraded' : 'root-config',
      );
      this.#rootKnipDigest = currentRootKnipDigest;
    } else {
      this.#rootKnipDigest = currentRootKnipDigest;
      const batch = journal.batchSince(this.#journalVersion);
      if (batch.overflow) {
        this.resetAll(batch.version, 'journal-overflow');
        this.#rootKnipDigest = currentRootKnipDigest;
      } else {
        const changedStampedFiles =
          previousStamps !== undefined &&
          currentStamps !== undefined &&
          previousStamps !== currentStamps
            ? collectChangedStampedFiles(previousStamps, currentStamps)
            : undefined;
        const didReset = this.#applyFileChanges({
          via: 'journal',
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
            via: 'stamp',
            currentStamps,
            missingProbeOwners: options.missingProbeOwners,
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
      if (packageFingerprints.has(packageDirectory)) continue;
      this.#packages.delete(packageDirectory);
      const trace = currentIncrementalTrace();
      trace?.emit({
        kind: 'knip-package',
        packageDirectory: trace.path(packageDirectory),
        action: 'dropped',
        reason: 'removed-package',
      });
    }
    for (const [packageDirectory, fingerprint] of packageFingerprints) {
      const existing = this.#packages.get(packageDirectory);
      if (existing === undefined) {
        const record = {
          checks: 0,
          clearKnipCache: true,
          completed: false,
          membersDigest: fingerprint.membersDigest,
          structureDigest: fingerprint.structureDigest,
        };
        this.#packages.set(packageDirectory, record);
        this.#notePending(packageDirectory, record, 'new-package');
        continue;
      }
      if (
        existing.structureDigest !== undefined &&
        existing.structureDigest !== fingerprint.structureDigest
      ) {
        existing.completed = false;
        existing.clearKnipCache = true;
        this.#notePending(packageDirectory, existing, 'structure');
      } else if (
        existing.membersDigest !== undefined &&
        existing.membersDigest !== fingerprint.membersDigest
      ) {
        existing.completed = false;
        this.#notePending(packageDirectory, existing, 'members');
      }
      existing.structureDigest = fingerprint.structureDigest;
      existing.membersDigest = fingerprint.membersDigest;
    }
    this.#refreshConfigOwners(sourceConfigPaths, pathIndex);
    this.#lastSyncedStamps = currentStamps;
    this.#lastProbeOwners = options.missingProbeOwners;
  }

  selectPendingPackages(options: {
    readonly canCache: boolean;
    readonly targets: readonly SelectedKnipTarget[];
  }): {
    readonly dependencyStamps: ReadonlyMap<string, string>;
    readonly retiredProbes: readonly string[];
    readonly pendingPackages: PendingKnipWorkspacePackage[];
    readonly reusedChecks: number;
    readonly reusedPackages: number;
    readonly totalTargets: number;
  } {
    const trace = currentIncrementalTrace();
    const started = trace?.now();
    const dependencyStamps = new Map<string, string>();
    const retiredProbes: string[] = [];
    const pendingPackages: PendingKnipWorkspacePackage[] = [];
    let reusedChecks = 0;
    let reusedPackages = 0;

    for (const target of options.targets) {
      const packageDirectory = normalizeAbsolutePath(target.directory);
      if (!target.cacheEnabled) {
        // Packages opting out of Knip caching never reuse completion state or
        // Knip's persistent cache. Clear any prior state before rerunning.
        this.invalidatePackage(packageDirectory, {
          clearCache: true,
          reason: 'target-disabled',
        });
        pendingPackages.push({
          clearKnipCache: true,
          ownerIdentity: target.target,
          packageDirectory,
        });
        trace?.emit({
          kind: 'knip-package',
          packageDirectory: trace.path(packageDirectory),
          action: 'pending',
          reason: 'target-disabled',
          clearKnipCache: true,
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
            this.invalidatePackage(packageDirectory, {
              clearCache: true,
              reason: 'cache-dependency',
              input: { via: 'cache-dependency', path: file },
            });
        }
      }
      const record = this.#packages.get(packageDirectory);
      if (options.canCache && record?.retiredProbes && !record.clearKnipCache) {
        const file = firstUnconfirmedAbsence(record.retiredProbes, 'selection');
        if (file === undefined) {
          for (const probe of record.retiredProbes) retiredProbes.push(probe);
        } else {
          this.invalidatePackage(packageDirectory, {
            clearCache: true,
            reason: 'file',
            input: {
              via: 'stamp',
              path: file,
              before: 'missing',
              after: 'untracked',
            },
          });
        }
      }
      if (options.canCache && record?.completed) {
        reusedPackages++;
        reusedChecks += record.checks;
        trace?.emit({
          kind: 'knip-package',
          packageDirectory: trace.path(packageDirectory),
          action: 'reused',
          reason: 'completed',
          checks: record.checks,
        });
      } else {
        const shouldClearKnipCache =
          !options.canCache || (record?.clearKnipCache ?? true);
        pendingPackages.push({
          clearKnipCache: shouldClearKnipCache,
          ownerIdentity: target.target,
          packageDirectory,
        });
        trace?.emit({
          kind: 'knip-package',
          packageDirectory: trace.path(packageDirectory),
          action: 'pending',
          reason: options.canCache
            ? record
              ? (this.#pendingReasons?.get(record) ?? 'incomplete')
              : 'new-package'
            : 'cache-unavailable',
          clearKnipCache: shouldClearKnipCache,
        });
      }
    }

    this.#dependencyStamps = dependencyStamps;
    trace?.emit({
      kind: 'knip-select',
      pending: pendingPackages.length,
      reused: reusedPackages,
      total: options.targets.length,
      durationUs: trace.elapsed(started),
    });
    return {
      dependencyStamps,
      retiredProbes,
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
        record.retiredProbes = undefined;
        this.#pendingReasons?.delete(record);
        record.clearKnipCache = false;
        record.checks = entry.checks;
      }
    }
  }
}
