import type { ResolvedLiminaInputs } from '#config/runner';
import {
  observeAnalysisRead,
  readAnalysisFileDigest,
  readAnalysisInput,
} from '#utils/analysis-input';
import { configFileStamp, readStampedConfig } from '#utils/config-file-stamp';
import {
  hasActivePathBindingReplay,
  PathBindingReplay,
} from '#utils/path-binding';
import { readReplayStat } from '#utils/physical-file-identity';
import { residentAnalysis } from '#utils/resident-analysis';
import path from 'pathe';
import ts from 'typescript';
import { currentProfile } from '../../application/analysis/observability';
import { svelteSourceMembership } from '../../checker/svelte-source-membership';
import { observeWork, profileContextScope } from '../analysis-profile';
import type {
  FrameworkCapabilityDescriptor,
  GovernedSourceUnit,
  PreparedTsconfigGraph,
  SourceProject,
} from '../build-graph/types';
import type { ImportRecord } from '../import-analysis/records';
import type { ImportAnalysisContext } from '../import-analysis/types';
import { traceProgramCreation } from '../incremental-program';
import type { ReferenceGraphFacts } from '../project-dependencies/reference-facts';
import { observeNativeHostInputs } from '../typescript-semantic/native-host-inputs';
import { observedResolutionHost } from '../typescript-semantic/observed-resolution-host';
import {
  VirtualResolutionInputs,
  withVirtualResolutionFiles,
} from '../typescript-semantic/virtual-resolution-host';
import { recordBatchProgram } from './batch-observation';
import {
  EpochInputs,
  preparePhysicalTypeScriptContentObservation,
} from './epoch-inputs';
import {
  collectFrameworkConfigInputs,
  type FrameworkConfigLoads,
} from './framework-config-inputs';
import { collectFrameworkProgramReads } from './framework-program-reads';
import {
  type FrameworkTools,
  observeFrameworkTools,
  readFrameworkTools,
} from './framework-tools';
import type { NativeAnalysisCache } from './native-cache';
import {
  DirectoryChildrenReplay,
  hasActiveDirectoryChildrenReplay,
} from './negative-probe';

const defaultTypeScriptFileExists = ts.sys.fileExists;

interface QualifiedTools {
  tools: FrameworkTools;
  inputs?: EpochInputs;
}
const toolInputs = new WeakMap<
  EpochInputs,
  Map<string, QualifiedTools | undefined>
>();
const scopes = new WeakMap<GovernedSourceUnit, EpochInputs | Error>();
// Managed refresh keeps the original configuration proof within this invocation.
// Reloading CommonJS would reuse its module cache rather than establish fresh evidence.
const configLoads = new WeakMap<ResolvedLiminaInputs, FrameworkConfigLoads>();
function frameworkConfigLoads(
  config: ResolvedLiminaInputs,
): FrameworkConfigLoads {
  const loads = configLoads.get(config) ?? new Map();
  configLoads.set(config, loads);
  return loads;
}
interface FrameworkInput {
  cache?: NativeAnalysisCache;
  source: GovernedSourceUnit;
  project: SourceProject;
  analysis: ImportAnalysisContext;
}
type ContentMemo = Map<
  string,
  ReturnType<typeof preparePhysicalTypeScriptContentObservation>
>;
const stampedContentMemos = new WeakMap<EpochInputs, ContentMemo>();

function contentMemoForEpoch(epoch: EpochInputs | undefined): ContentMemo {
  if (epoch === undefined) return new Map();
  let memo = stampedContentMemos.get(epoch);
  if (memo === undefined) {
    memo = new Map();
    stampedContentMemos.set(epoch, memo);
  }
  return memo;
}

function readContent(file: string, memo?: ContentMemo): string | undefined {
  const cached = memo?.get(file);
  if (
    cached !== undefined &&
    readStampedConfig(file, () => cached.value, cached.configStamp)
      .configStamp !== undefined
  ) {
    cached.observe();
    return cached.value;
  }
  const observation = preparePhysicalTypeScriptContentObservation(
    file,
    configFileStamp(file),
  );
  observation.observe();
  if (observation.configStamp !== undefined) memo?.set(file, observation);
  return observation.value;
}

function isFrameworkComponent(file: string): boolean {
  return /\.(?:svelte|astro)$/u.test(file);
}

function collectFrameworkImports(
  input: FrameworkInput,
  file: string,
  ownedFiles: ReadonlySet<string>,
  observeImport: (record: ImportRecord) => void,
  alreadyRead: ReadonlySet<string>,
  contentMemo: ContentMemo,
): string[] {
  const execution = input.project.executionConfig;
  const virtualFiles = execution?.virtualFiles ?? input.project.virtualFiles;
  if (!virtualFiles?.has(file) && !alreadyRead.has(file))
    readContent(file, contentMemo);
  if (!isFrameworkComponent(file)) return [];
  if (
    input.cache !== undefined &&
    !virtualFiles?.has(file) &&
    (ts.sys.fileExists === defaultTypeScriptFileExists
      ? (readReplayStat(file)?.isFile() ?? false)
      : ts.sys.fileExists(file))
  ) {
    const { inputs } = input.cache;
    if (ownedFiles.has(file))
      readAnalysisInput(file, () => inputs.sourceDigest(file), 'source-digest');
    else readAnalysisFileDigest(file);
  }
  const { source } = input;
  const preparation = input.analysis.prepareCheckerSemanticDependencies({
    filePath: file,
    context: {
      ...source.context,
      configPath: source.configPath,
      resolverConfigPath: execution?.configPath ?? source.configPath,
      semanticFamily: source.semanticAuthority.family,
      svelteSemanticProject: source.svelteSemanticProject,
      astroSemanticProject: source.astroSemanticProject,
    },
  });
  if (preparation.kind === 'unsupported') throw new Error(preparation.reason);
  return preparation.facts.flatMap((fact) => {
    observeImport(fact.importRecord);
    return fact.target === null ? [] : [fact.target.resolvedFileName];
  });
}
function collectFrameworkClosure(
  input: FrameworkInput,
  roots: Set<string>,
  observeImport: (record: ImportRecord) => void,
  alreadyRead: ReadonlySet<string>,
  contentMemo: ContentMemo,
): void {
  const pending = [...roots];
  const ownedFiles = new Set(input.source.ownedFileNames);
  const visited = new Set<string>();
  while (pending.length > 0) {
    const file = pending.shift()!;
    if (visited.has(file)) continue;
    visited.add(file);
    const targets = collectFrameworkImports(
      input,
      file,
      ownedFiles,
      observeImport,
      alreadyRead,
      contentMemo,
    );
    addRoots(roots, targets);
    pending.push(...targets);
  }
}
function collectConsumption(
  input: FrameworkInput,
  result: Pick<ReferenceGraphFacts, 'dependencies' | 'observations'>,
  alreadyRead: ReadonlySet<string>,
  contentMemo: ContentMemo,
): void {
  const execution = input.project.executionConfig;
  const options = execution?.options ?? input.project.options;
  const virtualFiles = execution?.virtualFiles ?? input.project.virtualFiles;
  const resolverConfigPath = execution?.configPath ?? input.project.configPath;
  let resolutionHost: ts.ModuleResolutionHost | undefined;
  let resolutionCache: ts.ModuleResolutionCache | undefined;
  const seenImports = new Set<string>();
  const observeImport = (record: ImportRecord) => {
    const importKey = `${record.filePath}\0${record.specifier}`;
    if (seenImports.has(importKey)) return;
    seenImports.add(importKey);
    if (resolutionHost === undefined) {
      resolutionHost = withVirtualResolutionFiles(
        observedResolutionHost(ts, resolverConfigPath),
        virtualFiles,
      );
      resolutionCache = ts.createModuleResolutionCache(
        path.dirname(resolverConfigPath),
        (fileName) =>
          ts.sys.useCaseSensitiveFileNames ? fileName : fileName.toLowerCase(),
        options,
      );
    }
    ts.resolveModuleName(
      record.specifier,
      record.filePath,
      options,
      resolutionHost,
      resolutionCache,
    );
  };
  const roots = new Set([
    ...input.project.fileNames,
    ...result.dependencies.map((dependency) => dependency.resolvedFilePath),
  ]);
  for (const entry of [...result.dependencies, ...result.observations])
    if ('importRecord' in entry) observeImport(entry.importRecord);
  collectFrameworkClosure(
    input,
    roots,
    observeImport,
    alreadyRead,
    contentMemo,
  );
  const nonFrameworkRoots = [...roots].filter(
    (file) => !/\.(?:svelte|astro|vue)$/u.test(file),
  );
  if (
    (virtualFiles === undefined || virtualFiles.size === 0) &&
    input.source.semanticAuthority.family === 'astro' &&
    input.source.astroSemanticProject !== undefined &&
    input.analysis.replayAstroProgramReads?.(
      input.source.astroSemanticProject,
      nonFrameworkRoots,
      path.dirname(ts.getDefaultLibFilePath(options)),
    )
  ) {
    return;
  }
  if (nonFrameworkRoots.length === 0) return;
  const physicalHost = ts.createCompilerHost(options);
  physicalHost.jsDocParsingMode = ts.JSDocParsingMode.ParseForTypeErrors;
  observeNativeHostInputs(physicalHost, true);
  physicalHost.readFile = (file) =>
    readContent(file, roots.has(file) ? contentMemo : undefined);
  const cache =
    execution || input.source.semanticAuthority.family === 'astro'
      ? input.cache
      : undefined;
  const overlayReads =
    virtualFiles?.size && cache?.allowResidentReuse && residentAnalysis()
      ? new VirtualResolutionInputs()
      : undefined;
  const host = withVirtualResolutionFiles(physicalHost, virtualFiles, [], {
    overlay: overlayReads,
  });
  host.getSourceFile = (file, languageVersionOrOptions) => {
    const text = host.readFile(file);
    return text === undefined
      ? undefined
      : ts.createSourceFile(file, text, languageVersionOrOptions);
  };
  const observer = currentProfile();
  const scope = profileContextScope(observer, {
    instance: input.source,
    configPath: input.source.configPath,
    checker: input.source.primaryCheckerName,
    provider: 'typescript',
    role: 'execution-inputs',
  });
  // Input-only Program: no Native facts, project references or execution targets are produced.
  const request = {
    rootNames: nonFrameworkRoots,
    options,
    host,
  };
  collectFrameworkProgramReads(
    {
      ...request,
      cache,
      configPath: resolverConfigPath,
      virtualFiles,
      overlayReads,
    },
    () =>
      observeWork(
        observer,
        'framework-execution-input-program-create',
        () => {
          recordBatchProgram();
          return traceProgramCreation(
            () => ({
              category: 'framework',
              config: input.source.configPath,
              role: 'execution-inputs',
              roots: request.rootNames,
              pass: 1,
            }),
            () => ts.createProgram(request),
          );
        },
        scope,
      ),
  );
}
function frameworkCapability(
  source: GovernedSourceUnit,
): FrameworkCapabilityDescriptor | undefined {
  const [capability] = source.frameworkCapabilities;
  if (capability === undefined || source.frameworkCapabilities.length !== 1)
    return undefined;
  const promotedChecker = source.frameworkPromotion?.checker;
  if (
    (promotedChecker === 'svelte-check' && capability.family === 'svelte') ||
    (promotedChecker === 'astro' && capability.family === 'astro')
  )
    return capability.packageRootDir === source.packageRootDir
      ? capability
      : undefined;
  const projectRoot =
    source.astroSemanticProject?.seed.packageRootDir ??
    source.svelteSemanticProject?.packageRootDir;
  return capability.packageRootDir === projectRoot &&
    capability.family === source.semanticAuthority.family
    ? capability
    : undefined;
}

function currentTools(
  source: GovernedSourceUnit,
  epoch: EpochInputs,
): QualifiedTools | undefined {
  const capability = frameworkCapability(source);
  if (capability === undefined) return undefined;
  const key = JSON.stringify([capability.family, capability.packageRootDir]);
  let entries = toolInputs.get(epoch);
  if (entries === undefined) {
    entries = new Map();
    toolInputs.set(epoch, entries);
  }
  if (!entries.has(key)) {
    const tools = readFrameworkTools(
      capability.family,
      capability.packageRootDir,
    );
    entries.set(key, tools && { tools });
  }
  const selected = entries.get(key);
  return selected?.tools.isCurrent() ? selected : undefined;
}

export function previousAstroToolInputs(
  epoch: EpochInputs,
  root: string,
  tools: FrameworkTools,
): EpochInputs | undefined {
  const prior = toolInputs.get(epoch)?.get(JSON.stringify(['astro', root]));
  return prior?.tools.identity === tools.identity && prior.tools.isCurrent()
    ? prior.inputs
    : undefined;
}

function collectToolInputs(input: FrameworkInput): QualifiedTools | undefined {
  if (input.cache === undefined) return undefined;
  const selected = currentTools(input.source, input.cache.epoch);
  if (selected === undefined || selected.inputs !== undefined) return selected;
  const inputs = new EpochInputs();
  try {
    inputs.run(() => observeFrameworkTools(selected.tools));
    selected.inputs = inputs;
    return selected;
  } catch {
    // The owning Checker retains responsibility for diagnosing its installation.
    return undefined;
  }
}

/**
Source consumption has a transitive scope independent of the bounded compilation-obligation graph.
*/
export function collectFrameworkExecutionInputs<
  T extends Pick<ReferenceGraphFacts, 'dependencies' | 'observations'>,
>(input: FrameworkInput, collect: () => T): T {
  if (input.source.frameworkCapabilities.length === 0) return collect();
  const inputs = new EpochInputs();
  const tools = collectToolInputs(input);
  const contentMemo = contentMemoForEpoch(input.cache?.epoch);
  let failure: Error | undefined;
  const runCollect = () =>
    inputs.collect(() => {
      tools?.inputs?.publish();
      const alreadyRead = new Set<string>();
      for (const file of input.project.fileNames) {
        readContent(file, contentMemo);
        alreadyRead.add(file);
      }
      const result = collect();
      try {
        if (input.source.semanticAuthority.family === 'svelte') {
          const membership = svelteSourceMembership(input.project.options);
          if (membership === undefined)
            throw new Error(
              `Svelte source root observations are unavailable: ${input.project.configPath}`,
            );
          inputs.run(() => observeAnalysisRead(membership));
        }
        collectConsumption(input, result, alreadyRead, contentMemo);
      } catch (error) {
        failure = asError(error);
      }
      return result;
    });
  const runWithBindings = () =>
    hasActivePathBindingReplay(true)
      ? runCollect()
      : new PathBindingReplay({
          reuseLeafBindings: true,
          reuseAbsentListings: true,
        }).run(runCollect);
  const collection = hasActiveDirectoryChildrenReplay()
    ? runWithBindings()
    : new DirectoryChildrenReplay().run(runWithBindings);
  scopes.set(input.source, failure ?? inputs);
  return collection;
}
export function frameworkExecutionInputs(
  source: GovernedSourceUnit,
): EpochInputs {
  const inputs = scopes.get(source);
  if (inputs instanceof Error) throw inputs;
  if (inputs === undefined)
    throw new Error('Framework consumption observations are unavailable.');
  return inputs;
}

export function peekFrameworkExecutionInputs(
  source: GovernedSourceUnit,
): EpochInputs | undefined {
  const inputs = scopes.get(source);
  return inputs instanceof Error ? undefined : inputs;
}
/**
Keep input provenance when Core publishes a defensive source copy.
*/
export function retainFrameworkExecutionInputs(
  source: GovernedSourceUnit,
  published: GovernedSourceUnit,
): void {
  const observations = scopes.get(source);
  if (observations !== undefined)
    scopes.set(
      published,
      observations instanceof EpochInputs
        ? observations.forCurrentBatch()
        : observations,
    );
}

export async function completeFrameworkExecutionInputs(
  graph: PreparedTsconfigGraph,
  config: ResolvedLiminaInputs,
): Promise<void> {
  const loads = frameworkConfigLoads(config);
  const sources = graph.governedSources
    .values()
    .flatMap((units) => units.values());
  for (const source of sources) {
    const inputs = scopes.get(source);
    if (inputs instanceof EpochInputs)
      await completeSourceInputs({ source, inputs, loads });
  }
}
async function completeSourceInputs(
  input: Parameters<typeof collectFrameworkConfigInputs>[0],
): Promise<void> {
  try {
    await collectFrameworkConfigInputs(input);
  } catch (error) {
    scopes.set(input.source, asError(error));
  }
}

function addRoots(roots: Set<string>, targets: string[]): void {
  for (const target of targets) roots.add(target);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
