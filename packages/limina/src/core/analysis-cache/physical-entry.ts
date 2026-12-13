import { readReplayStat } from '#utils/physical-file-identity';

export function physicalEntry(file: string): unknown {
  const stat = readReplayStat(file);
  return stat === undefined
    ? null
    : [
        stat.dev.toString(),
        stat.ino.toString(),
        // Installers can overwrite a manifest in place and restore its archive mtime.
        stat.isFile()
          ? [stat.mtimeNs.toString(), stat.ctimeNs.toString()]
          : null,
      ];
}
