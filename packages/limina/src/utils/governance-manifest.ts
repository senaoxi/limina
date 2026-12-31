import { lstatSync, readFileSync, statSync } from 'node:fs';
import path from 'pathe';
import type { PackageManifest } from '../core/workspace/package-types';
import { ancestorDirectories } from './ancestor-directories';
import { residentAnalysis } from './resident-analysis';

export interface GovernanceRootBase {
  readonly rootDir: string;
  readonly manifestPath: string;
  readonly manifest: Readonly<PackageManifest>;
}

export interface GovernanceSources {
  readonly current: Map<string, string>;
  readonly previous?: {
    readonly root: GovernanceRootBase;
    readonly texts: ReadonlyMap<string, string>;
  };
}

/**
Detect the lexical entry, including dangling links. An invalid entry is not absence.
*/
export function hasManifestEntry(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function findNearestPackageManifest(
  startDirectory: string,
): string | null {
  for (const directory of ancestorDirectories(startDirectory)) {
    const candidate = path.join(directory, 'package.json');
    if (hasManifestEntry(candidate)) return candidate;
  }
  return null;
}

function freezeManifest<T>(value: T): T {
  if (!isObjectValue(value) || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeManifest(child);
  Object.freeze(value);
  return value;
}

/**
Root location and contents are one fact for this config-resolution generation.
*/
export function resolveGovernanceManifest(
  startDirectory: string,
  sources?: GovernanceSources,
): GovernanceRootBase {
  const manifestPath = findNearestPackageManifest(startDirectory);
  if (manifestPath === null)
    throw new Error(
      `No package.json found from ${startDirectory} or its ancestors.`,
    );
  return readGovernanceManifest(manifestPath, sources);
}

export function readGovernanceManifest(
  manifestPath: string,
  sources?: GovernanceSources,
): GovernanceRootBase {
  const manifest = freezeManifest(
    readWorkspaceRootManifest(manifestPath, sources),
  );
  return Object.freeze({
    rootDir: path.dirname(manifestPath),
    manifestPath,
    manifest,
  });
}

function isObjectValue(value: unknown): value is object {
  return value !== null && typeof value === 'object';
}

export function isManifestObject(
  value: unknown,
): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function assertManifestObject(
  value: unknown,
  filePath: string,
): asserts value is Record<string, unknown> {
  if (!isManifestObject(value)) {
    throw new Error(`Invalid package.json object at ${filePath}.`);
  }
}

function readWorkspaceRootManifest(
  filePath: string,
  sources?: GovernanceSources,
): PackageManifest {
  const value: unknown = readRootManifestValue(filePath, sources);
  assertManifestObject(value, filePath);
  return value as PackageManifest;
}

export function readGovernanceText(
  filePath: string,
  sources?: GovernanceSources,
): string {
  const text = readFileSync(filePath, 'utf8');
  sources?.current.set(filePath, text);
  return text;
}

function readRootManifestValue(
  filePath: string,
  sources?: GovernanceSources,
): unknown {
  try {
    if (!statSync(filePath).isFile())
      throw new Error('Expected a regular file.');
    const raw = readGovernanceText(filePath, sources);
    const loaded = sources?.previous;
    if (
      loaded?.root.manifestPath === filePath &&
      loaded.texts.get(filePath) === raw
    )
      return loaded.root.manifest;
    const text = raw.replace(/^\u{FEFF}/u, '');
    const resident = residentAnalysis();
    if (!resident) return JSON.parse(text);
    const key = `manifest:${filePath}`;
    const previous = resident.get<{ text: string; value: unknown }>(key);
    if (previous?.text === text) return structuredClone(previous.value);
    const value = JSON.parse(text);
    resident.retain(key, { text, value }, text.length * 10, [filePath]);
    return structuredClone(value);
  } catch (error) {
    throw new Error(
      `Unable to read root package.json at ${filePath}: ${String(error)}`,
      { cause: error },
    );
  }
}
