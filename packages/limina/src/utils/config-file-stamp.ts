import { type BigIntStats, fstatSync, statSync } from 'node:fs';
import { readReplayStat } from './physical-file-identity';

export function formatConfigFileStamp(
  stat: BigIntStats | undefined,
): string | undefined {
  // A coarse change time cannot distinguish an in-place rewrite with a restored mtime.
  return stat === undefined ||
    !stat.isFile() ||
    stat.ino === 0n ||
    stat.ctimeNs <= 0n ||
    stat.ctimeNs % 1_000_000n === 0n
    ? undefined
    : [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

/**
A cheap identity for a physical config read. Unknown identities require hashing.
*/
export function configFileStamp(path: string): string | undefined {
  try {
    return formatConfigFileStamp(readReplayStat(path));
  } catch {
    return undefined;
  }
}

export function liveConfigFileStamp(path: string | number): string | undefined {
  try {
    return formatConfigFileStamp(
      typeof path === 'number'
        ? fstatSync(path, { bigint: true })
        : statSync(path, { bigint: true, throwIfNoEntry: false }),
    );
  } catch {
    return undefined;
  }
}

// Only metadata bracketing the returned contents can certify a future hit.
export function readStampedConfig<T>(
  path: string,
  read: () => T,
  before: string | undefined,
): { value: T; configStamp?: string } {
  const value = read();
  return value !== undefined &&
    before !== undefined &&
    before === liveConfigFileStamp(path)
    ? { value, configStamp: before }
    : { value };
}
