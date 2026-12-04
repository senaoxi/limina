import { configFileStamp } from '#utils/config-file-stamp';
import type ts from 'typescript';
import { preparePhysicalTypeScriptContentObservation } from '../analysis-cache/epoch-inputs';
import { observePathRead } from '../analysis-cache/physical-probe';

/**
Every compiler input remains replayable, including negative resolution reads.
*/
export function observeNativeHostInputs(
  host: ts.CompilerHost,
  shouldSharePhysicalProbes = false,
): void {
  const reader = shouldSharePhysicalProbes ? undefined : {};
  const readFile = host.readFile.bind(host);
  host.readFile = (file) =>
    observePathRead(file, 'typescript-content', () => readFile(file), reader);
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (file) =>
    observePathRead(file, 'file', () => fileExists(file), reader);
  attachDirectoryReads(host, reader);
  const realpath = host.realpath?.bind(host);
  if (realpath !== undefined)
    host.realpath = (file) =>
      observePathRead(file, 'realpath', () => realpath(file), reader);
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

function attachDirectoryReads(host: ts.CompilerHost, reader?: object): void {
  const directoryExists = host.directoryExists?.bind(host);
  if (directoryExists !== undefined)
    host.directoryExists = (file) =>
      observePathRead(file, 'directory', () => directoryExists(file), reader);
  attachDirectoryEnumeration(host, reader);
}

function attachDirectoryEnumeration(
  host: ts.CompilerHost,
  reader?: object,
): void {
  const getDirectories = host.getDirectories?.bind(host);
  if (getDirectories !== undefined)
    host.getDirectories = (file) =>
      observePathRead(file, 'directories', () => getDirectories(file), reader);
}
