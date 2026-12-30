import {
  observeAnalysisRead,
  readAnalysisInput,
  readTypeScriptContentInput,
  typeScriptDirectoryDescriptor,
} from '#utils/analysis-input';
import { normalizeAbsolutePath } from '#utils/path';
import {
  readReplayStat,
  resolvePhysicalPath,
} from '#utils/physical-file-identity';
import { readSourceConfigText } from '#utils/source-config-text';
import {
  getTypeScriptDirectoriesWithReplay,
  readTypeScriptDirectoryWithReplay,
} from '#utils/typescript-directory-replay';
import path from 'node:path';
import ts from 'typescript';
import { observePathRead } from '../analysis-cache/physical-probe';

const defaultTypeScriptReadFile = ts.sys.readFile;
const defaultTypeScriptFileExists = ts.sys.fileExists;
const defaultTypeScriptDirectoryExists = ts.sys.directoryExists;
const defaultTypeScriptGetDirectories = ts.sys.getDirectories;
const defaultTypeScriptReadDirectory = ts.sys.readDirectory;
const defaultTypeScriptRealpath = ts.sys.realpath;

function hasSystemFile(system: ts.System, file: string): boolean {
  return system === ts.sys && system.fileExists === defaultTypeScriptFileExists
    ? (readReplayStat(file)?.isFile() ?? false)
    : system.fileExists(file);
}

function hasSystemDirectory(system: ts.System, file: string): boolean {
  return system === ts.sys &&
    system.directoryExists === defaultTypeScriptDirectoryExists
    ? (readReplayStat(file)?.isDirectory() ?? false)
    : system.directoryExists(file);
}

function readSystemRealpath(system: ts.System, file: string): string {
  if (
    system === ts.sys &&
    system.realpath === defaultTypeScriptRealpath &&
    process.platform !== 'win32' &&
    file === normalizeAbsolutePath(file)
  ) {
    try {
      return resolvePhysicalPath(file);
    } catch {
      return file;
    }
  }
  return system.realpath!(file);
}

export function observedResolutionHost(
  compiler: typeof ts,
  configPath: string,
  system: ts.System = compiler.sys,
): ts.ModuleResolutionHost {
  const reader = system === ts.sys ? undefined : system;
  return {
    ...system,
    getCurrentDirectory: () => path.dirname(configPath),
    fileExists: (file) =>
      observePathRead(file, 'file', () => hasSystemFile(system, file), reader),
    readFile: (file) =>
      readTypeScriptContentInput(
        file,
        system,
        system === ts.sys,
        system === ts.sys && system.readFile === defaultTypeScriptReadFile,
      ),
    directoryExists: (file) =>
      observePathRead(
        file,
        'directory',
        () => hasSystemDirectory(system, file),
        reader,
      ),
    getDirectories: (file) =>
      observePathRead(
        file,
        'directories',
        () =>
          getTypeScriptDirectoriesWithReplay(
            compiler,
            system === ts.sys &&
              system.getDirectories === defaultTypeScriptGetDirectories,
            file,
          ),
        reader,
      ),
    realpath: (file) =>
      observePathRead(
        file,
        'realpath',
        () => readSystemRealpath(system, file),
        reader,
      ),
  };
}

export function observedCompilerSystem(
  compiler: typeof ts,
  configPath: string,
  system: ts.System = compiler.sys,
): ts.System {
  return {
    ...system,
    ...observedResolutionHost(compiler, configPath, system),
    readDirectory: (...arguments_) => {
      const read = () =>
        readTypeScriptDirectoryWithReplay(
          compiler,
          system === ts.sys &&
            system.readDirectory === defaultTypeScriptReadDirectory &&
            system.realpath === defaultTypeScriptRealpath,
          arguments_,
        );
      const value = read();
      const descriptor = typeScriptDirectoryDescriptor(arguments_);
      observeAnalysisRead({
        descriptor,
        key: JSON.stringify(descriptor),
        path: arguments_[0],
        value,
        read,
      });
      return value;
    },
    ...(system.getFileSize && {
      getFileSize: (file: string) =>
        readAnalysisInput(file, () => system.getFileSize!(file), 'file-size'),
    }),
    useCaseSensitiveFileNames: system.useCaseSensitiveFileNames,
  };
}

export function observedConfigSystem(
  compiler: typeof ts,
  configPath: string,
): ts.System {
  return {
    ...observedCompilerSystem(compiler, configPath),
    readFile: (file, encoding) =>
      readSourceConfigText(file, undefined, (name) =>
        compiler.sys.readFile(name, encoding),
      ),
  };
}
