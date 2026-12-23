import { nativeFingerprint } from '../typescript-semantic/native-file-identity';
import { readAnalysisRecord } from './analysis-record-origin';
import type {
  AnalysisInput,
  InputDependency,
  ResolutionRecord,
  SourceConfigHistory,
} from './contracts';
import { analysisHash } from './identity';
import type { NativeAnalysisCache } from './native-cache';
import { analysisRecordEntries } from './record-iteration';

interface SourceQueryContext {
  source: string;
  environment: InputDependency[];
}

// A standalone Source command cannot replace the complete semantic snapshot.
// Keep only reads that a new compiler request can independently revalidate.
export interface SourceQueryHistory {
  readonly identity: string;
  readonly discovery: SourceConfigHistory;
  readonly inputs: Record<string, Pick<AnalysisInput, 'path' | 'kind'>>;
  readonly contexts: Record<string, SourceQueryContext>;
  readonly modules: Record<
    string,
    { record: ResolutionRecord; receipt: string }
  >;
}

function isModule(record: ResolutionRecord): boolean {
  return (
    record.coverage === 'complete' &&
    Array.isArray(record.targetOwners) &&
    Array.isArray(record.request) &&
    record.request[0] === 'module'
  );
}

function isRuntimeModule(record: ResolutionRecord): boolean {
  return (
    record.coverage === 'complete' &&
    Array.isArray(record.request) &&
    record.request[0] === 'bounded-runtime-module-v1'
  );
}

export function captureSourceQueries(
  cache: NativeAnalysisCache,
  identity: string,
  selection: 'all' | 'runtime',
): SourceQueryHistory {
  const contexts: SourceQueryHistory['contexts'] = {};
  const inputs: SourceQueryHistory['inputs'] = {};
  const modules: SourceQueryHistory['modules'] = {};
  const hasReads = (dependencies: InputDependency[]) => {
    for (const { inputId } of dependencies) {
      if (Object.hasOwn(inputs, inputId)) continue;
      const input = cache.inputs.records[inputId];
      if (!input) return false;
      inputs[inputId] = { path: input.path, kind: input.kind };
    }
    return true;
  };
  if (selection === 'all') {
    const rows = cache.borrowedProjectRecords;
    for (const [id, context] of analysisRecordEntries(rows.contexts)) {
      if (
        !context.native ||
        !context.complete ||
        context.environment.evidence !== 'observed'
      )
        continue;
      const environment = context.environment.dependencies;
      if (!hasReads(environment)) continue;
      const source =
        context.project.sourceConfigPath ?? context.project.configPath;
      contexts[id] = { source, environment };
      for (const [key, receipt] of Object.entries(
        context.native.queryReceipts,
      )) {
        const record = readAnalysisRecord(rows.queries, key);
        if (
          !record ||
          record.contextId !== id ||
          !isModule(record) ||
          !hasReads(record.dependencies)
        )
          continue;
        modules[key] = { record, receipt };
      }
    }
  }
  // Runtime-only requests have their own identity and source/binding reads.
  // They do not belong to a compiler callback's query receipt inventory.
  for (const [id, record] of Object.entries(cache.runtimeQueries)) {
    if (isRuntimeModule(record) && hasReads(record.dependencies))
      modules[id] = { record, receipt: nativeFingerprint(record) };
  }
  return {
    identity,
    discovery: {
      packageScopes: cache.packageScopes,
      sourceConfigs:
        selection === 'runtime'
          ? cache.sourceConfigProjections.authorities()
          : cache.sourceConfigProjections.snapshotRecords(),
    },
    inputs,
    contexts,
    modules,
  };
}

// Validate on demand, including missed file lookups, before the ordinary
// resolver checks current target owners and the declaration receipt.
export function replaySourceQueries(
  cache: NativeAnalysisCache,
  history: SourceQueryHistory,
  invalidated: ReadonlySet<string>,
) {
  const { inputs, sourceConfigProjections } = cache;
  return (
    id: string,
    runtime?: { source: string; configs: readonly string[] },
  ): ResolutionRecord | undefined => {
    const stored = history.modules[id];
    if (!stored) return undefined;
    const isAllowed = (source: string) =>
      !invalidated.has(source) &&
      sourceConfigProjections.allowsQuery(source, history.discovery);
    const valid = ({ inputId, expectedVersion }: InputDependency) => {
      const input = history.inputs[inputId];
      if (!input) return false;
      const current = inputs.observe(input.path, input.kind);
      return (
        current.inputId === inputId &&
        current.expectedVersion === expectedVersion
      );
    };
    const { record, receipt } = stored;
    if (
      nativeFingerprint(record) !== receipt ||
      analysisHash([record.contextId, record.file, record.request]) !== id
    )
      return undefined;
    if (runtime) {
      if (!isRuntimeModule(record) || !isAllowed(runtime.source))
        return undefined;
      const observed = new Set(
        record.dependencies.map(({ inputId }) => inputId),
      );
      if (
        !observed.has(inputs.observe(record.file, 'content').inputId) ||
        !observed.has(inputs.observe(record.file, 'binding').inputId) ||
        runtime.configs.some(
          (file) => !observed.has(inputs.observe(file, 'config-mtime').inputId),
        )
      )
        return undefined;
    } else {
      const context = history.contexts[record.contextId];
      if (
        !context ||
        !isModule(record) ||
        !isAllowed(context.source) ||
        !context.environment.every(valid)
      )
        return undefined;
    }
    return record.dependencies.every(valid) ? record : undefined;
  };
}
