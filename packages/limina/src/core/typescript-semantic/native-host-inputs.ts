import {
  type AnalysisReadDescriptor,
  observeAnalysisRead,
  readAnalysisInput,
} from '#utils/analysis-input';
import { configFileStamp } from '#utils/config-file-stamp';
import { normalizeAbsolutePath } from '#utils/path';
import type ts from 'typescript';
import {
  observeNativePhysicalProbe,
  preparePhysicalTypeScriptContentObservation,
} from '../analysis-cache/epoch-inputs';

/**
Every compiler input remains replayable, including negative resolution reads.
*/
export function observeNativeHostInputs(
  host: ts.CompilerHost,
  shouldSharePhysicalProbes = false,
): void {
  const readFile = host.readFile.bind(host);
  host.readFile = (file) =>
    readAnalysisInput(file, () => readFile(file), 'typescript-content');
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (file) =>
    observePathRead(
      file,
      'file',
      () => fileExists(file),
      shouldSharePhysicalProbes,
    );
  attachDirectoryReads(host, shouldSharePhysicalProbes);
  const realpath = host.realpath?.bind(host);
  if (realpath !== undefined)
    host.realpath = (file) =>
      observePathRead(file, 'realpath', () => realpath(file));
}

export function observeNativeRootSourceReads(
  host: ts.CompilerHost,
  isProjectRoot: (file: string) => boolean,
  virtualFiles: ReadonlyMap<string, string> | undefined,
): void {
  const readFile = host.readFile;
  host.readFile = (file) => {
    if ((virtualFiles?.size ?? 0) !== 0 || !isProjectRoot(file))
      return readFile(file);
    const source = preparePhysicalTypeScriptContentObservation(
      file,
      configFileStamp(file),
    );
    source.observe();
    return source.value;
  };
}

function attachDirectoryReads(
  host: ts.CompilerHost,
  shouldSharePhysicalProbes: boolean,
): void {
  const directoryExists = host.directoryExists?.bind(host);
  if (directoryExists !== undefined)
    host.directoryExists = (file) =>
      observePathRead(
        file,
        'directory',
        () => directoryExists(file),
        shouldSharePhysicalProbes,
      );
  attachDirectoryEnumeration(host);
}

function attachDirectoryEnumeration(host: ts.CompilerHost): void {
  const getDirectories = host.getDirectories?.bind(host);
  if (getDirectories !== undefined)
    host.getDirectories = (file) =>
      observePathRead(file, 'directories', () => getDirectories(file));
}

function observePathRead<T>(
  file: string,
  kind: Extract<
    AnalysisReadDescriptor,
    { kind: 'file' | 'directory' | 'directories' | 'realpath' }
  >['kind'],
  read: () => T,
  shouldSharePhysicalProbes = false,
): T {
  const value = read();
  const input = {
    path: file,
    descriptor: { kind, path: file },
    key: JSON.stringify([kind, file]),
    value,
    read,
  };
  if (shouldSharePhysicalProbes && normalizeAbsolutePath(file) === file)
    observeNativePhysicalProbe(input);
  else observeAnalysisRead(input);
  return value;
}
