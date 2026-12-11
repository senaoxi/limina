import { readReplayStat } from '#utils/physical-file-identity';

// The stamps only accelerate invocation-local validation of the stable descriptor set.
export function descriptorStamp(file: string): string | undefined {
  const value = readReplayStat(file);
  return value === undefined || value.ino === 0n || value.ctimeNs <= 0n
    ? undefined
    : [value.dev, value.ino, value.mtimeNs, value.ctimeNs].join(':');
}
