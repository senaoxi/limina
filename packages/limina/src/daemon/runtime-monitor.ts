import type { ResolvedLiminaConfig } from '#config/runner';
import {
  type ResolvedToolchainObservation,
  subscribeToolchainResolved,
} from '#utils/toolchain-observation';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { ConfigModuleSnapshot } from '../core/analysis-cache/contracts';
import {
  areFileMetadataStampsEqual,
  type ClientRuntimeHello,
  clientRuntimeHello,
  type FileMetadataStamp,
  readFileMetadataStamp,
  runtimeEnvironmentDigest,
} from './endpoint';
import type { IncompatibleTrigger } from './exit';

const rootToolchainPackages = ['limina', 'typescript'] as const;

interface TrackedProcessEntry {
  readonly follow: boolean;
  readonly path: string;
  readonly stamp: FileMetadataStamp;
}

interface TrackedConfigEntry {
  readonly follow: boolean;
  readonly path: string;
  stamp: FileMetadataStamp;
}

function safeRealpath(filePath: string): string | undefined {
  try {
    return realpathSync.native(filePath);
  } catch {
    return undefined;
  }
}

function isSymbolicLink(filePath: string): boolean {
  try {
    return (
      lstatSync(filePath, { throwIfNoEntry: false })?.isSymbolicLink() === true
    );
  } catch {
    return false;
  }
}

function safeResolve(
  resolver: NodeJS.Require,
  specifier: string,
): string | undefined {
  try {
    return resolver.resolve(specifier);
  } catch {
    return undefined;
  }
}

function isInsideOrEqual(directory: string, root: string): boolean {
  const relative = path.relative(root, directory);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  );
}

function areExecArgvEqual(
  left: readonly string[] | 'source',
  right: readonly string[] | 'source',
): boolean {
  return left === 'source' || right === 'source'
    ? left === right
    : left.length === right.length &&
        left.every((value, index) => value === right[index]);
}

function entryKey(filePath: string, shouldFollowSymlinks: boolean): string {
  return `${shouldFollowSymlinks ? 's' : 'l'}:${filePath}`;
}

function addConfigPath(
  target: Map<string, TrackedConfigEntry>,
  filePath: string,
): void {
  const normalized = path.resolve(filePath);
  const linkKey = entryKey(normalized, false);
  if (!target.has(linkKey)) {
    target.set(linkKey, {
      follow: false,
      path: normalized,
      stamp: readFileMetadataStamp(normalized, false),
    });
  }
  if (!isSymbolicLink(normalized)) return;
  const resolved = safeRealpath(normalized) ?? normalized;
  const realKey = entryKey(resolved, true);
  if (!target.has(realKey)) {
    target.set(realKey, {
      follow: true,
      path: resolved,
      stamp: readFileMetadataStamp(resolved, true),
    });
  }
}

/**
Tracks the daemon's process-level runtime baseline (Node, installed root
toolchains including Limina, and lazily loaded leaf framework toolchains) as
well as the currently bound configuration dependency closure. Lockfiles are
intentionally ignored; module resolution runs once per scope on load, and
subsequent checks perform only `bigint` `stat`/`lstat` metadata comparisons
without reading file contents.
*/
export class DaemonRuntimeMonitor {
  readonly #baseline: ClientRuntimeHello;
  readonly #configEntries = new Map<string, TrackedConfigEntry>();
  readonly #observedScopes = new Set<string>();
  readonly #processEntries = new Map<string, TrackedProcessEntry>();
  readonly #root: string;
  readonly #unsubscribeToolchain: (() => void) | undefined;

  constructor(
    root: string,
    options?: { readonly observeToolchains?: boolean },
  ) {
    this.#root = safeRealpath(root) ?? path.resolve(root);
    this.#baseline = clientRuntimeHello();
    this.#captureStartupBaseline();
    if (options?.observeToolchains === true) {
      this.#unsubscribeToolchain = subscribeToolchainResolved((observation) => {
        this.recordToolchain(observation);
      });
    }
  }

  #addProcessEntry(
    filePath: string,
    shouldFollowSymlinks: boolean,
  ): TrackedProcessEntry {
    const key = entryKey(filePath, shouldFollowSymlinks);
    const existing = this.#processEntries.get(key);
    if (existing !== undefined) return existing;
    const entry: TrackedProcessEntry = {
      follow: shouldFollowSymlinks,
      path: filePath,
      stamp: readFileMetadataStamp(filePath, shouldFollowSymlinks),
    };
    this.#processEntries.set(key, entry);
    return entry;
  }

  #addPhysicalFile(filePath: string): void {
    const canonical = safeRealpath(filePath) ?? path.resolve(filePath);
    this.#addProcessEntry(canonical, true);
  }

  #captureStartupBaseline(): void {
    const local = createRequire(import.meta.url);
    const project = createRequire(path.join(this.#root, 'package.json'));
    for (const specifier of [
      'limina/package.json',
      'typescript/package.json',
      'typescript',
    ]) {
      const localResolved = safeResolve(local, specifier);
      if (localResolved !== undefined) this.#addPhysicalFile(localResolved);
      const projectResolved = safeResolve(project, specifier);
      if (projectResolved !== undefined) this.#addPhysicalFile(projectResolved);
    }
    for (const packageName of rootToolchainPackages) {
      this.#recordPackageLinks(packageName, this.#root, true);
    }
  }

  #recordPackageLinks(
    packageName: string,
    scopeDirectory: string,
    isWithinRoot: boolean,
  ): void {
    const segments = packageName.split('/');
    let directory = scopeDirectory;
    for (;;) {
      const linkPath = path.join(directory, 'node_modules', ...segments);
      const linkEntry = this.#addProcessEntry(linkPath, false);
      if (linkEntry.stamp.exists) {
        const manifestPath = path.join(linkPath, 'package.json');
        if (readFileMetadataStamp(manifestPath, true).exists) {
          this.#addPhysicalFile(manifestPath);
        }
        return;
      }
      if (!isWithinRoot || directory === this.#root) return;
      const parent = path.dirname(directory);
      if (parent === directory || !isInsideOrEqual(parent, this.#root)) return;
      directory = parent;
    }
  }

  recordToolchain(observation: ResolvedToolchainObservation): void {
    const scopeKey = [
      observation.scopeDir,
      observation.packageNames.join(','),
      observation.resolvedFiles.join(','),
    ].join('\0');
    if (this.#observedScopes.has(scopeKey)) return;
    this.#observedScopes.add(scopeKey);

    const scopeDirectory =
      safeRealpath(observation.scopeDir) ?? path.resolve(observation.scopeDir);
    const isWithinRoot = isInsideOrEqual(scopeDirectory, this.#root);

    for (const packageName of observation.packageNames) {
      this.#recordPackageLinks(packageName, scopeDirectory, isWithinRoot);
    }

    for (const resolvedFile of observation.resolvedFiles) {
      this.#addPhysicalFile(resolvedFile);
    }
  }

  syncConfigClosure(
    config: Pick<ResolvedLiminaConfig, 'configPath' | 'governanceRoot'>,
    snapshot?: ConfigModuleSnapshot,
  ): void {
    this.#configEntries.clear();
    addConfigPath(this.#configEntries, config.configPath);
    addConfigPath(this.#configEntries, config.governanceRoot.manifestPath);
    if (snapshot === undefined) return;
    for (const file of snapshot.files) {
      addConfigPath(this.#configEntries, file.path);
      if (file.logicalPath !== undefined) {
        addConfigPath(this.#configEntries, file.logicalPath);
      }
    }
    for (const dependency of snapshot.dependencies) {
      addConfigPath(this.#configEntries, dependency.path);
      addConfigPath(this.#configEntries, dependency.resolvedPath);
    }
    for (const resolution of snapshot.resolutions) {
      if (resolution.requestBinding !== undefined) {
        addConfigPath(this.#configEntries, resolution.requestBinding.path);
      }
    }
  }

  configClosureVersion(): string {
    const entries = JSON.stringify(
      this.#configEntries.values().toArray(),
      (_key, value) => (typeof value === 'bigint' ? String(value) : value),
    );
    return createHash('sha256').update(entries).digest('hex');
  }

  refreshConfigClosure(): void {
    for (const entry of this.#configEntries.values()) {
      const current = readFileMetadataStamp(entry.path, entry.follow);
      if (!areFileMetadataStampsEqual(entry.stamp, current)) {
        entry.stamp = current;
      }
    }
  }

  checkClientHello(
    runtime: ClientRuntimeHello | undefined,
  ): IncompatibleTrigger | undefined {
    if (
      runtime === undefined ||
      runtime.liminaVersion !== this.#baseline.liminaVersion ||
      runtime.liminaEntry !== this.#baseline.liminaEntry
    ) {
      return 'toolchain';
    }
    if (
      runtime.nodeVersion !== this.#baseline.nodeVersion ||
      runtime.execPath !== this.#baseline.execPath ||
      !areExecArgvEqual(runtime.execArgv, this.#baseline.execArgv) ||
      !areFileMetadataStampsEqual(
        runtime.execPathStamp,
        this.#baseline.execPathStamp,
      )
    ) {
      return 'node';
    }
    return runtime.envDigest === this.#baseline.envDigest ? undefined : 'env';
  }

  checkProcessRuntime(): IncompatibleTrigger | undefined {
    if (runtimeEnvironmentDigest() !== this.#baseline.envDigest) {
      return 'env';
    }
    if (
      !areFileMetadataStampsEqual(
        readFileMetadataStamp(this.#baseline.execPath, true),
        this.#baseline.execPathStamp,
      )
    ) {
      return 'node';
    }
    for (const entry of this.#processEntries.values()) {
      if (
        !areFileMetadataStampsEqual(
          readFileMetadataStamp(entry.path, entry.follow),
          entry.stamp,
        )
      ) {
        return 'toolchain';
      }
    }
    return undefined;
  }

  checkIdle(): IncompatibleTrigger | undefined {
    const processMismatch = this.checkProcessRuntime();
    if (processMismatch !== undefined) return processMismatch;
    for (const entry of this.#configEntries.values()) {
      if (
        !areFileMetadataStampsEqual(
          readFileMetadataStamp(entry.path, entry.follow),
          entry.stamp,
        )
      ) {
        return 'config';
      }
    }
    return undefined;
  }

  close(): void {
    this.#unsubscribeToolchain?.();
  }
}
