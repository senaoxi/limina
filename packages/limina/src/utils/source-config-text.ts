import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import {
  type AnalysisRead,
  observeAnalysisRead,
  readTypeScriptConfigInput,
  withAdditionalAnalysisReads,
} from './analysis-input';
import { normalizeAbsolutePath } from './path';
import { residentAnalysis } from './resident-analysis';

interface SourceConfigTextScope {
  disk: Map<string, { input: AnalysisRead; text: string | undefined }>;
  overlays: WeakMap<
    ReadonlyMap<string, string>,
    { id: string; observed: Map<string, string | undefined> }
  >;
}

interface RawConfig {
  text: string;
  config: unknown;
}

interface SourceConfigScope {
  raw: Map<string, RawConfig>;
  previous?: ReadonlyMap<string, RawConfig> | undefined;
  snapshot?: SourceConfigTextScope;
}

const scopes = new AsyncLocalStorage<SourceConfigScope>();

export function captureRawSourceConfigs(): Map<string, RawConfig> {
  return new Map(scopes.getStore()?.raw);
}

export async function withRawSourceConfigCache<T>(
  operation: () => Promise<T>,
  previous?: Map<string, RawConfig>,
): Promise<T> {
  const raw: SourceConfigScope['raw'] = new Map();
  try {
    return await scopes.run({ raw, previous }, operation);
  } finally {
    raw.clear();
    previous?.clear();
  }
}

export function withSourceConfigTextScope<T>(operation: () => T): T {
  const scope = scopes.getStore();
  if (scope?.snapshot !== undefined) return operation();
  return scopes.run(
    {
      raw: scope?.raw ?? new Map(),
      previous: scope?.previous,
      snapshot: { disk: new Map(), overlays: new WeakMap() },
    },
    operation,
  );
}

export function withoutSourceConfigTextScope<T>(operation: () => T): T {
  return scopes.exit(operation);
}

function readOverlayText(
  file: string,
  virtualFiles: ReadonlyMap<string, string>,
  scope: SourceConfigTextScope,
): string | undefined {
  let view = scope.overlays.get(virtualFiles);
  if (view === undefined) {
    view = { id: randomUUID(), observed: new Map() };
    scope.overlays.set(virtualFiles, view);
  }
  const read = () => virtualFiles.get(file);
  const value = read();
  observeAnalysisRead({
    key: JSON.stringify(['config-overlay', view.id, file]),
    path: file,
    value,
    read,
    virtual: true,
    ...(value !== undefined && { stagedFile: true }),
  });
  if (view.observed.has(file) && view.observed.get(file) !== value)
    throw new Error(`Source config overlay changed during analysis: ${file}`);
  view.observed.set(file, value);
  return value;
}

export function readSourceConfigText(
  fileName: string,
  virtualFiles?: ReadonlyMap<string, string>,
  readFile: typeof ts.sys.readFile = ts.sys.readFile,
): string | undefined {
  const file = normalizeAbsolutePath(fileName);
  const scope = scopes.getStore()?.snapshot;
  const overlay =
    virtualFiles === undefined || scope === undefined
      ? virtualFiles?.get(file)
      : readOverlayText(file, virtualFiles, scope);
  if (overlay !== undefined) return overlay;
  const read = () => readTypeScriptConfigInput(file, () => readFile(file));
  if (scope === undefined) return read();
  const existing = scope.disk.get(file);
  if (existing !== undefined) {
    observeAnalysisRead(existing.input);
    return existing.text;
  }
  let captured: AnalysisRead | undefined;
  const text = withAdditionalAnalysisReads((input) => {
    if (input.descriptor?.kind === 'config-text' && input.path === file)
      captured = input;
  }, read);
  if (captured !== undefined) scope.disk.set(file, { input: captured, text });
  return text;
}

export function readRawSourceConfig(
  configPath: string,
  virtualFiles?: ReadonlyMap<string, string>,
): ReturnType<typeof ts.readConfigFile> {
  // Snapshot acquisition can reject drift. Do it outside TypeScript's read
  // callback so that the invocation can distinguish drift from JSONC errors.
  const text = readSourceConfigText(configPath, virtualFiles);
  const scope = scopes.getStore();
  const parse = () => ts.readConfigFile(configPath, () => text);
  if (scope === undefined || text === undefined) return parse();
  // TypeScript assigns even escaped "__proto__" keys. Outside a snapshot,
  // preserve inherited values that structuredClone would discard.
  if (scope.snapshot === undefined && /__proto__|\\/u.test(text))
    return parse();
  // A staged config belongs to this read scope. Watching its future disk
  // path would invalidate the very snapshot that installs it.
  const resident = virtualFiles?.has(normalizeAbsolutePath(configPath))
    ? undefined
    : residentAnalysis();
  const key = `tsconfig:${configPath}`;
  let cached =
    scope.raw.get(configPath) ??
    resident?.get<{ text: string; config: unknown }>(key);
  if (cached === undefined || cached.text !== text) {
    const previous = scope.previous?.get(configPath);
    if (previous?.text === text) cached = previous;
    else {
      const result = parse();
      if (result.error !== undefined) return result;
      cached = { text, config: result.config };
    }
    if (resident && !/__proto__|\\/u.test(text)) {
      resident.retain(key, cached, text.length * 10, [configPath]);
    }
  }
  scope.raw.set(configPath, cached);
  return { config: structuredClone(cached.config) };
}
