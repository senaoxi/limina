import type {
  ResolvedLiminaConfig,
  SourceKnipCacheOptions,
  SourceKnipWorkspaceConfig,
} from '#config/runner';
import {
  getManifestPackageName,
  isNamedWorkspacePackage,
  type WorkspacePackage,
} from '#core/workspace/actions';
import { formatUnknownValue, isPlainRecord } from '#utils/values';
import path from 'pathe';
import {
  getPackageOwnerIdentity,
  type PackageOwnerIdentity,
} from '../../core/workspace/owner-identity';
import type { ValidatedWorkspaceContext } from '../../core/workspace/validated-context';
import { createSourceKnipConfigFinding, type SourceFinding } from '../findings';

export interface SourceKnipWorkspaceConfigRecord
  extends Record<string, unknown> {
  readonly cache?: boolean | SourceKnipCacheOptions;
  readonly field: string;
  readonly owner: WorkspacePackage;
  readonly ownerIdentity: PackageOwnerIdentity;
}
interface KnipConfigCollection {
  config: ResolvedLiminaConfig;
  configs: Map<PackageOwnerIdentity, SourceKnipWorkspaceConfigRecord>;
  findings: SourceFinding[];
  workspaceContext: ValidatedWorkspaceContext;
}

const sourceKnipWorkspaceConfigKeys = new Set([
  'cache',
  'entry',
  'ignoreDependencies',
  'ignoreFiles',
]);

export function formatSourceKnipWorkspaceField(packageName: string): string {
  return `source.knip.workspaces[${JSON.stringify(packageName)}]`;
}

function configValueLines(value: unknown): string[] {
  return value === undefined ? [] : [`  value: ${formatUnknownValue(value)}`];
}

function configFinding(options: {
  field: string;
  reason: string;
  value?: unknown;
  owner?: WorkspacePackage;
}): SourceFinding {
  const title = 'Invalid source Knip workspace config';
  return createSourceKnipConfigFinding({
    field: options.field,
    kind: 'workspace',
    title,
    packageJsonPath:
      options.owner === undefined
        ? undefined
        : path.join(options.owner.directory, 'package.json'),
    packageName: options.owner?.name,
    reason: options.reason,
    value: options.value,
    lines: [
      `${title}:`,
      `  field: ${options.field}`,
      `  reason: ${options.reason}`,
      ...configValueLines(options.value),
    ],
  });
}

function addOwnerConfig(
  options: KnipConfigCollection & {
    field: string;
    owner: WorkspacePackage | undefined;
    raw: SourceKnipWorkspaceConfig | undefined;
  },
): void {
  if (options.owner === undefined) {
    options.findings.push(
      configFinding({
        field: options.field,
        reason:
          'config must select an activated package; source.knip.root cannot activate an excluded root.',
      }),
    );
    return;
  }
  if (!isPlainRecord(options.raw)) {
    options.findings.push(
      configFinding({
        ...options,
        reason: 'workspace config values must be objects.',
        value: options.raw,
      }),
    );
    return;
  }
  addUnknownOwnerFields({ ...options, raw: options.raw });
  const ownerIdentity = getPackageOwnerIdentity(
    options.workspaceContext,
    options.owner.directory,
  );
  options.configs.set(ownerIdentity, {
    ...options.raw,
    field: options.field,
    owner: options.owner,
    ownerIdentity,
  });
}

function addUnknownOwnerFields(
  options: Parameters<typeof addOwnerConfig>[0] & {
    raw: Record<string, unknown>;
  },
): void {
  for (const [key, value] of Object.entries(options.raw)) {
    if (!sourceKnipWorkspaceConfigKeys.has(key))
      options.findings.push(
        configFinding({
          ...options,
          field: `${options.field}.${key}`,
          reason: 'unknown source Knip workspace config field.',
          value,
        }),
      );
  }
}

function addNamedConfigs(
  options: KnipConfigCollection,
  workspaces: Record<string, SourceKnipWorkspaceConfig> | undefined,
): void {
  if (workspaces === undefined) return;
  if (!isPlainRecord(workspaces)) {
    options.findings.push(
      configFinding({
        field: 'source.knip.workspaces',
        reason: 'workspaces must be an object keyed by workspace package name.',
        value: workspaces,
      }),
    );
    return;
  }
  const entries = Object.entries(workspaces);
  if (entries.length === 0) return;
  const owners = indexNamedOwners(options);
  for (const [name, raw] of entries)
    addNamedConfig({ ...options, name, raw, owner: owners.get(name.trim()) });
}

function indexNamedOwners(options: KnipConfigCollection) {
  const owners = new Map<string, WorkspacePackage>();
  for (const owner of options.workspaceContext.packages)
    if (
      isNamedWorkspacePackage(owner) &&
      owner.directory !== options.config.governanceRoot.rootDir &&
      !owners.has(owner.name)
    )
      owners.set(owner.name, owner);
  return owners;
}

function addNamedConfig(
  options: KnipConfigCollection & {
    name: string;
    owner: WorkspacePackage | undefined;
    raw: SourceKnipWorkspaceConfig;
  },
): void {
  const field = formatSourceKnipWorkspaceField(options.name);
  if (isRootName(options.config, options.name.trim())) {
    options.findings.push(
      configFinding({
        field,
        reason:
          'The governance root package must be configured through source.knip.root.',
      }),
    );
    return;
  }
  if (options.owner === undefined) {
    options.findings.push(
      configFinding({
        field,
        reason:
          'workspace config keys must name packages discovered in the workspace and activated for this run.',
      }),
    );
    return;
  }
  addOwnerConfig({ ...options, field });
}

function isRootName(config: ResolvedLiminaConfig, name: string): boolean {
  return (
    name === '.' ||
    name === getManifestPackageName(config.governanceRoot.manifest)
  );
}

/**
Public name/root addressing ends here; downstream keys are validated owners.
*/
export function collectSourceKnipWorkspaceConfigs(options: {
  config: ResolvedLiminaConfig;
  findings: SourceFinding[];
  workspaceContext: ValidatedWorkspaceContext;
}): Map<PackageOwnerIdentity, SourceKnipWorkspaceConfigRecord> {
  const configs = new Map<
    PackageOwnerIdentity,
    SourceKnipWorkspaceConfigRecord
  >();
  const knip = options.config.source?.knip;
  if (!knip || typeof knip !== 'object' || Array.isArray(knip)) return configs;
  if (Object.hasOwn(knip, 'root'))
    addOwnerConfig({
      ...options,
      configs,
      field: 'source.knip.root',
      raw: knip.root,
      owner: options.workspaceContext.packages.find(
        (entry) => entry.directory === options.config.governanceRoot.rootDir,
      ),
    });
  addNamedConfigs({ ...options, configs }, knip.workspaces);
  return configs;
}
