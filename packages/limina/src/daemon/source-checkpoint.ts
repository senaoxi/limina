import { isSourceKnipEnabled } from '#config/runner';
import { currentProfile } from '../application/analysis/observability';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import { InputCheckpoint } from '../core/analysis-cache/input-checkpoint';
import { profileSnapshot } from '../core/analysis-cache/profile-decisions';
import type {
  BatchChanges,
  ProjectVersion,
} from '../core/analysis-cache/project-batch';
import {
  isolatedOwners,
  type SourceImportMoves,
} from '../core/analysis-cache/source-impact';
import { nativeCompilerPathPolicy } from '../core/typescript-semantic/compiler-path-key';
import type { ComputedSnapshot } from './compute-service';
import { areStampsCurrent, statStamp } from './governance-data';

export interface SourceAdvance {
  readonly checkpoint: SourceCheckpoint;
  readonly directory: Map<string, string>;
  readonly affected: ReadonlySet<string>;
  readonly moves: SourceImportMoves;
  commit(): void;
}

export class SourceCheckpoint {
  static capture(
    snapshot: ComputedSnapshot,
    projects: ProjectVersion,
    observed: Map<string, string>,
    directories: readonly string[],
    ownedArtifacts?: ReadonlySet<string>,
    previous?: SourceCheckpoint,
  ): SourceCheckpoint | undefined {
    const cache = snapshot.preflight.getAnalysisCache()?.cache;
    if (
      !cache?.allowResidentReuse ||
      cache.hasIncompleteNativeCollection ||
      cache.inputs.toolchainChanged ||
      !snapshot.preflight.providers.projectDependencies
        .lockedWorkspaceSourceBoundary?.sourceConfigCoverage ||
      isSourceKnipEnabled(snapshot.config)
    )
      return undefined;
    const stamps = new Map(observed);
    for (const file of directories) {
      if (stamps.has(file)) continue;
      // The validated listing already has this directory's identity and
      // timestamps. Reuse its prior digest only for that exact listing.
      const prior = previous && previous.#stamps.get(file);
      const listing = snapshot.workspaceContext.descriptorStamps?.get(file);
      const [id, times] = prior?.split('|', 2) ?? [];
      stamps.set(
        file,
        listing && id && times && `${id}:${times}` === `d:${listing}`
          ? prior!
          : statStamp(file, prior),
      );
    }
    const inputs = InputCheckpoint.capture(cache, stamps, ownedArtifacts);
    return inputs
      ? new SourceCheckpoint(
          snapshot.changeVersion,
          isolatedOwners(projects),
          inputs,
          stamps,
        )
      : undefined;
  }

  readonly #owners: ReadonlyMap<string, string>;
  readonly #inputs: InputCheckpoint;
  readonly #stamps: Map<string, string>;
  readonly version: number;

  private constructor(
    version: number,
    owners: ReadonlyMap<string, string>,
    inputs: InputCheckpoint,
    stamps: Map<string, string>,
  ) {
    this.version = version;
    this.#owners = owners;
    this.#inputs = inputs;
    this.#stamps = stamps;
  }

  // Only a new receipt needs all of the original physical evidence.
  current(): boolean {
    return areStampsCurrent(this.#stamps) && this.#inputs.current();
  }

  async advance(
    snapshot: ComputedSnapshot,
    changes: BatchChanges & { version: number },
    directory: ReadonlyMap<string, string>,
    signal: AbortSignal,
  ): Promise<SourceAdvance | undefined> {
    const controller = snapshot.preflight.getAnalysisCache();
    const boundary =
      snapshot.preflight.providers.projectDependencies
        .lockedWorkspaceSourceBoundary;
    if (
      !controller ||
      !boundary ||
      changes.overflow ||
      !changes.contentOnly ||
      changes.files.length === 0 ||
      changes.directories?.length
    )
      return undefined;
    const key = nativeCompilerPathPolicy().key;
    const affected = new Map<string, Set<string>>();
    const stamps = new Map(this.#stamps);
    const nextDirectory = new Map(directory);
    for (const file of changes.files) {
      const config = this.#owners.get(key(file));
      const before = stamps.get(file);
      if (
        !config ||
        !before?.startsWith('f:') ||
        directory.get(file) !== before
      )
        return undefined;
      const after = statStamp(file);
      if (
        !after.startsWith('f:') ||
        !after.startsWith(`${before.split(':', 3).join(':')}:`)
      )
        return undefined;
      stamps.set(file, after);
      nextDirectory.set(file, after);
      const roots = affected.get(config) ?? new Set<string>();
      roots.add(file);
      affected.set(config, roots);
    }
    // A complete parent can hold the same source text in a generated
    // project's own page. Its Checker observations cannot be transferred.
    const retire = new Set<string>();
    const { configToOutputBuild, sourceToDts } = snapshot.graph;
    for (const config of affected.keys()) {
      for (const projects of configToOutputBuild.values()) {
        const output = projects.get(config);
        if (output && output.path !== config) retire.add(output.path);
      }
      for (const projects of sourceToDts.values()) {
        const declaration = projects.get(config);
        if (declaration && declaration !== config) retire.add(declaration);
      }
    }
    const staged = await controller.stageSourceChanges(
      boundary,
      affected,
      retire,
      signal,
    );
    if (!staged) return undefined;
    const next = new SourceCheckpoint(
      changes.version,
      this.#owners,
      this.#inputs,
      stamps,
    );
    snapshot.preflight.assertExecutionConfigurationStable();
    if (
      !profileSnapshot(
        'snapshot.source-publication',
        // This advances only a read-only projection. The selected epoch
        // qualified its reads. Recheck the changed bindings, then the
        // session checks their bytes and journal immediately before commit.
        () =>
          changes.files.every((file) => statStamp(file) === stamps.get(file)),
      )
    )
      throw new AnalysisInputDriftError(snapshot.config.rootDir);
    currentProfile()?.metric(
      'snapshot.source-checkpoint.paths',
      ['invocation'],
      'calls',
      changes.files.length,
    );
    return {
      checkpoint: next,
      directory: nextDirectory,
      affected: new Set(affected.keys()),
      ...staged,
    };
  }
}
