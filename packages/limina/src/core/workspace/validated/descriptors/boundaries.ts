import type { ResolvedLiminaInputs } from '#config/runner';
import { normalizeAbsolutePath, normalizedJoinChild } from '#utils/path';
import {
  hasWorkspaceDeclaration,
  type WorkspaceRootDescriptor,
} from '#utils/workspace-root';
import { readFile } from 'node:fs/promises';
import path from 'pathe';
import type { PackageManifest } from '../../actions';
import { type CompiledExclusionRule, findExactExclusions } from '../exclusions';
import { createDescriptorCandidate } from '../shared';
import type { IslandWalkContext } from './types';

async function readPackageManifest(
  packageJsonPath: string,
  replay: IslandWalkContext['replay'],
): Promise<PackageManifest | null> {
  try {
    const text = await readFile(packageJsonPath, 'utf8');
    const manifests = replay?.nestedManifests;
    const previous = manifests?.get(packageJsonPath);
    if (previous?.text === text) return previous.manifest;
    const manifest = JSON.parse(
      text.replace(/^\u{FEFF}/u, ''),
    ) as PackageManifest;
    manifests?.set(packageJsonPath, { text, manifest });
    return manifest;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function addNestedWorkspaceBoundary(options: {
  context: IslandWalkContext;
  directory: string;
  descriptor: WorkspaceRootDescriptor;
}): void {
  options.context.result.workspaceBoundaries.push({
    inspection: {
      reason: 'Nested workspace context is discovered independently.',
      status: 'excluded',
    },
    kind: 'workspace-root',
    rootDir: options.directory,
    descriptor: options.descriptor,
  });
}

export async function isAddWorkspaceDescriptor(options: {
  canonicalDirectory?: string;
  context: IslandWalkContext;
  directory: string;
  isOwnerRoot: boolean;
  markers: ReadonlySet<string>;
  symlinkMarkers?: ReadonlySet<string>;
}): Promise<boolean> {
  if (!options.markers.has('pnpm-workspace.yaml')) return false;
  const workspaceYamlPath = path.join(options.directory, 'pnpm-workspace.yaml');
  const canonicalPath =
    options.canonicalDirectory !== undefined &&
    !options.symlinkMarkers?.has('pnpm-workspace.yaml')
      ? normalizedJoinChild(options.canonicalDirectory, 'pnpm-workspace.yaml')
      : undefined;
  options.context.result.descriptors.push(
    await createDescriptorCandidate({
      ...(canonicalPath !== undefined && { canonicalPath }),
      config: options.context.config,
      kind: 'pnpm-workspace',
      ownerDirectory: options.context.ownerRootDir,
      path: workspaceYamlPath,
      rootDir: options.directory,
    }),
  );
  if (options.isOwnerRoot) return false;
  addNestedWorkspaceBoundary({
    context: options.context,
    directory: options.directory,
    descriptor: { kind: 'pnpm-workspace', path: workspaceYamlPath },
  });
  return true;
}

function isNestedScopeExtensionEnabled(config: ResolvedLiminaInputs): boolean {
  return config.regions?.scope?.extendNestedPackageScopes === true;
}

function shouldExtendPackageScope(options: {
  config: ResolvedLiminaInputs;
  manifest: PackageManifest | null;
}): boolean {
  return (
    isNestedScopeExtensionEnabled(options.config) &&
    options.manifest !== null &&
    !Object.hasOwn(options.manifest, 'name')
  );
}

function addExtendedScope(options: {
  context: IslandWalkContext;
  directory: string;
  packageJsonPath: string;
}): void {
  options.context.result.extendedScopes.push({
    ownerDirectory: options.context.ownerRootDir,
    packageJsonPath: options.packageJsonPath,
    rootDir: options.directory,
  });
}

function addPackageBoundary(options: {
  context: IslandWalkContext;
  directory: string;
  exclusion: CompiledExclusionRule | undefined;
  packageJsonPath: string;
}): void {
  const exclusionReason = options.exclusion?.entry.reason;
  options.context.result.boundaries.push({
    excluded: options.exclusion !== undefined,
    ...(exclusionReason !== undefined && { exclusionReason }),
    kind: 'package-scope',
    packageJsonPath: options.packageJsonPath,
    rootDir: options.directory,
  });
}

async function isProcessNestedPackageScope(options: {
  context: IslandWalkContext;
  directory: string;
  packageJsonPath: string;
}): Promise<boolean> {
  const manifest = await readPackageManifest(
    options.packageJsonPath,
    options.context.replay,
  );
  return (
    isAddManifestWorkspaceBoundary({ ...options, manifest }) ||
    isProcessOrdinaryPackageScope({ ...options, manifest })
  );
}

function isProcessOrdinaryPackageScope(options: {
  context: IslandWalkContext;
  directory: string;
  packageJsonPath: string;
  manifest: PackageManifest | null;
}): boolean {
  if (
    options.context.workspacePackageRoots.has(
      normalizeAbsolutePath(options.directory),
    )
  ) {
    addPackageBoundary({ ...options, exclusion: undefined });
    return true;
  }
  const { manifest } = options;
  const exclusion = findExactExclusions({
    config: options.context.config,
    kind: 'nested-package',
    rootDir: options.directory,
    rules: options.context.rules,
  })[0];
  const isExtend = shouldExtendPackageScope({
    config: options.context.config,
    manifest,
  });
  if (isExtend && exclusion === undefined) {
    addExtendedScope(options);
    return false;
  }
  addPackageBoundary({ ...options, exclusion });
  return true;
}

export async function isAddPackageDescriptor(options: {
  canonicalDirectory?: string;
  workspaceBoundary: boolean;
  context: IslandWalkContext;
  directory: string;
  isOwnerRoot: boolean;
  markers: ReadonlySet<string>;
  symlinkMarkers?: ReadonlySet<string>;
}): Promise<boolean> {
  if (!options.markers.has('package.json')) return false;
  const packageJsonPath = path.join(options.directory, 'package.json');
  const canonicalPath =
    options.canonicalDirectory !== undefined &&
    !options.symlinkMarkers?.has('package.json')
      ? normalizedJoinChild(options.canonicalDirectory, 'package.json')
      : undefined;
  options.context.result.descriptors.push(
    await createDescriptorCandidate({
      ...(canonicalPath !== undefined && { canonicalPath }),
      config: options.context.config,
      kind: 'package-json',
      ownerDirectory: options.context.ownerRootDir,
      path: packageJsonPath,
      rootDir: options.directory,
    }),
  );
  if (options.isOwnerRoot || options.workspaceBoundary) return false;
  return isProcessNestedPackageScope({
    context: options.context,
    directory: options.directory,
    packageJsonPath,
  });
}

function isAddManifestWorkspaceBoundary(options: {
  context: IslandWalkContext;
  directory: string;
  packageJsonPath: string;
  manifest: PackageManifest | null;
}): boolean {
  if (options.manifest === null || !hasWorkspaceDeclaration(options.manifest))
    return false;
  addNestedWorkspaceBoundary({
    context: options.context,
    directory: options.directory,
    descriptor: {
      kind: 'package-json-workspaces',
      path: options.packageJsonPath,
    },
  });
  return true;
}
