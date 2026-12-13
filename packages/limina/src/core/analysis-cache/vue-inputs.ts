import type { VueProjectSemanticIdentity } from '#checkers';
import { normalizeAbsolutePath } from '#utils/path';
import type ts from 'typescript';
import type { InputDependency } from './contracts';
import { analysisHash } from './identity';
import { inputStat } from './input-state';
import type { AnalysisInputs } from './inputs';
import { QueryTrace } from './query-trace';
import type { VueDeclarationCoverageReceipt } from './vue-contracts';
import type { VueModuleReplay } from './vue-module-replay';
import { observeVueTools } from './vue-toolchain-inputs';

export class VueInputTrace extends QueryTrace {
  #resolution: { trace: QueryTrace; members: Set<string> } | undefined;
  readonly #configPaths: Set<string>;
  readonly #scriptDeps = new Map<
    string,
    readonly [InputDependency, InputDependency]
  >();
  readonly members: Set<string> = new Set<string>();
  readonly generated: Record<string, string> = {};
  readonly declarationCoverage: Record<string, VueDeclarationCoverageReceipt> =
    {};
  moduleReplay: VueModuleReplay | undefined;

  constructor(inputs: AnalysisInputs, identity: VueProjectSemanticIdentity) {
    super(inputs);
    this.#configPaths = new Set(
      identity.configClosure.map((entry) =>
        normalizeAbsolutePath(entry.filePath),
      ),
    );
    inputs.observeConfig(identity.configClosure);
    for (const entry of identity.configClosure) {
      this.add(entry.filePath, 'config-mtime');
      this.add(entry.filePath, 'binding');
    }
    for (const file of identity.fileNames) {
      this.add(file, 'content');
      this.add(file, 'binding');
    }
    observeVueTools(identity, this);
  }

  #realpath(
    base: typeof ts.sys,
    host: ts.ModuleResolutionHost,
    file: string,
  ): string {
    return inputStat(file) === undefined
      ? this.#missingRealpath(base, file)
      : host.realpath!(file);
  }

  #missingRealpath(base: typeof ts.sys, file: string): string {
    // Volar resolves synthetic .d.vue.ts paths through TypeScript's lexical
    // fallback. Persist physical absence and bindings, not a synthetic path
    // as a successful filesystem realpath observation.
    this.add(file, 'binding');
    this.add(file, 'realpath');
    const resolved = base.realpath?.(file);
    if (!isLexicalRealpath(file, resolved)) this.#markIncomplete();
    return resolved ?? file;
  }

  #markIncomplete(): void {
    this.complete = false;
    if (this.#resolution !== undefined) this.#resolution.trace.complete = false;
  }

  #observeScript(file: string): readonly [InputDependency, InputDependency] {
    let dependencies = this.#scriptDeps.get(file);
    if (dependencies === undefined) {
      const normalized = normalizeAbsolutePath(file);
      const kind = this.#configPaths.has(normalized)
        ? 'config-mtime'
        : normalized.endsWith('/package.json')
          ? 'manifest'
          : 'content';
      dependencies = [
        this.inputs.observe(file, kind),
        this.inputs.observe(file, 'binding'),
      ];
      this.#scriptDeps.set(file, dependencies);
    }
    this.record(dependencies[0]);
    this.record(dependencies[1]);
    return dependencies;
  }

  declarationLoadingDecision(
    file: string,
    decision: VueDeclarationCoverageReceipt,
  ): void {
    const normalized = normalizeAbsolutePath(file);
    this.declarationCoverage[normalized] = decision;
    this.add(normalized, 'binding');
    // An external declaration can change without moving. Keep the direct
    // target's timestamp even when the graph skips its script and imports.
    if (!decision.allowed && decision.state === 'uncovered')
      this.add(normalized, 'affecting-mtime');
  }

  protected override record(dependency: InputDependency): void {
    super.record(dependency);
    this.#resolution?.trace.dependencies.set(dependency.inputId, dependency);
  }

  collectResolution<T>(collect: () => T): {
    result: T;
    trace: QueryTrace;
    members: string[];
  } {
    const trace = new QueryTrace(this.inputs);
    const members = new Set<string>();
    this.#resolution = { trace, members };
    try {
      return { result: collect(), trace, members: [...members] };
    } finally {
      this.#resolution = undefined;
    }
  }

  member(file: string): void {
    this.members.add(file);
    this.#resolution?.members.add(file);
  }

  retainResolution(
    dependencies: readonly InputDependency[],
    members: readonly string[],
  ): void {
    for (const member of members) this.member(member);
    for (const dependency of dependencies) this.record(dependency);
    this.inputs.consume(dependencies);
  }

  script(file: string): void {
    this.#observeScript(file);
  }

  system(base: typeof ts.sys): typeof ts.sys {
    const host = this.host(base);
    // Synchronous context-local read memo: Volar module-resolution replay
    // clears TypeScript's resolution cache on misses, re-probing the same
    // paths hundreds of times in one synchronous pass. Every cached hit still
    // replays its exact InputDependencies into the active trace, and epoch
    // stability checks still validate every physical input at epoch end.
    const fileExistsCache = new Map<
      string,
      { value: boolean; dependencies: readonly InputDependency[] }
    >();
    const directoryExistsCache = new Map<
      string,
      { value: boolean; dependencies: readonly InputDependency[] }
    >();
    const directoriesCache = new Map<
      string,
      { value: readonly string[]; dependencies: readonly InputDependency[] }
    >();
    const realpathCache = new Map<
      string,
      {
        value: string;
        dependencies: readonly InputDependency[];
        isIncomplete: boolean;
      }
    >();
    const readFileCache = new Map<
      string,
      {
        value: string | undefined;
        isPresent: boolean;
        dependencies: readonly InputDependency[];
      }
    >();
    return {
      ...base,
      ...host,
      fileExists: (file) => {
        const cached = fileExistsCache.get(file);
        if (cached !== undefined) {
          for (const dependency of cached.dependencies) this.record(dependency);
          return cached.value;
        }
        const isExisting = base.fileExists(file);
        if (!isExisting) {
          const absent = this.inputs.observeAbsent(file);
          if (absent !== undefined) {
            const dependencies = [absent];
            this.record(absent);
            fileExistsCache.set(file, { value: false, dependencies });
            return false;
          }
        }
        const binding = this.inputs.observe(file, 'binding');
        const fileDependency = this.inputs.structural(file, 'file', isExisting);
        const dependencies = [binding, fileDependency];
        this.record(binding);
        this.record(fileDependency);
        fileExistsCache.set(file, {
          value: isExisting,
          dependencies,
        });
        return isExisting;
      },
      directoryExists: (file) => {
        if (base.directoryExists === undefined)
          return host.directoryExists!(file);
        const cached = directoryExistsCache.get(file);
        if (cached !== undefined) {
          for (const dependency of cached.dependencies) this.record(dependency);
          return cached.value;
        }
        const isExisting = base.directoryExists(file);
        if (!isExisting) {
          const absent = this.inputs.observeAbsent(file);
          if (absent !== undefined) {
            const dependencies = [absent];
            this.record(absent);
            directoryExistsCache.set(file, { value: false, dependencies });
            return false;
          }
        }
        const dependencies: InputDependency[] = [];
        if (
          file === 'node_modules' ||
          file.endsWith('/node_modules') ||
          file.endsWith(String.raw`\node_modules`)
        )
          dependencies.push(this.inputs.observe(file, 'directory-identity'));
        if (isExisting) dependencies.push(this.inputs.observe(file, 'binding'));
        dependencies.push(
          this.inputs.structural(file, 'directory', isExisting),
        );
        for (const dependency of dependencies) this.record(dependency);
        directoryExistsCache.set(file, { value: isExisting, dependencies });
        return isExisting;
      },
      getDirectories: (file) => {
        if (base.getDirectories === undefined)
          return host.getDirectories!(file);
        const cached = directoriesCache.get(file);
        if (cached !== undefined) {
          for (const dependency of cached.dependencies) this.record(dependency);
          return [...cached.value];
        }
        const value = base.getDirectories(file);
        const dependencies = [
          this.inputs.structural(file, 'directories', value),
          this.inputs.observe(file, 'binding'),
        ];
        for (const dependency of dependencies) this.record(dependency);
        directoriesCache.set(file, { value, dependencies });
        return [...value];
      },
      realpath: (file) => {
        const cached = realpathCache.get(file);
        if (cached !== undefined) {
          for (const dependency of cached.dependencies) this.record(dependency);
          if (cached.isIncomplete) this.#markIncomplete();
          return cached.value;
        }
        const wasComplete = this.complete;
        const collected = new Map<string, InputDependency>();
        const previousResolution = this.#resolution;
        const captureTrace = new QueryTrace(this.inputs);
        this.#resolution = { trace: captureTrace, members: new Set() };
        let value: string;
        try {
          value = this.#realpath(base, host, file);
        } finally {
          this.#resolution = previousResolution;
        }
        const isIncomplete =
          !captureTrace.complete || (wasComplete && !this.complete);
        for (const [id, dependency] of captureTrace.dependencies) {
          collected.set(id, dependency);
          previousResolution?.trace.dependencies.set(id, dependency);
        }
        if (isIncomplete && previousResolution !== undefined)
          previousResolution.trace.complete = false;
        realpathCache.set(file, {
          value,
          dependencies: collected.values().toArray(),
          isIncomplete,
        });
        return value;
      },
      readFile: (file) => {
        const cached = readFileCache.get(file);
        if (cached !== undefined) {
          for (const dependency of cached.dependencies) this.record(dependency);
          if (cached.isPresent) this.member(file);
          return cached.value;
        }
        const value = base.readFile(file);
        if (value === undefined) {
          const absent = this.inputs.observeAbsent(file);
          if (absent !== undefined) {
            this.record(absent);
            readFileCache.set(file, {
              value: undefined,
              isPresent: false,
              dependencies: [absent],
            });
            return value;
          }
        }
        const dependencies = this.#observeScript(file);
        const isPresent = value !== undefined;
        if (isPresent) this.member(file);
        readFileCache.set(file, { value, isPresent, dependencies });
        return value;
      },
      getFileSize:
        base.getFileSize === undefined
          ? undefined
          : (file) => {
              this.add(file, 'content');
              return base.getFileSize!(file);
            },
      readDirectory: (...arguments_) => {
        // No unobserved directory enumeration can grant a complete receipt.
        this.#markIncomplete();
        return base.readDirectory(...arguments_);
      },
    } as typeof ts.sys;
  }

  generatedScript(file: string, value: unknown): void {
    this.generated[file] = analysisHash(value);
  }
}

function isLexicalRealpath(
  file: string,
  resolved: string | undefined,
): boolean {
  return (
    resolved !== undefined &&
    normalizeAbsolutePath(resolved) === normalizeAbsolutePath(file)
  );
}
