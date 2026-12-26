import {
  isPathInsideDirectory,
  normalizeAbsolutePath,
  normalizeSlashes,
  toRelativePath,
} from '#utils/path';
import { isPlainRecord } from '#utils/values';
import path from 'pathe';
import {
  collectPackageManifestEntryTargets,
  collectSourceCandidatesForManifestTarget,
  normalizeManifestTargetPath,
} from './manifest-entries';
import type { KnipConfigReader } from './routing';
import type { OwnerSourceModuleSet } from './unused/types';

interface ProjectDirectories {
  outDir: string;
  rootDir: string;
}

function collectVirtualProjectDirectories(
  references: readonly string[],
  readConfig: KnipConfigReader,
): ProjectDirectories[] {
  const visited = new Set<string>();
  const pending = references.map(normalizeAbsolutePath);
  const projects: ProjectDirectories[] = [];
  let cursor = 0;
  while (cursor < pending.length) {
    const file = pending[cursor++];
    if (visited.has(file)) continue;
    visited.add(file);
    const config = readConfig(file);
    if (!config) continue;
    for (const reference of config.references) pending.push(reference);
    const options = config.compilerOptions;
    if (
      !isPlainRecord(options) ||
      typeof options.outDir !== 'string' ||
      typeof options.rootDir !== 'string'
    )
      continue;
    const directory = path.dirname(file);
    projects.push({
      outDir: normalizeAbsolutePath(path.resolve(directory, options.outDir)),
      rootDir: normalizeAbsolutePath(path.resolve(directory, options.rootDir)),
    });
  }
  return projects;
}

function collectEntryTargets(moduleSet: OwnerSourceModuleSet): string[] {
  return collectPackageManifestEntryTargets(moduleSet.owner.manifest)
    .map(normalizeManifestTargetPath)
    .filter((target): target is string => target !== null);
}

function collectTargetSourcePatterns(options: {
  directories: ProjectDirectories;
  moduleSet: OwnerSourceModuleSet;
  sourceFiles: ReadonlySet<string>;
  target: string;
}): string[] {
  const outputPath = normalizeAbsolutePath(
    path.resolve(options.moduleSet.owner.directory, options.target),
  );
  if (!isPathInsideDirectory(outputPath, options.directories.outDir)) return [];
  const relativeOutputPath = normalizeSlashes(
    path.relative(options.directories.outDir, outputPath),
  );
  return collectSourceCandidatesForManifestTarget(relativeOutputPath).flatMap(
    (candidate) => {
      const sourcePath = normalizeAbsolutePath(
        path.resolve(options.directories.rootDir, candidate),
      );
      if (!options.sourceFiles.has(sourcePath)) return [];
      return [
        normalizeSlashes(
          toRelativePath(options.moduleSet.owner.directory, sourcePath),
        ),
      ];
    },
  );
}

function collectProjectEntryPatterns(options: {
  directories: ProjectDirectories;
  entryTargets: readonly string[];
  moduleSet: OwnerSourceModuleSet;
  sourceFiles: ReadonlySet<string>;
}): string[] {
  return options.entryTargets.flatMap((target) =>
    collectTargetSourcePatterns({ ...options, target }),
  );
}

export function collectGeneratedArtifactSourceEntryPatterns(options: {
  references: readonly string[];
  readConfig: KnipConfigReader;
  moduleSet: OwnerSourceModuleSet;
}): string[] {
  const entryTargets = collectEntryTargets(options.moduleSet);
  if (entryTargets.length === 0) return [];
  const sourceFiles = new Set(
    options.moduleSet.files.map(normalizeAbsolutePath),
  );
  const projects = collectVirtualProjectDirectories(
    options.references,
    options.readConfig,
  );
  const patterns = projects.flatMap((directories) =>
    collectProjectEntryPatterns({
      directories,
      entryTargets,
      moduleSet: options.moduleSet,
      sourceFiles,
    }),
  );
  for (const project of options.moduleSet.projects) {
    if (!project.outDir || !project.rootDir) continue;
    const members = project.members.filter((file) => sourceFiles.has(file));
    patterns.push(
      ...collectProjectEntryPatterns({
        directories: { outDir: project.outDir, rootDir: project.rootDir },
        moduleSet: options.moduleSet,
        entryTargets,
        sourceFiles: new Set(members),
      }),
    );
  }
  return [...new Set(patterns)].sort(
    (left, right) => Number(left > right) - Number(left < right),
  );
}
