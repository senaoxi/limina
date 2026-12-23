import type { ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import type { WorkspacePackage } from '#core/workspace/actions';
import { normalizeAbsolutePath, toRelativePath } from '#utils/path';
import path from 'pathe';
import {
  getPackageOwnerIdentity,
  type PackageOwnerIdentity,
} from '../../core/workspace/owner-identity';
import type { ValidatedWorkspaceContext } from '../../core/workspace/validated-context';
import type { KnipPlans } from '../../governance/verdict-cache';
import type { KnipSourceAnalysisGroup } from '../knip';

export {
  collectSourceKnipWorkspaceConfigs,
  formatSourceKnipWorkspaceField,
  type SourceKnipWorkspaceConfigRecord,
} from './workspace-config';

interface VirtualKnipConfig {
  extends?: unknown;
  references?: readonly { readonly path?: unknown }[];
}

export type KnipGeneratedGraphSlice = Pick<
  GeneratedTsconfigGraphResult,
  'generatedFiles' | 'generatedKnipConfigs' | 'generatedKnipDiagnostics'
>;

export function createKnipSourceAnalysisGroups(options: {
  config: ResolvedLiminaConfig;
  generatedGraph: Pick<
    KnipGeneratedGraphSlice,
    'generatedFiles' | 'generatedKnipConfigs'
  >;
  requiredOwnerIdentities: Set<PackageOwnerIdentity>;
  plans?: KnipPlans;
  workspacePackages: WorkspacePackage[];
  workspaceContext: ValidatedWorkspaceContext;
}): KnipSourceAnalysisGroup[] {
  const generatedByOwner = new Map(
    options.generatedGraph.generatedKnipConfigs.map((entry) => [
      getPackageOwnerIdentity(options.workspaceContext, entry.packageDirectory),
      entry,
    ]),
  );
  return options.workspacePackages.flatMap((workspacePackage) => {
    const directory = workspacePackage.directory;
    const identity = getPackageOwnerIdentity(
      options.workspaceContext,
      directory,
    );
    if (!options.requiredOwnerIdentities.has(identity)) return [];
    const workspaceNames = [
      toRelativePath(options.config.governanceRoot.rootDir, directory),
    ];
    const generated = generatedByOwner.get(identity);
    if (!generated) return [{ workspaceNames }];
    const references = (
      options.plans?.[identity]?.closure ??
      collectKnipConfigClosure(
        generated.references,
        options.generatedGraph.generatedFiles,
      )
    ).filter((file) => !options.generatedGraph.generatedFiles.has(file));
    return [
      {
        workspaceNames,
        tsConfigFile: toRelativePath(directory, generated.configPath),
        references,
      },
    ];
  });
}

function parseVirtualConfig(content: string): VirtualKnipConfig {
  return JSON.parse(content) as VirtualKnipConfig;
}

function resolveConfigReference(configPath: string, reference: string): string {
  return normalizeAbsolutePath(
    path.resolve(path.dirname(configPath), reference),
  );
}

function appendExtendedConfig(
  pending: string[],
  configPath: string,
  extendedConfig: unknown,
): void {
  if (typeof extendedConfig === 'string') {
    pending.push(resolveConfigReference(configPath, extendedConfig));
  }
}

function getConfigReferences(
  config: VirtualKnipConfig,
): readonly { readonly path?: unknown }[] {
  return config.references === undefined ? [] : config.references;
}

function appendReferencedConfigs(
  pending: string[],
  configPath: string,
  config: VirtualKnipConfig,
): void {
  for (const reference of getConfigReferences(config)) {
    if (typeof reference.path === 'string') {
      pending.push(resolveConfigReference(configPath, reference.path));
    }
  }
}

function processConfigPath(options: {
  configPath: string;
  pending: string[];
  seen: Set<string>;
  virtualFiles: ReadonlyMap<string, string>;
}): void {
  if (options.seen.has(options.configPath)) {
    return;
  }

  options.seen.add(options.configPath);
  const content = options.virtualFiles.get(options.configPath);

  if (content === undefined) return;

  const config = parseVirtualConfig(content);
  appendExtendedConfig(options.pending, options.configPath, config.extends);
  appendReferencedConfigs(options.pending, options.configPath, config);
}

export function collectKnipConfigClosure(
  references: readonly string[],
  virtualFiles: ReadonlyMap<string, string>,
): string[] {
  const seen = new Set<string>();
  const pending = references.map(normalizeAbsolutePath);

  for (const configPath of pending) {
    processConfigPath({
      configPath,
      pending,
      seen,
      virtualFiles,
    });
  }

  return [...seen].sort(
    (left, right) => Number(left > right) - Number(left < right),
  );
}
