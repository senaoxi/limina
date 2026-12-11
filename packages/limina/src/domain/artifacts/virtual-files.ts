import { createHash, type Hash } from 'node:crypto';
import { isMap } from 'node:util/types';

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

type VirtualFileHashInput = [
  path: string,
  digest: string | undefined,
  value: string,
];

function appendVirtualFileHash(
  hash: Hash,
  path: string,
  digest: string | undefined,
  value: string,
): void {
  if (digest === undefined) {
    hash.update(JSON.stringify([path, 'text', value.length]));
    hash.update(value, 'utf16le');
  } else {
    hash.update(JSON.stringify([path, 'sha256', digest]));
  }
}

function finishVirtualFileHash(
  hash: Hash,
  files: ReadonlyMap<string, string>,
  paths: Iterable<string>,
): string {
  for (const path of paths) {
    const digest = readVirtualFileDigest(files, path);
    appendVirtualFileHash(hash, path, digest, digest ?? files.get(path)!);
  }
  return hash.digest('hex');
}

export function hashVirtualFiles(
  files: ReadonlyMap<string, string>,
  paths: Iterable<string> = files.keys(),
): string {
  return finishVirtualFileHash(createHash('sha256'), files, paths);
}

function hashObservedInputs(inputs: VirtualFileHashInput[]): Hash {
  const hash = createHash('sha256');
  for (const [path, digest, value] of inputs)
    appendVirtualFileHash(hash, path, digest, value);
  return hash;
}

export class VirtualFileHashCache {
  #last?: { inputs: VirtualFileHashInput[]; hash: string };

  hash(files: ReadonlyMap<string, string>, paths: readonly string[]): string {
    if (
      !hasVirtualFileOverlay(files) &&
      (!isMap(files) ||
        Object.getPrototypeOf(files) !== Map.prototype ||
        Object.hasOwn(files, 'get'))
    ) {
      return hashVirtualFiles(files, paths);
    }
    const last = this.#last;
    const inputs: VirtualFileHashInput[] = [];
    const remaining = paths.values();
    let isUnchanged = true;
    for (const path of remaining) {
      const source = getVirtualFileSource(files, path);
      const digest = source?.digest;
      const value = digest ?? files.get(path)!;
      inputs.push([path, digest, value]);
      if (
        digest === undefined &&
        (source !== undefined || value === undefined)
      ) {
        return finishVirtualFileHash(
          hashObservedInputs(inputs),
          files,
          remaining,
        );
      }
      const previous = last?.inputs[inputs.length - 1];
      isUnchanged &&=
        previous?.[0] === path &&
        previous[1] === digest &&
        previous[2] === value;
    }
    if (isUnchanged && last?.inputs.length === inputs.length) return last.hash;
    const hash = hashObservedInputs(inputs).digest('hex');
    this.#last = { inputs, hash };
    return hash;
  }
}
