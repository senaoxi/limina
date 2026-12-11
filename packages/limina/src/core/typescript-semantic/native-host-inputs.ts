import { configFileStamp, readStampedConfig } from '#utils/config-file-stamp';
import { normalizeAbsolutePath } from '#utils/path';
import ts from 'typescript';
import { preparePhysicalTypeScriptContentObservation } from '../analysis-cache/epoch-inputs';
import { observePathRead } from '../analysis-cache/physical-probe';

const defaultTypeScriptReadFile = ts.sys.readFile;

/**
Every compiler input remains replayable, including negative resolution reads.
*/
export function observeNativeHostInputs(
  host: ts.CompilerHost,
  shouldSharePhysicalProbes = false,
): void {
  const reader = shouldSharePhysicalProbes ? undefined : {};
  const readFile = host.readFile.bind(host);
  host.readFile = (file) => {
    if (
      shouldSharePhysicalProbes &&
      ts.sys.readFile === defaultTypeScriptReadFile
    ) {
      const { value, configStamp } = readStampedConfig(
        file,
        () => readFile(file),
        configFileStamp(file),
      );
      return observePathRead(
        file,
        'typescript-content',
        () => readFile(file),
        reader,
        { configStamp, value },
      );
    }
    return observePathRead(
      file,
      'typescript-content',
      () => readFile(file),
      reader,
    );
  };
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (file) =>
    observePathRead(file, 'file', () => fileExists(file), reader);
  attachDirectoryReads(host, reader);
  const realpath = host.realpath?.bind(host);
  if (realpath !== undefined)
    host.realpath = (file) =>
      observePathRead(file, 'realpath', () => realpath(file), reader);
}

export function observePhysicalTypeScriptReads(
  host: ts.CompilerHost,
  virtualFiles?: ReadonlyMap<string, string>,
): void {
  const readFile = host.readFile.bind(host);
  host.readFile = (file) => {
    if (virtualFiles?.has(normalizeAbsolutePath(file))) return readFile(file);
    const source = preparePhysicalTypeScriptContentObservation(
      file,
      configFileStamp(file),
    );
    source.observe();
    return source.value;
  };
}

export function observeNativeRootSourceReads(
  host: ts.CompilerHost,
  _isProjectRoot: (file: string) => boolean,
  virtualFiles: ReadonlyMap<string, string> | undefined,
): void {
  observePhysicalTypeScriptReads(host, virtualFiles);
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
