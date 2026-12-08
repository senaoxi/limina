import {
  observeAnalysisRead,
  readAnalysisInput,
  readTypeScriptContentInput,
  typeScriptDirectoryDescriptor,
} from '#utils/analysis-input';
import { readSourceConfigText } from '#utils/source-config-text';
import path from 'node:path';
import ts from 'typescript';
import { observePathRead } from '../analysis-cache/physical-probe';

const defaultTypeScriptReadFile = ts.sys.readFile;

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
      observePathRead(file, 'file', () => system.fileExists(file), reader),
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
        () => system.directoryExists(file),
        reader,
      ),
    getDirectories: (file) =>
      observePathRead(
        file,
        'directories',
        () => system.getDirectories(file),
        reader,
      ),
    realpath: (file) =>
      observePathRead(file, 'realpath', () => system.realpath!(file), reader),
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
      const read = () => system.readDirectory(...arguments_);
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
