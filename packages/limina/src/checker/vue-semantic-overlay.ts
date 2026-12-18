import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import {
  hasCallerEnvironmentTracker,
  missingCallerEnvironment,
  requireCallerEnvironment,
} from '#utils/request-signal';
import { readSourceConfigText } from '#utils/source-config-text';
import { createHash } from 'node:crypto';
import type ts from 'typescript';
import {
  bindVirtualFileSources,
  getVirtualFileSource,
  hasVirtualFileDigest,
  hasVirtualFileOverlay,
  readVirtualFileDigest,
  type VirtualFileSource,
} from '../domain/artifacts/virtual-files';
import type { VueConfigClosureEntry } from './vue-semantic-types';

export interface VueConfigReadRecorder {
  entries: Map<string, VueConfigClosureEntry>;
  record(fileName: string, content: string): void;
}

function hashText(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function buildSortedVirtualMap(
  values: Map<string, string>,
  sources: Map<string, VirtualFileSource>,
  hasOverlay: boolean,
): ReadonlyMap<string, string> {
  const sortedKeys = values.keys().toArray().sort(compareCodeUnits);
  const sortedValues = new Map<string, string>();
  const sortedSources = new Map<string, VirtualFileSource>();
  for (const key of sortedKeys) {
    const source = sources.get(key);
    if (source === undefined) {
      sortedValues.set(key, values.get(key)!);
    } else {
      sortedSources.set(key, source);
      sortedValues.set(key, '');
    }
  }
  return hasOverlay || sortedSources.size > 0
    ? bindVirtualFileSources(sortedValues, sortedSources)
    : sortedValues;
}

export function normalizeVueVirtualFiles(
  virtualFiles: ReadonlyMap<string, string> | undefined,
): ReadonlyMap<string, string> {
  if (virtualFiles === undefined || virtualFiles.size === 0) return new Map();
  const hasOverlay = hasVirtualFileOverlay(virtualFiles);
  const values = new Map<string, string>();
  const sources = new Map<string, VirtualFileSource>();
  for (const rawKey of virtualFiles.keys()) {
    const normalized = normalizeAbsolutePath(rawKey);
    const source = hasOverlay
      ? getVirtualFileSource(virtualFiles, rawKey)
      : undefined;
    if (source === undefined) {
      sources.delete(normalized);
      values.set(normalized, virtualFiles.get(rawKey)!);
    } else {
      sources.set(normalized, source);
      values.set(normalized, '');
    }
  }
  return buildSortedVirtualMap(values, sources, hasOverlay);
}

function assertCompatibleOverlay(
  existing: string | undefined,
  incoming: string,
  fileName: string,
): void {
  if (existing === undefined || existing === incoming) return;
  throw new Error(
    `Conflicting Vue semantic virtual file overlays for ${fileName}.`,
  );
}

export function mergeVueVirtualFiles(
  base: ReadonlyMap<string, string>,
  incoming: ReadonlyMap<string, string> | undefined,
): ReadonlyMap<string, string> {
  if (incoming === undefined || incoming.size === 0)
    return normalizeVueVirtualFiles(base);
  const isBaseHasOverlay = hasVirtualFileOverlay(base);
  const isIncomingHasOverlay = hasVirtualFileOverlay(incoming);
  const values = new Map<string, string>();
  const sources = new Map<string, VirtualFileSource>();
  for (const rawKey of base.keys()) {
    const normalized = normalizeAbsolutePath(rawKey);
    const source = isBaseHasOverlay
      ? getVirtualFileSource(base, rawKey)
      : undefined;
    if (source === undefined) {
      sources.delete(normalized);
      values.set(normalized, base.get(rawKey)!);
    } else {
      sources.set(normalized, source);
      values.set(normalized, '');
    }
  }
  for (const rawKey of incoming.keys()) {
    const normalized = normalizeAbsolutePath(rawKey);
    const incomingSource = isIncomingHasOverlay
      ? getVirtualFileSource(incoming, rawKey)
      : undefined;
    if (!values.has(normalized)) {
      if (incomingSource === undefined) {
        values.set(normalized, incoming.get(rawKey)!);
      } else {
        sources.set(normalized, incomingSource);
        values.set(normalized, '');
      }
      continue;
    }
    const existingSource = sources.get(normalized);
    if (existingSource !== undefined && incomingSource !== undefined) {
      if (
        existingSource === incomingSource ||
        (existingSource.digest !== undefined &&
          existingSource.digest === incomingSource.digest)
      )
        continue;
      assertCompatibleOverlay(
        existingSource.read(),
        incomingSource.read(),
        normalized,
      );
      continue;
    }
    const existingText =
      existingSource === undefined
        ? values.get(normalized)
        : existingSource.read();
    const incomingText =
      incomingSource === undefined
        ? incoming.get(rawKey)!
        : incomingSource.read();
    assertCompatibleOverlay(existingText, incomingText, normalized);
  }
  return buildSortedVirtualMap(
    values,
    sources,
    isBaseHasOverlay || isIncomingHasOverlay,
  );
}

// One generated file map feeds several projects. The map is mutable, so only
// identical normalized entries can share the cost of encoding their text.
const fingerprints = new WeakMap<
  ReadonlyMap<string, string>,
  { entries: [string, string][]; fingerprint: string }
>();

export function createVueOverlayFingerprint(
  virtualFiles: ReadonlyMap<string, string>,
  source: ReadonlyMap<string, string> | undefined,
): string {
  if (!hasVirtualFileDigest(virtualFiles)) {
    const entries = [...virtualFiles];
    if (!source || entries.length === 0 || hasVirtualFileOverlay(virtualFiles))
      return hashText(JSON.stringify(entries));
    const previous = fingerprints.get(source);
    if (
      previous?.entries.length === entries.length &&
      entries.every(
        ([path, text], index) =>
          previous.entries[index]![0] === path &&
          previous.entries[index]![1] === text,
      )
    )
      return previous.fingerprint;
    const fingerprint = hashText(JSON.stringify(entries));
    fingerprints.set(source, { entries, fingerprint });
    return fingerprint;
  }
  const entries: [string, string | { digest: string }][] = [];
  for (const fileName of virtualFiles.keys()) {
    const digest = readVirtualFileDigest(virtualFiles, fileName);
    entries.push([
      fileName,
      digest === undefined ? virtualFiles.get(fileName)! : { digest },
    ]);
  }
  return hashText(JSON.stringify(entries));
}

export function createVueConfigReadRecorder(): VueConfigReadRecorder {
  const entries = new Map<string, VueConfigClosureEntry>();
  return {
    entries,
    record(fileName, content) {
      const normalized = normalizeAbsolutePath(fileName);
      entries.set(normalized, {
        contentHash: hashText(content),
        filePath: normalized,
      });
    },
  };
}

function readOverlayOrDisk(options: {
  base: typeof ts.sys;
  encoding: string | undefined;
  fileName: string;
  normalized: string;
  virtualFiles: ReadonlyMap<string, string>;
}): string | undefined {
  const overlay = options.virtualFiles.get(options.normalized);
  return overlay === undefined
    ? options.base.readFile(options.fileName, options.encoding)
    : overlay;
}

function recordRead(options: {
  content: string | undefined;
  fileName: string;
  recorder: VueConfigReadRecorder | undefined;
}): void {
  if (options.content === undefined) return;
  options.recorder?.record(options.fileName, options.content);
}

export function createVueOverlaySystem(options: {
  observeConfigReads?: true;
  recorder?: VueConfigReadRecorder;
  tsModule: typeof ts;
  virtualFiles: ReadonlyMap<string, string>;
}): typeof ts.sys {
  const base = options.tsModule.sys;
  return {
    ...base,
    fileExists(fileName): boolean {
      const normalized = normalizeAbsolutePath(fileName);
      return options.virtualFiles.has(normalized) || base.fileExists(fileName);
    },
    getModifiedTime(fileName): Date | undefined {
      return options.virtualFiles.has(normalizeAbsolutePath(fileName))
        ? new Date(0)
        : base.getModifiedTime?.(fileName);
    },
    readFile(fileName, encoding): string | undefined {
      const normalized = normalizeAbsolutePath(fileName);
      const content =
        options.observeConfigReads === true
          ? readSourceConfigText(
              normalized,
              options.virtualFiles.size === 0
                ? undefined
                : options.virtualFiles,
              (name) => base.readFile(name, encoding),
            )
          : readOverlayOrDisk({
              base,
              encoding,
              fileName,
              normalized,
              virtualFiles: options.virtualFiles,
            });
      if (
        content !== undefined &&
        options.observeConfigReads &&
        (missingCallerEnvironment.getStore() !== undefined ||
          hasCallerEnvironmentTracker())
      ) {
        // language-core requires plugins while parsing the config and its extends.
        const parsed = options.tsModule.parseConfigFileTextToJson(
          normalized,
          content,
        );
        const plugins = parsed.config?.vueCompilerOptions?.plugins;
        if (
          parsed.error ||
          (plugins !== undefined &&
            (!Array.isArray(plugins) || plugins.length > 0))
        )
          requireCallerEnvironment();
      }
      recordRead({ content, fileName: normalized, recorder: options.recorder });
      return content;
    },
  };
}
