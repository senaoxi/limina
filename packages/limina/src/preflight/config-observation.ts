import type { ResolvedLiminaConfig } from '#config/runner';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'pathe';
import { effectiveConfigVersion } from '../config/analysis-version';
import {
  type ConfigModuleEvidence,
  configModuleMetadata,
  getBoundConfigModuleSnapshot,
  getConfigBindings,
  getConfigModuleEvidence,
  isDaemonConfigSlice,
} from '../config/input-observation';
import { invocationDataVersion } from '../config/invocation-data';
import { assertConfigRequestBindings } from '../config/load-evidence';
import { transferConfig } from '../config/transfer';
import type {
  ConfigModuleFile,
  ConfigModuleSnapshot,
} from '../core/analysis-cache/contracts';
import {
  pathBinding,
  PathBindingReplay,
} from '../core/analysis-cache/directory-fingerprint';
import { analysisHash } from '../core/analysis-cache/identity';
import { CliLogger } from '../logger';
import {
  observeGovernanceBinding,
  readConfigInput,
} from './analysis-cache-identity';
import { captureConfigModuleSnapshot } from './config-module-snapshot';

function unobservedEvidence(): ConfigModuleEvidence {
  return {
    loader: 'unobserved',
    files: new Map(),
    dependencies: new Map(),
    bytes: new Map(),
    loadedSources: new Map(),
    bindings: new Map(),
    resolutions: new Map(),
    requestBindings: new Map(),
    unknown: new Set(['configuration-loader-unobserved']),
    warned: new Set(),
    metrics: {},
  };
}

function addFile(
  evidence: ConfigModuleEvidence,
  file: Omit<ConfigModuleFile, 'contentHash'>,
  text: string | null,
): void {
  if (hasCapturedPath(evidence, file.path)) return;
  evidence.files.set(file.path, file);
  evidence.bindings.set(file.path, file.binding);
  if (text !== null) evidence.bytes.set(file.path, Buffer.from(text));
}

function hasCapturedPath(
  evidence: ConfigModuleEvidence,
  filePath: string,
): boolean {
  return (
    evidence.files.has(filePath) ||
    evidence.files.values().some((file) => file.logicalPath === filePath)
  );
}

function configModuleRole(
  file: string,
  configPath: string,
): ConfigModuleFile['role'] {
  return file === configPath ? 'module' : 'anchor';
}

function configModuleEvidence(
  config: ResolvedLiminaConfig,
  inputs: ReadonlyMap<string, string | null>,
  bindings: ReadonlyMap<string, string>,
): ConfigModuleEvidence {
  const evidence = getConfigModuleEvidence(config) ?? unobservedEvidence();
  for (const [file, text] of inputs) {
    const record = {
      path: file,
      role: configModuleRole(file, config.configPath),
      binding: bindings.get(file)!,
      metadata: configModuleMetadata(file),
      format: null,
    };
    addFile(evidence, record, text);
  }
  return evidence;
}

function warn(
  evidence: ConfigModuleEvidence,
  key: string,
  message: string,
): void {
  if (evidence.warned.has(key)) return;
  evidence.warned.add(key);
  CliLogger.warn(message);
  evidence.metrics.warnings = (evidence.metrics.warnings ?? 0) + 1;
}
function warnConfigModuleCoverage(
  evidence: ConfigModuleEvidence,
  snapshot: ConfigModuleSnapshot,
): void {
  for (const reason of snapshot.otherUnknownReasons)
    warn(
      evidence,
      reason,
      `Configuration module coverage is incomplete (${reason}). Checking continues with a cold analysis cache.`,
    );
}

/**
Invocation validity is independent of persistent cache read/write policy.
*/
export class ConfigObservation {
  readonly #config: ResolvedLiminaConfig;
  readonly #assertGovernanceBinding: () => void;
  readonly #executionVersion: string | undefined;
  readonly #inputs: Map<string, string | null>;
  readonly #bindings: Map<string, string>;
  readonly #evidence: ConfigModuleEvidence;
  readonly #boundSnapshot: ConfigModuleSnapshot | undefined;
  readonly #isDaemonSlice: boolean;
  #snapshot: ConfigModuleSnapshot | undefined;
  constructor(config: ResolvedLiminaConfig) {
    this.#config = config;
    this.#executionVersion = executionConfigVersion(config);
    this.#isDaemonSlice = isDaemonConfigSlice(config);
    this.#boundSnapshot = getBoundConfigModuleSnapshot(config);
    if (this.#isDaemonSlice) {
      const rootVersion = analysisHash(config.governanceRoot);
      this.#inputs = new Map();
      this.#bindings = new Map();
      this.#assertGovernanceBinding = () => {
        if (analysisHash(config.governanceRoot) !== rootVersion) {
          throw new Error(
            'Limina governance root binding changed during execution. Run the command again to load the new configuration.',
          );
        }
      };
      this.#evidence = unobservedEvidence();
      return;
    }
    const governance = observeGovernanceBinding(config);
    this.#inputs = governance.inputs;
    this.#assertGovernanceBinding = governance.assertSelection;
    const loaded = getConfigBindings(config);
    this.#bindings = new Map(
      this.#inputs
        .keys()
        .map((file): [string, string] => [
          file,
          loaded?.get(file) ?? analysisHash(pathBinding(file)),
        ]),
    );
    this.#evidence = configModuleEvidence(config, this.#inputs, this.#bindings);
  }
  get metrics(): Readonly<Record<string, number>> {
    return this.#evidence.metrics;
  }
  snapshot(previous?: ConfigModuleSnapshot): ConfigModuleSnapshot {
    return this.#boundSnapshot === undefined
      ? (this.#snapshot ?? this.capture(previous))
      : this.#boundSnapshot;
  }
  capture(previous?: ConfigModuleSnapshot): ConfigModuleSnapshot {
    if (this.#boundSnapshot !== undefined) return this.#boundSnapshot;
    // The current region inventory qualifies governance changes per project. Explicit config inputs retain global authority.
    const governanceFiles = new Set([
      this.#config.governanceRoot.manifestPath,
      path.join(this.#config.rootDir, 'pnpm-workspace.yaml'),
    ]);
    this.#snapshot = captureConfigModuleSnapshot(
      this.#evidence,
      previous,
      governanceFiles,
    );
    warnConfigModuleCoverage(this.#evidence, this.#snapshot);
    return this.#snapshot;
  }
  assertStable(): void {
    assertExecutionConfigVersion(this.#config, this.#executionVersion);
    this.#assertGovernanceBinding();
    if (this.#isDaemonSlice) return;
    new PathBindingReplay({ reuseLeafBindings: true }).run(() => {
      for (const [file, text] of this.#inputs)
        assertInputStable(
          { file, text, binding: this.#bindings.get(file) },
          this.#evidence,
        );
      assertConfigRequestBindings(this.#evidence);
    });
  }
}

export interface DaemonConfigHashResult {
  readonly configHash: string;
  readonly effectiveVersion: string | undefined;
  readonly qualified: boolean;
  readonly snapshot: ConfigModuleSnapshot;
}

/**
Compute the single-slot daemon configuration root-gate hash by combining the
persistent-cache `ConfigModuleSnapshot` (content hashes, symlink bindings,
resolution edges, and explicit `cache.dependencies`, excluding pure mtime)
with `effectiveConfigVersion` (which strips `concurrency` and plugin functions).
Returns a unique unqualified token when the module snapshot is incomplete or
non-plugin configuration is not pure data.
*/
export function computeDaemonConfigHash(
  config: ResolvedLiminaConfig,
  observation?: ConfigObservation,
): DaemonConfigHashResult {
  const snapshot = (observation ?? new ConfigObservation(config)).snapshot();
  const effectiveVersion = effectiveConfigVersion(config);
  if (effectiveVersion === undefined || !snapshot.complete) {
    return {
      configHash: `unqualified:${randomUUID()}`,
      effectiveVersion,
      qualified: false,
      snapshot,
    };
  }
  const normalizedSnapshot = {
    dependencies: snapshot.dependencies,
    files: snapshot.files.map((file) => ({
      binding: file.binding,
      contentHash: file.contentHash,
      format: file.format,
      kind: file.metadata.kind,
      loadedSourceHash: file.loadedSource?.contentHash,
      logicalBinding: file.logicalBinding,
      logicalPath: file.logicalPath,
      path: file.path,
      role: file.role,
      sourceKind: file.sourceKind,
    })),
    loader: snapshot.loader,
    resolutions: snapshot.resolutions,
  };
  const configHash = analysisHash([
    'daemon-config-hash-v1',
    config.configPath,
    config.rootDir,
    config.governanceRoot,
    effectiveVersion,
    normalizedSnapshot,
  ]);
  return { configHash, effectiveVersion, qualified: true, snapshot };
}

export function prepareDaemonConfigTransfer(
  config: ResolvedLiminaConfig,
  observation?: ConfigObservation,
): (DaemonConfigHashResult & { readonly payload: Buffer }) | undefined {
  const computed = computeDaemonConfigHash(config, observation);
  if (computed.effectiveVersion === undefined) return undefined;
  const payload = transferConfig(config, {
    configHash: computed.configHash,
    configModules: computed.snapshot,
    effectiveVersion: computed.effectiveVersion,
  });
  return payload === undefined ? undefined : { ...computed, payload };
}
interface ObservedInput {
  file: string;
  text: string | null;
  binding: string | undefined;
}
function assertInputStable(
  input: ObservedInput,
  evidence: ConfigModuleEvidence,
): void {
  evidence.metrics.executionValidationReads =
    (evidence.metrics.executionValidationReads ?? 0) + 1;
  const isCurrent = [
    isCurrentContent(input, evidence),
    analysisHash(pathBinding(input.file)) === input.binding,
  ].every(Boolean);
  if (!isCurrent)
    throw new Error(
      `Limina configuration or governance root changed during execution: ${input.file}. Run the command again to load the new configuration.`,
    );
}
function isCurrentContent(
  input: ObservedInput,
  evidence: ConfigModuleEvidence,
): boolean {
  const bytes = evidence.bytes.get(input.file);
  return bytes === undefined
    ? readConfigInput(input.file) === input.text
    : isCurrentBytes(input.file, bytes);
}
function isCurrentBytes(file: string, bytes: Buffer): boolean {
  return currentBytes(file)?.equals(bytes) ?? false;
}
function currentBytes(file: string): Buffer | undefined {
  try {
    return readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function executionConfigVersion(
  config: ResolvedLiminaConfig,
): string | undefined {
  return invocationDataVersion({
    rootDir: config.rootDir,
    configPath: config.configPath,
    graph: config.graph,
    regions: config.regions,
  });
}
function assertExecutionConfigVersion(
  config: ResolvedLiminaConfig,
  expected: string | undefined,
): void {
  if (expected === undefined || executionConfigVersion(config) !== expected)
    throw new Error(
      'Execution governance configuration changed or cannot be qualified.',
    );
}
