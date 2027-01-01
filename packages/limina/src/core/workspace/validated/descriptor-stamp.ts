import { readReplayStat } from '#utils/physical-file-identity';

// Qualify a directory listing or validate descriptor observations. A matching
// stamp alone never authorizes the contents of a config or package manifest.
export function descriptorStamp(file: string): string | undefined {
  const value = readReplayStat(file);
  return value === undefined || value.ino === 0n || value.ctimeNs <= 0n
    ? undefined
    : [value.dev, value.ino, value.mtimeNs, value.ctimeNs].join(':');
}
