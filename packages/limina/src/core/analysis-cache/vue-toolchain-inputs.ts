import type {
  VueProjectSemanticIdentity,
  VueSemanticToolchain,
} from '#checkers';
import { compareCodeUnits } from '#utils/collections';
import { configFileStamp } from '#utils/config-file-stamp';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { canReuseConfigProjection } from '../../checker/project-base';
import { isVueCacheTuple } from '../../checker/vue-semantic-compatibility';
import { readAnalysisRecord } from './analysis-record-origin';
import { AnalysisInputDriftError, type AnalysisSnapshot } from './contracts';
import { analysisHash } from './identity';
import { inputStat } from './input-state';
import type { AnalysisInputs } from './inputs';
import type { NativeAnalysisCache } from './native-cache';
import { QueryTrace } from './query-trace';
import { analysisRecordEntries } from './record-iteration';

export function vueConfigProviderBinding(
  cache: NativeAnalysisCache,
  toolchain: VueSemanticToolchain,
  key: string = analysisHash([
    toolchain.adapter,
    toolchain.paths,
    toolchain.versions,
  ]),
): string | undefined {
  if (
    !isVueCacheTuple(toolchain.versions) ||
    !canReuseConfigProjection(toolchain.tsModule)
  )
    return undefined;
  return cache.inputs.memoizeObservation(`vue-config-provider:${key}`, () => {
    let binding: string | undefined;
    try {
      const resolver = createRequire(toolchain.paths.vueTsc);
      const entry = resolver.resolve('vue-tsc');
      const trace = new QueryTrace(cache.inputs);
      observeVueToolFile(entry, trace);
      observeVueTools({ toolchain }, trace);
      const dependencies = trace.dependencies
        .values()
        .toArray()
        .sort((left, right) => compareCodeUnits(left.inputId, right.inputId));
      cache.inputs.consume(dependencies);
      binding = analysisHash([key, dependencies]);
    } catch (error) {
      if (error instanceof AnalysisInputDriftError) throw error;
      // A runnable checker may expose only its binary. Missing implementation
      // evidence leaves its current configuration parse authoritative.
    }
    return binding;
  });
}

export function observeVueToolFile(file: string, trace: QueryTrace): void {
  const dependency = trace.inputs.memoizeObservation(`vue-tool:${file}`, () => {
    const beforeStamp = configFileStamp(file);
    const before = inputStat(file);
    return before === undefined
      ? trace.inputs.observe(file, 'bytes')
      : trace.inputs.observeToolBytes({
          path: file,
          read: () => readFileSync(file),
          beforeMtime: before.mtimeMs,
          beforeStamp,
        });
  });
  trace.dependencies.set(dependency.inputId, dependency);
  trace.add(file, 'binding');
}

function observeModule(
  module: NodeJS.Module | undefined,
  trace: QueryTrace,
  seen: Set<string>,
): void {
  if (module === undefined) return;
  observeLoadedModule(module, trace, seen);
}
function observeLoadedModule(
  module: NodeJS.Module,
  trace: QueryTrace,
  seen: Set<string>,
): void {
  if (seen.has(module.filename)) return;
  seen.add(module.filename);
  observeVueToolFile(module.filename, trace);
  for (const child of module.children) observeModule(child, trace, seen);
}

export function observeVueTools(
  identity: Pick<VueProjectSemanticIdentity, 'toolchain'>,
  trace: QueryTrace,
): void {
  const resolver = createRequire(identity.toolchain.paths.vueTsc);
  const seen = new Set<string>();
  for (const manifest of Object.values(identity.toolchain.paths)) {
    observeVueToolFile(manifest, trace);
  }
  for (const name of [
    'typescript',
    '@vue/language-core',
    '@volar/typescript',
  ]) {
    const entry = resolver.resolve(name);
    observeVueToolFile(entry, trace);
    observeModule(resolver.cache[entry], trace, seen);
  }
}

function previousVueDependencies(state: AnalysisSnapshot): Set<string> {
  const ids = new Set<string>();
  for (const [, record] of analysisRecordEntries(state.vueContexts))
    for (const input of record.dependencies) ids.add(input.inputId);
  return ids;
}
export function observePreviousVueBytes(
  state: AnalysisSnapshot,
  inputs: AnalysisInputs,
  candidates: ReadonlySet<string> = previousVueDependencies(state),
): void {
  const trace = new QueryTrace(inputs);
  for (const id of candidates)
    observePreviousInput(readAnalysisRecord(state.inputs, id), trace);
}
function observePreviousInput(
  input: AnalysisSnapshot['inputs'][string] | undefined,
  trace: QueryTrace,
): void {
  if (input?.kind === 'bytes') observeVueToolFile(input.path, trace);
}
