import nativePath from 'node:path';
import path from 'pathe';
import type { BuildArtifactScope } from '../../../domain/artifacts/plan';

import {
  normalizeAbsolutePath,
  toPosixPath,
  toRelativePath,
} from '#utils/path';
import { LIMINA_ARTIFACT_DIR_NAME as generatedRootDirectoryName } from '../../../domain/artifacts/namespace';
import { getManagedSourceRelativeDirectory } from './source-paths';

interface ManagedSourcePathOptions {
  packageRootDir?: string;
  rootDir: string;
  sourceConfigPath: string;
}

interface ManagedCheckerSourcePathOptions extends ManagedSourcePathOptions {
  checkerName: string;
}

export const generatedTsconfigDirectory: string = path.join(
  generatedRootDirectoryName,
  'tsconfig',
);
export const generatedManifestPath: string = path.join(
  generatedRootDirectoryName,
  'manifest.json',
);

const generatedDtsDirectory = path.join(generatedRootDirectoryName, 'dts');
const generatedTsbuildinfoDirectory = path.join(
  generatedRootDirectoryName,
  'tsbuildinfo',
);

export function createRelativePath(fromFile: string, toPath: string): string {
  const fromRoot = nativePath.win32.parse(toPosixPath(fromFile)).root;
  const toRoot = nativePath.win32.parse(toPosixPath(toPath)).root;
  if (toRoot !== '' && toRoot !== fromRoot) return toPosixPath(toPath);
  const relativePath = toPosixPath(
    path.relative(path.dirname(fromFile), toPath),
  );

  return relativePath.startsWith('.') ? relativePath : `./${relativePath}`;
}

export function createSourceConfigScope(sourceConfigPath: string): string {
  return path.basename(sourceConfigPath);
}

function createSuffixedConfigFileName(
  sourceFileName: string,
  suffix: 'build' | 'dts' | 'output',
): string {
  if (sourceFileName === 'tsconfig.json') {
    return `tsconfig.${suffix}.json`;
  }
  return sourceFileName.endsWith('.json')
    ? `${sourceFileName.slice(0, -'.json'.length)}.${suffix}.json`
    : sourceFileName;
}

function joinManagedPath(
  options: ManagedSourcePathOptions,
  prefixSegments: readonly string[],
  fileName: string,
): string {
  const relativeDirectory = getManagedSourceRelativeDirectory(options);
  return normalizeAbsolutePath(
    path.join(
      options.rootDir,
      ...prefixSegments,
      relativeDirectory === '.' ? '' : relativeDirectory,
      fileName,
    ),
  );
}

export function getGeneratedDtsConfigPath(
  options: ManagedCheckerSourcePathOptions,
): string {
  const relativeSourcePath = toRelativePath(
    options.rootDir,
    options.sourceConfigPath,
  );
  return joinManagedPath(
    options,
    [generatedTsconfigDirectory, 'checkers', options.checkerName, 'projects'],
    createSuffixedConfigFileName(path.basename(relativeSourcePath), 'dts'),
  );
}

export function getGeneratedSolutionBuildConfigPath(
  options: ManagedCheckerSourcePathOptions,
): string {
  return joinManagedPath(
    options,
    [generatedTsconfigDirectory, 'checkers', options.checkerName, 'solutions'],
    'tsconfig.build.json',
  );
}

export function getGeneratedLeafSolutionBuildConfigPath(
  options: ManagedCheckerSourcePathOptions,
): string {
  return joinManagedPath(
    options,
    [generatedTsconfigDirectory, 'checkers', options.checkerName, 'solutions'],
    createSuffixedConfigFileName(
      path.basename(options.sourceConfigPath),
      'build',
    ),
  );
}

export function getGeneratedOutputProjectConfigPath(
  options: ManagedCheckerSourcePathOptions & { scope?: BuildArtifactScope },
): string {
  const relativeSourcePath = toRelativePath(
    options.rootDir,
    options.sourceConfigPath,
  );
  return joinManagedPath(
    options,
    [
      options.scope
        ? path.join(generatedRootDirectoryName, options.scope.directory)
        : path.join(
            generatedTsconfigDirectory,
            'checkers',
            options.checkerName,
            'outputs',
          ),
      'projects',
    ],
    createSuffixedConfigFileName(path.basename(relativeSourcePath), 'output'),
  );
}

export function getGeneratedOutputSolutionConfigPath(
  options: ManagedCheckerSourcePathOptions & { scope?: BuildArtifactScope },
): string {
  return joinManagedPath(
    options,
    [
      options.scope
        ? path.join(generatedRootDirectoryName, options.scope.directory)
        : path.join(
            generatedTsconfigDirectory,
            'checkers',
            options.checkerName,
            'outputs',
          ),
      'solutions',
    ],
    'tsconfig.output.json',
  );
}

export function getGeneratedCheckerEntryPath(options: {
  checkerName: string;
  rootDir: string;
}): string {
  return normalizeAbsolutePath(
    path.join(
      options.rootDir,
      generatedTsconfigDirectory,
      'checkers',
      options.checkerName,
      'tsconfig.build.json',
    ),
  );
}

function getGeneratedOutputDirectory(
  options: ManagedCheckerSourcePathOptions,
): string {
  return joinManagedPath(
    options,
    [generatedDtsDirectory, 'checkers', options.checkerName],
    createSourceConfigScope(options.sourceConfigPath),
  );
}

export function getGeneratedTsBuildInfoPath(
  options: ManagedCheckerSourcePathOptions,
): string {
  return joinManagedPath(
    options,
    [generatedTsbuildinfoDirectory, 'checkers', options.checkerName],
    `${createSourceConfigScope(options.sourceConfigPath)}.tsbuildinfo`,
  );
}

export function getGeneratedOutputTsBuildInfoPath(
  options: ManagedSourcePathOptions,
): string {
  return joinManagedPath(
    options,
    [generatedTsbuildinfoDirectory, 'build'],
    `${createSourceConfigScope(options.sourceConfigPath)}.tsbuildinfo`,
  );
}

export { LIMINA_ARTIFACT_DIR_NAME as generatedRootDirName } from '../../../domain/artifacts/namespace';
export { getGeneratedOutputDirectory as getGeneratedOutDir };
