import { existsSync, statSync } from 'node:fs';
import path from 'pathe';
import { parseDocument } from 'yaml';
import type { PackageManifest } from '../core/workspace/package-types';
import {
  findNearestPackageManifest,
  type GovernanceRootBase,
  type GovernanceSources,
  hasManifestEntry,
  isManifestObject,
  readGovernanceText,
  readWorkspaceRootManifest,
  resolveGovernanceManifest,
} from './governance-manifest';
export {
  findNearestPackageManifest,
  hasManifestEntry,
  readGovernanceManifest,
  readWorkspaceRootManifest,
  resolveGovernanceManifest,
  type GovernanceRootBase,
} from './governance-manifest';

export type SupportedPackageManager = 'pnpm' | 'npm' | 'yarn' | 'bun';

export interface WorkspaceRootDescriptor {
  kind: 'pnpm-workspace' | 'package-json-workspaces';
  path: string;
}

export type ResolvedGovernanceRoot =
  | (GovernanceRootBase & {
      readonly kind: 'workspace';
      readonly descriptor: WorkspaceRootDescriptor;
      readonly packageManager: SupportedPackageManager;
    })
  | (GovernanceRootBase & { readonly kind: 'single-package' });

export type ResolvedWorkspaceRoot = Extract<
  ResolvedGovernanceRoot,
  { kind: 'workspace' }
>;

const loadedSources = new WeakMap<
  ResolvedGovernanceRoot,
  ReadonlyMap<string, string>
>();

export function bindGovernanceSources(
  root: ResolvedGovernanceRoot,
  texts: ReadonlyMap<string, string>,
): void {
  loadedSources.set(root, texts);
}

export function resolveGovernanceRoot(
  configPath: string,
  current?: Map<string, string>,
  root?: ResolvedGovernanceRoot,
): ResolvedGovernanceRoot {
  const texts = root && loadedSources.get(root);
  const sources = current && {
    current,
    ...(root && texts && { previous: { root, texts } }),
  };
  return classifyGovernanceRoot(
    resolveGovernanceManifest(path.dirname(configPath), sources),
    sources,
  );
}

export function classifyGovernanceRoot(
  root: GovernanceRootBase,
  sources?: GovernanceSources,
): ResolvedGovernanceRoot {
  const descriptor = findWorkspaceRootDescriptor(root.rootDir, root.manifest);
  return descriptor === null
    ? Object.freeze({ ...root, kind: 'single-package' })
    : Object.freeze(resolveWorkspaceDescriptor(root, descriptor, sources));
}

// Only for a root whose manifest and descriptor contents are independently
// guarded. A closer package boundary or an inferred manager can still change.
export function isCurrentGovernanceSelection(
  configPath: string,
  root: ResolvedGovernanceRoot,
): boolean {
  const manifest = findNearestPackageManifest(path.dirname(configPath));
  if (manifest !== root.manifestPath || !statSync(manifest).isFile())
    return false;
  const descriptor = findWorkspaceRootDescriptor(root.rootDir, root.manifest);
  return root.kind === 'single-package'
    ? descriptor === null
    : descriptor?.kind === root.descriptor.kind &&
        (descriptor.kind === 'pnpm-workspace' ||
          resolveManifestManager(root) === root.packageManager);
}

export function hasWorkspaceDeclaration(manifest: object): boolean {
  return Object.hasOwn(manifest, 'workspaces');
}

/**
Descriptor detection deliberately does not resolve the nested manager.
*/
export function findWorkspaceRootDescriptor(
  rootDirectory: string,
  manifest?: Readonly<PackageManifest>,
): WorkspaceRootDescriptor | null {
  const yamlPath = path.join(rootDirectory, 'pnpm-workspace.yaml');
  return hasManifestEntry(yamlPath)
    ? { kind: 'pnpm-workspace', path: yamlPath }
    : findManifestDescriptor(rootDirectory, manifest);
}

function findManifestDescriptor(
  rootDirectory: string,
  manifest?: Readonly<PackageManifest>,
): WorkspaceRootDescriptor | null {
  const manifestPath = path.join(rootDirectory, 'package.json');
  const contents = manifest ?? readLocalManifest(manifestPath);
  return isWorkspaceManifest(contents)
    ? { kind: 'package-json-workspaces', path: manifestPath }
    : null;
}

function isWorkspaceManifest(manifest: PackageManifest | null): boolean {
  return manifest !== null && hasWorkspaceDeclaration(manifest);
}
function readLocalManifest(manifestPath: string): PackageManifest | null {
  return hasManifestEntry(manifestPath)
    ? readWorkspaceRootManifest(manifestPath)
    : null;
}

export function parsePackageManager(value: unknown): SupportedPackageManager {
  if (typeof value !== 'string')
    throw new Error(
      'Invalid packageManager declaration: expected manager@version.',
    );
  const match = /^([^@\s]+)@(\S+)$/u.exec(value);
  if (match === null)
    throw new Error(`Invalid packageManager declaration: ${value}.`);
  return supportedManager(match[1]!);
}

function supportedManager(manager: string): SupportedPackageManager {
  if (['pnpm', 'npm', 'yarn', 'bun'].includes(manager))
    return manager as SupportedPackageManager;
  throw new Error(`Unsupported package manager: ${manager}.`);
}

const rootLockfiles: Record<SupportedPackageManager, readonly string[]> = {
  pnpm: ['pnpm-lock.yaml'],
  npm: ['package-lock.json', 'npm-shrinkwrap.json'],
  yarn: ['yarn.lock'],
  bun: ['bun.lock', 'bun.lockb'],
};

export function inferPackageManagerFromRootLockfiles(
  rootDirectory: string,
): SupportedPackageManager {
  const managers = (
    Object.keys(rootLockfiles) as SupportedPackageManager[]
  ).filter((manager) =>
    rootLockfiles[manager].some((file) =>
      existsSync(path.join(rootDirectory, file)),
    ),
  );
  if (managers.length > 1)
    throw new Error(
      `Ambiguous package manager at ${rootDirectory}: ${managers.join(', ')}.`,
    );
  const manager = managers[0];
  if (manager === undefined)
    throw new Error(
      `Package manager undetermined at ${rootDirectory}. Declare packageManager or a same-root lockfile.`,
    );
  return manager;
}

function readExplicitManager(
  manifest: Readonly<PackageManifest>,
): SupportedPackageManager | undefined {
  return Object.hasOwn(manifest, 'packageManager')
    ? parsePackageManager(manifest.packageManager)
    : undefined;
}

function resolvePnpmManager({
  rootDir,
  manifest,
}: GovernanceRootBase): SupportedPackageManager {
  const explicit = readExplicitManager(manifest);
  if (explicit !== undefined && explicit !== 'pnpm') {
    throw new Error(
      `Conflicting package manager at ${rootDir}: pnpm-workspace.yaml with ${explicit}.`,
    );
  }
  return 'pnpm';
}

function resolveManifestManager({
  rootDir,
  manifest,
}: GovernanceRootBase): SupportedPackageManager {
  const manager =
    readExplicitManager(manifest) ??
    inferPackageManagerFromRootLockfiles(rootDir);
  if (manager === 'pnpm')
    throw new Error(
      `pnpm-workspace.yaml missing at ${rootDir}; pnpm requires its own workspace descriptor.`,
    );
  return manager;
}

/**
Capability-only resolution. Single-package governance does not call this.
*/
export function resolveGovernancePackageManager(
  root: ResolvedGovernanceRoot,
): SupportedPackageManager {
  return root.kind === 'workspace'
    ? root.packageManager
    : (readExplicitManager(root.manifest) ??
        inferPackageManagerFromRootLockfiles(root.rootDir));
}

function resolveWorkspaceDescriptor(
  root: GovernanceRootBase,
  descriptor: WorkspaceRootDescriptor,
  sources?: GovernanceSources,
): ResolvedWorkspaceRoot {
  const packageManager =
    descriptor.kind === 'pnpm-workspace'
      ? inspectPnpmWorkspace(root, descriptor, sources)
      : inspectManifestWorkspace(root);
  return { ...root, kind: 'workspace', descriptor, packageManager };
}

function inspectPnpmWorkspace(
  root: GovernanceRootBase,
  descriptor: WorkspaceRootDescriptor,
  sources?: GovernanceSources,
): SupportedPackageManager {
  const text = readGovernanceText(descriptor.path, sources);
  if (sources?.previous?.texts.get(descriptor.path) !== text) {
    const document = parseDocument(text);
    if (document.errors.length > 0) throw document.errors[0];
    validatePnpmPackages(document.toJSON());
  }
  return resolvePnpmManager(root);
}

function validatePnpmPackages(value: unknown): void {
  if (!isManifestObject(value)) return;
  if (Object.hasOwn(value, 'packages'))
    validateWorkspaceGlobs(value.packages, 'pnpm');
}

function getManifestWorkspaceGlobs(
  declaration: unknown,
  manager: SupportedPackageManager,
): unknown {
  return manager === 'npm' || Array.isArray(declaration)
    ? declaration
    : getWorkspaceObjectPackages(declaration);
}

function getWorkspaceObjectPackages(declaration: unknown): unknown {
  return isManifestObject(declaration) ? declaration.packages : undefined;
}

function inspectManifestWorkspace(
  root: GovernanceRootBase,
): SupportedPackageManager {
  const manager = resolveManifestManager(root);
  validateWorkspaceGlobs(
    getManifestWorkspaceGlobs(root.manifest.workspaces, manager),
    manager,
  );
  return manager;
}

function validateWorkspaceGlobs(
  value: unknown,
  manager: SupportedPackageManager,
): void {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string'))
    throw new Error(
      `Invalid ${manager} workspace declaration: expected a string array.`,
    );
}
