import { observeAnalysisRead } from '#utils/analysis-input';
import { configFileStamp, readStampedConfig } from '#utils/config-file-stamp';
import { digestFile, verifiedCheckFileDigest } from '#utils/file-digest';

export interface VerifiedContent {
  verifiedContentDigest(file: string, stamp: string): string | undefined;
}

function fileDigest(file: string): string | undefined {
  try {
    return digestFile(file).hash;
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      ['ENOENT', 'ENOTDIR'].includes(String(error.code))
    )
      return undefined;
    throw error;
  }
}

export function observeFile(
  file: string,
  verified?: VerifiedContent,
): string | undefined {
  const read = () => fileDigest(file);
  const before = configFileStamp(file);
  const known =
    before === undefined
      ? undefined
      : (verified?.verifiedContentDigest(file, before) ??
        verifiedCheckFileDigest(file, before));
  const { value, configStamp } =
    known === undefined
      ? readStampedConfig(file, read, before)
      : { value: known, configStamp: before };
  observeAnalysisRead({
    path: file,
    key: JSON.stringify(['source-input', file]),
    configStamp,
    value,
    read,
  });
  return value;
}
