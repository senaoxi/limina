import { isNativeTypeScriptProjectInput } from '#checkers';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { analysisHash } from '#utils/analysis-hash';
import { liveConfigFileStamp } from '#utils/config-file-stamp';
import {
  isPathInsideDirectory,
  normalizeAbsolutePath,
  toPosixPath,
} from '#utils/path';
import { lstatSync, watch } from 'node:fs';
import path from 'pathe';
import ts from 'typescript';
import {
  getObservedGraphInputPaths,
  getRemoteGraphExecutionInputData,
} from '../../core/analysis-cache/execution-inputs';
import { extractFileDependencyFacts } from '../../core/typescript-semantic/file-dependency-facts';
import { createOutputMatcher } from '../../core/workspace/validated/descriptors/stability';
import type { LiminaPreflightManager } from '../../preflight';
import { isDeclarationInputFile } from '../output/plan';

function inputVersion(file: string): string | undefined {
  const stamp = liveConfigFileStamp(file);
  if (stamp !== undefined) return stamp;
  const text = ts.sys.readFile(file);
  return text === undefined ? undefined : analysisHash(text);
}

function requestSignature(
  file: string,
  preflight?: LiminaPreflightManager,
): string | undefined {
  let facts = preflight
    ?.getAnalysisCache()
    ?.cache.readFileDependencyFacts(file);
  if (facts === undefined) {
    const text = ts.sys.readFile(file);
    if (text === undefined) return undefined;
    facts = extractFileDependencyFacts(file, text, analysisHash(text));
  }
  return analysisHash([
    facts.externalModule,
    facts.containsJsx,
    facts.jsxRuntime,
    facts.noDefaultLib,
    facts.libraries,
    facts.requests.map(({ occurrence, ...request }) => [
      occurrence.kind,
      occurrence.specifier,
      request,
    ]),
  ]);
}

function* observedInputs(
  graph: GeneratedTsconfigGraphResult,
): Iterable<string> {
  const local = getObservedGraphInputPaths(graph);
  if (local) yield* local;
  const remote = getRemoteGraphExecutionInputData(graph);
  if (remote) {
    for (const paths of remote.bySourceConfig.values()) yield* paths;
  }
}

function declarationVersion(file: string): string | undefined {
  const text = ts.sys.readFile(file);
  return text === undefined ? undefined : analysisHash(text);
}

export class ManagedWatchInputs {
  readonly #members = new Map<string, string | undefined>();
  readonly #edited = new Set<string>();
  #isOutput = createOutputMatcher([]);
  readonly #declarations = new Map<string, string | undefined>();
  #requiresReplan = false;

  #directoryChanged(file: string): boolean {
    try {
      const entry = lstatSync(file, { throwIfNoEntry: false });
      return (
        entry?.isDirectory() ??
        this.#members
          .keys()
          .some((member) => isPathInsideDirectory(member, file))
      );
    } catch {
      return true;
    }
  }

  observe(root: string, notify: () => void): ReturnType<typeof watch> {
    return watch(root, { recursive: true }, (event, name) => {
      if (name === null) {
        this.#requiresReplan = true;
      } else {
        if (
          /(?:^|\/)(?:\.git|\.limina|node_modules)(?:\/|$)/u.test(
            toPosixPath(name),
          )
        )
          return;
        const file = normalizeAbsolutePath(path.join(root, name));
        if (this.#isOutput(file)) {
          // Re-emitting identical declarations must not restart the producer.
          if (
            !this.#declarations.has(file) ||
            this.#declarations.get(file) === declarationVersion(file)
          )
            return;
          this.#edited.add(file);
        } else if (this.#members.has(file)) this.#edited.add(file);
        else if (
          isNativeTypeScriptProjectInput(file) ||
          /\.(?:astro|jsonc|svelte|vue|ya?ml)$/iu.test(file) ||
          (event === 'rename' && this.#directoryChanged(file))
        ) {
          this.#requiresReplan = true;
        } else return;
      }
      notify();
    });
  }

  capture(
    preflight: LiminaPreflightManager,
    graph: GeneratedTsconfigGraphResult,
    outputRoots: readonly string[],
  ): void {
    this.#isOutput = createOutputMatcher(outputRoots);
    this.#declarations.clear();
    if (outputRoots.length > 0) {
      for (const file of observedInputs(graph)) {
        if (
          isDeclarationInputFile(file) &&
          this.#isOutput(file) &&
          !this.#declarations.has(file)
        )
          this.#declarations.set(file, declarationVersion(file));
      }
    }
    this.#members.clear();
    for (const units of graph.governedSources.values()) {
      for (const unit of units.values()) {
        for (const file of unit.ownedFileNames) {
          if (this.#members.has(file)) continue;
          const signature =
            /\.json$/iu.test(file) || !isNativeTypeScriptProjectInput(file)
              ? undefined
              : requestSignature(file, preflight);
          this.#members.set(file, signature);
        }
      }
    }
  }

  invalidate(): void {
    this.#requiresReplan = true;
  }

  captureStartup(): () => boolean {
    const declarations = new Map(this.#declarations);
    const versions = new Map(
      this.#members.keys().map((file) => [file, inputVersion(file)] as const),
    );
    return () => {
      const hasDrift =
        versions
          .entries()
          .some(([file, version]) => inputVersion(file) !== version) ||
        declarations
          .entries()
          .some(([file, version]) => declarationVersion(file) !== version);
      versions.clear();
      declarations.clear();
      return hasDrift;
    };
  }

  takeChange(): 'incremental' | 'replan' | 'removed' | 'declaration' {
    let requiresReplan = this.#requiresReplan;
    this.#requiresReplan = false;
    try {
      if (this.#edited.keys().some((file) => this.#declarations.has(file)))
        return 'declaration';
      for (const file of this.#edited) {
        if (!ts.sys.fileExists(file)) return 'removed';
        const signature = this.#members.get(file);
        requiresReplan ||=
          signature === undefined || requestSignature(file) !== signature;
      }
      return requiresReplan ? 'replan' : 'incremental';
    } finally {
      this.#edited.clear();
    }
  }
}
