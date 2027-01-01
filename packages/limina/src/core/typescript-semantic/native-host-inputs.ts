import { hasActiveAnalysisReads } from '#utils/analysis-input';
import { configFileStamp, readStampedConfig } from '#utils/config-file-stamp';
import { normalizeAbsolutePath } from '#utils/path';
import {
  readReplayStat,
  resolvePhysicalPath,
} from '#utils/physical-file-identity';
import { getTypeScriptDirectoriesWithReplay } from '#utils/typescript-directory-replay';
import ts from 'typescript';
import { preparePhysicalTypeScriptContentObservation } from '../analysis-cache/epoch-inputs';
import { observePathRead } from '../analysis-cache/physical-probe';

const defaultTypeScriptReadFile = ts.sys.readFile;
const defaultTypeScriptFileExists = ts.sys.fileExists;
const defaultTypeScriptDirectoryExists = ts.sys.directoryExists;
const defaultTypeScriptGetDirectories = ts.sys.getDirectories;
const defaultTypeScriptRealpath = ts.sys.realpath;

export function isStockTypeScriptSys(): boolean {
  return (
    ts.sys.readFile === defaultTypeScriptReadFile &&
    ts.sys.fileExists === defaultTypeScriptFileExists &&
    ts.sys.directoryExists === defaultTypeScriptDirectoryExists &&
    ts.sys.getDirectories === defaultTypeScriptGetDirectories &&
    ts.sys.realpath === defaultTypeScriptRealpath
  );
}

/**
Every compiler input remains replayable, including negative resolution reads.
*/
export function observeNativeHostInputs(
  host: ts.CompilerHost,
  shouldSharePhysicalProbes = false,
  resolutionReadCache?: Map<string, string | undefined>,
): void {
  const reader = shouldSharePhysicalProbes ? undefined : {};
  const readFile = host.readFile.bind(host);
  host.readFile = (file) => {
    if (!hasActiveAnalysisReads()) {
      if (
        shouldSharePhysicalProbes &&
        resolutionReadCache !== undefined &&
        ts.sys.readFile === defaultTypeScriptReadFile
      ) {
        if (resolutionReadCache.has(file)) return resolutionReadCache.get(file);
        const value = readFile(file);
        resolutionReadCache.set(file, value);
        return value;
      }
      return readFile(file);
    }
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
    observePathRead(
      file,
      'file',
      () =>
        shouldSharePhysicalProbes &&
        ts.sys.fileExists === defaultTypeScriptFileExists
          ? (readReplayStat(file)?.isFile() ?? false)
          : fileExists(file),
      reader,
    );
  attachDirectoryReads(host, shouldSharePhysicalProbes, reader);
  const realpath = host.realpath?.bind(host);
  if (realpath !== undefined)
    host.realpath = (file) =>
      observePathRead(
        file,
        'realpath',
        () => {
          if (
            shouldSharePhysicalProbes &&
            ts.sys.realpath === defaultTypeScriptRealpath &&
            process.platform !== 'win32' &&
            file === normalizeAbsolutePath(file)
          ) {
            try {
              return resolvePhysicalPath(file);
            } catch {
              return file;
            }
          }
          return realpath(file);
        },
        reader,
      );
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

function attachDirectoryReads(
  host: ts.CompilerHost,
  shouldSharePhysicalProbes: boolean,
  reader?: object,
): void {
  const directoryExists = host.directoryExists?.bind(host);
  if (directoryExists !== undefined)
    host.directoryExists = (file) =>
      observePathRead(
        file,
        'directory',
        () =>
          shouldSharePhysicalProbes &&
          ts.sys.directoryExists === defaultTypeScriptDirectoryExists
            ? (readReplayStat(file)?.isDirectory() ?? false)
            : directoryExists(file),
        reader,
      );
  attachDirectoryEnumeration(host, shouldSharePhysicalProbes, reader);
}

function attachDirectoryEnumeration(
  host: ts.CompilerHost,
  shouldSharePhysicalProbes: boolean,
  reader?: object,
): void {
  const getDirectories = host.getDirectories?.bind(host);
  if (getDirectories !== undefined)
    host.getDirectories = (file) =>
      observePathRead(
        file,
        'directories',
        () =>
          shouldSharePhysicalProbes &&
          ts.sys.getDirectories === defaultTypeScriptGetDirectories
            ? getTypeScriptDirectoriesWithReplay(ts, true, file)
            : getDirectories(file),
        reader,
      );
}
