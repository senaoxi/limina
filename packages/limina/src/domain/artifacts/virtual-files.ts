import { createHash } from 'node:crypto';

export interface VirtualFileSource {
  readonly read: () => string;
  readonly digest?: string;
}

const virtualSourceReaders = new WeakMap<
  ReadonlyMap<string, string>,
  ((path: string) => VirtualFileSource | undefined) | null
>();

export function hasVirtualFileOverlay(
  files: ReadonlyMap<string, string>,
): boolean {
  return virtualSourceReaders.has(files);
}

export function getVirtualFileSource(
  files: ReadonlyMap<string, string> | undefined,
  path: string,
): VirtualFileSource | undefined {
  return files === undefined
    ? undefined
    : virtualSourceReaders.get(files)?.(path);
}

export function bindVirtualFileSources(
  values: Map<string, string>,
  sources: Map<string, VirtualFileSource>,
): Map<string, string> {
  if (sources.size === 0) {
    virtualSourceReaders.set(values, null);
    return values;
  }

  const getValue = values.get.bind(values);
  const setValue = values.set.bind(values);
  const deleteValue = values.delete.bind(values);
  const clearValues = values.clear.bind(values);
  const get = (key: string) => {
    const source = sources.get(key);
    return source === undefined ? getValue(key) : source.read();
  };
  const entries = () =>
    values.keys().map((key): [string, string] => [key, get(key)!]);
  Object.assign(values, {
    get,
    set(key: string, value: string) {
      sources.delete(key);
      return setValue(key, value);
    },
    delete(key: string) {
      sources.delete(key);
      return deleteValue(key);
    },
    clear() {
      sources.clear();
      clearValues();
    },
    entries,
    [Symbol.iterator]: entries,
    values: () => values.keys().map((key) => get(key)!),
    forEach(
      callback: Parameters<Map<string, string>['forEach']>[0],
      receiver?: unknown,
    ) {
      for (const [key, value] of entries())
        callback.call(receiver, value, key, values);
    },
  });
  virtualSourceReaders.set(values, (key) =>
    values.get === get && values.has(key) ? sources.get(key) : undefined,
  );
  return values;
}

export function copyVirtualFiles(
  ...overlays: readonly ReadonlyMap<string, string>[]
): Map<string, string> {
  const values = new Map<string, string>();
  const sources = new Map<string, VirtualFileSource>();
  let hasOverlay = false;
  for (const files of overlays) {
    const lookup = virtualSourceReaders.get(files);
    hasOverlay ||= lookup !== undefined;
    for (const key of files.keys()) {
      const source = lookup?.(key);
      if (source === undefined) {
        sources.delete(key);
        values.set(key, files.get(key)!);
      } else {
        sources.set(key, source);
        values.set(key, '');
      }
    }
  }
  return hasOverlay ? bindVirtualFileSources(values, sources) : values;
}

export function readVirtualFileDigest(
  files: ReadonlyMap<string, string> | undefined,
  path: string,
): string | undefined {
  return files === undefined
    ? undefined
    : virtualSourceReaders.get(files)?.(path)?.digest;
}

export function hasVirtualFileDigest(
  files: ReadonlyMap<string, string>,
): boolean {
  const lookup = virtualSourceReaders.get(files);
  return (
    lookup !== undefined &&
    lookup !== null &&
    files.keys().some((key) => lookup(key)?.digest !== undefined)
  );
}

export function hashVirtualFiles(
  files: ReadonlyMap<string, string>,
  paths: Iterable<string> = files.keys(),
): string {
  const hash = createHash('sha256');
  for (const filePath of paths) {
    const digest = readVirtualFileDigest(files, filePath);
    if (digest === undefined) {
      const content = files.get(filePath)!;
      hash.update(JSON.stringify([filePath, 'text', content.length]));
      hash.update(content, 'utf16le');
    } else {
      hash.update(JSON.stringify([filePath, 'sha256', digest]));
    }
  }
  return hash.digest('hex');
}
