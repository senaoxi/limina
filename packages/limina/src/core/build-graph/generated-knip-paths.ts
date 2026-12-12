import {
  normalizeAbsolutePath,
  toPosixPath,
  toRelativePath,
} from '#utils/path';
import path from 'pathe';
import { createExternalArtifactStableId } from '../../domain/artifacts/namespace';
import type {
  GeneratedKnipPackageConfig,
  GeneratedKnipPackageDiagnostic,
  PreparedGeneratedKnipPackageConfig,
} from './generated-knip';

function isExternalPackageDirectory(relativeDirectory: string): boolean {
  return (
    relativeDirectory === '..' || relativeDirectory.startsWith(`..${path.sep}`)
  );
}

function getRelativeKnipConfigPath(relativeDirectory: string): string {
  if (relativeDirectory === '.') {
    return path.join('.limina/knip', 'tsconfig.knip.json');
  }

  return isExternalPackageDirectory(relativeDirectory)
    ? path.join(
        '.limina/knip/external',
        createExternalArtifactStableId(toPosixPath(relativeDirectory)),
        'tsconfig.knip.json',
      )
    : path.join('.limina/knip', relativeDirectory, 'tsconfig.knip.json');
}

export function getGeneratedKnipConfigPath(options: {
  packageDirectory: string;
  rootDir: string;
}): string {
  const relativeDirectory = toRelativePath(
    options.rootDir,
    options.packageDirectory,
  );
  return normalizeAbsolutePath(
    path.join(options.rootDir, getRelativeKnipConfigPath(relativeDirectory)),
  );
}

export function createGeneratedKnipContent(options: {
  configPath: string;
  references: string[];
}): PreparedGeneratedKnipPackageConfig['content'] {
  return {
    files: [],
    references: options.references.map((referencePath) => ({
      path: toPosixPath(
        path.relative(path.dirname(options.configPath), referencePath),
      ),
    })),
  };
}

function toRootRelativePath(rootDirectory: string, targetPath: string): string {
  return toPosixPath(toRelativePath(rootDirectory, targetPath));
}

function mapPackageConfigPaths(
  config: GeneratedKnipPackageConfig,
  mapPath: (filePath: string) => string,
): GeneratedKnipPackageConfig {
  return {
    ...config,
    configPath: mapPath(config.configPath),
    packageDirectory: mapPath(config.packageDirectory),
    packageJsonPath: mapPath(config.packageJsonPath),
    references: config.references.map(mapPath),
    scripts: config.scripts.map((script) => ({
      ...script,
      configPath: mapPath(script.configPath),
    })),
  };
}

export function toManifestRelativePackageConfig(options: {
  config: GeneratedKnipPackageConfig;
  rootDir: string;
}): GeneratedKnipPackageConfig {
  return mapPackageConfigPaths(options.config, (filePath) =>
    toRootRelativePath(options.rootDir, filePath),
  );
}

function resolveRootRelativePath(rootDirectory: string, value: string): string {
  return normalizeAbsolutePath(path.join(rootDirectory, value));
}

export function resolveGeneratedKnipPackageConfigs(options: {
  configs: GeneratedKnipPackageConfig[];
  rootDir: string;
}): GeneratedKnipPackageConfig[] {
  return options.configs.map((config) =>
    mapPackageConfigPaths(config, (filePath) =>
      resolveRootRelativePath(options.rootDir, filePath),
    ),
  );
}

export function resolveGeneratedKnipPackageDiagnostics(options: {
  diagnostics: GeneratedKnipPackageDiagnostic[];
  rootDir: string;
}): GeneratedKnipPackageDiagnostic[] {
  return options.diagnostics.map((diagnostic) => ({
    ...diagnostic,
    packageJsonPath: resolveRootRelativePath(
      options.rootDir,
      diagnostic.packageJsonPath,
    ),
  }));
}

export function toManifestRelativeDiagnostic(
  diagnostic: GeneratedKnipPackageDiagnostic,
  rootDirectory: string,
): GeneratedKnipPackageDiagnostic {
  return {
    ...diagnostic,
    packageJsonPath: toRootRelativePath(
      rootDirectory,
      diagnostic.packageJsonPath,
    ),
  };
}
