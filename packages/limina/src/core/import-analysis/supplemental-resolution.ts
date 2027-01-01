import {
  hasModuleSpecifierQueryOrFragment,
  isBarePackageSpecifier,
} from '#utils/module-specifier';
import { normalizeAbsolutePath, normalizeSlashes } from '#utils/path';
import { createRequire } from 'node:module';
import { type ResolveResult, ResolverFactory } from 'oxc-resolver';
import path from 'pathe';
import ts from 'typescript';
import { nativeFingerprint } from '../typescript-semantic/native-file-identity';
import { getPackageRootSpecifier } from '../workspace/package-dependencies';
import type { WorkspaceRegionPathIndex } from '../workspace/validated-context';
import {
  createResolverOptions,
  hasTypeScriptOnlyResolutionOptions,
} from './resolver-profile';

const resolverVersion = (
  createRequire(import.meta.url)('oxc-resolver/package.json') as {
    version: string;
  }
).version;

export type SupplementalResolvers = Map<
  string,
  { factory: ResolverFactory; results: Map<string, ResolveResult> }
>;

export interface SupplementalResolutionRequest {
  readonly resolvers?: SupplementalResolvers;
  readonly activatedRegions?: WorkspaceRegionPathIndex;
  requestId: string;
  contextId: string;
  importer: string;
  specifier: string;
  mode: ts.ResolutionMode;
  options: ts.CompilerOptions;
  configPath: string;
  extensions: string[];
}
export type SupplementalResolution = {
  readonly requestId: string;
  readonly contextId: string;
  readonly profile: string;
  readonly resolver: string;
} & (
  | { readonly state: 'resolved'; readonly target: string }
  | {
      readonly state: 'unresolved' | 'unsupported' | 'unavailable' | 'failed';
      readonly reason: string;
    }
);

// Oxc only exposes text for PackagePathNotExported. Accept this one negative
// lookup only when the request, condition list and both paths agree and the
// linked directory is the named workspace provider. Malformed manifests,
// invalid targets and unfamiliar messages remain unavailable.
function isWorkspaceSubpathMiss(
  error: string,
  input: SupplementalResolutionRequest,
  conditions: readonly string[],
  regions?: WorkspaceRegionPathIndex,
): boolean {
  const { specifier } = input;
  if (!regions || !isBarePackageSpecifier(specifier)) return false;
  const name = getPackageRootSpecifier(specifier);
  if (!specifier.startsWith(`${name}/`)) return false;
  const subpath = `.${specifier.slice(name.length)}`;
  const profile = conditions
    .map((condition) => JSON.stringify(condition))
    .join(', ');
  const prefix = `${JSON.stringify(subpath)} is not exported under the conditions [${profile}] from package `;
  if (!error.startsWith(prefix)) return false;
  const separator = ' (see exports field in ';
  const index = error.indexOf(separator, prefix.length);
  if (index === -1) return false;
  const directory = normalizeSlashes(error.slice(prefix.length, index));
  if (
    !path.isAbsolute(directory) ||
    normalizeSlashes(error.slice(index + separator.length)) !==
      `${directory}/package.json)`
  )
    return false;
  const { package: target, canonicalPath } = regions.classifyPath(directory);
  const importer = regions.findPackageForPath(input.importer);
  return (
    importer !== null &&
    target?.name === name &&
    regions.classifyPath(target.directory).canonicalPath === canonicalPath &&
    target.directory !== importer.directory
  );
}

/** Fresh factories deliberately do not retain positive or negative lookups across
 * collections. A physical result is not a compiler resolution or load grant. */
export function discoverSupplementalTarget({
  resolvers,
  activatedRegions,
  ...input
}: SupplementalResolutionRequest): SupplementalResolution {
  const api = ts as typeof ts & {
    getConditions?: (
      options: ts.CompilerOptions,
      mode: ts.ResolutionMode,
    ) => string[];
  };
  const conditions = api.getConditions?.(input.options, input.mode);
  const profile = nativeFingerprint([input, conditions, resolverVersion]);
  const base = {
    requestId: input.requestId,
    contextId: input.contextId,
    profile,
    resolver: `oxc-resolver@${resolverVersion}`,
  };
  if (hasModuleSpecifierQueryOrFragment(input.specifier))
    return { ...base, state: 'unsupported', reason: 'module-host-suffix' };
  if (
    conditions === undefined ||
    hasTypeScriptOnlyResolutionOptions(input.options)
  )
    return {
      ...base,
      state: 'unsupported',
      reason: 'request-resolution-profile-unavailable',
    };
  try {
    const options = {
      ...createResolverOptions({
        compilerOptions: input.options,
        configPath: input.configPath,
        extensions: input.extensions,
      }),
      conditionNames: conditions,
    };
    // A single synchronous collection can share an OXC filesystem view.
    // Never carry positive or negative results into another project or pass.
    const key = JSON.stringify(options);
    let resolver = resolvers?.get(key);
    if (!resolver) {
      resolver = { factory: new ResolverFactory(options), results: new Map() };
      resolvers?.set(key, resolver);
    }
    const query = JSON.stringify([input.importer, input.specifier]);
    const cached = resolver.results.get(query);
    const result =
      cached ??
      resolver.factory.resolveFileSync(input.importer, input.specifier);
    if (result.path !== undefined) {
      if (!cached) resolver.results.set(query, result);
      return {
        ...base,
        state: 'resolved',
        target: normalizeAbsolutePath(result.path),
      };
    }
    // The binding exposes errors as text, not typed lookup failures. Do not
    // claim a completed miss from an arbitrary resolver error.
    const isUnresolved =
      result.error === undefined ||
      result.error === `Cannot find module '${input.specifier}'` ||
      isWorkspaceSubpathMiss(result.error, input, conditions, activatedRegions);
    if (!cached && isUnresolved) resolver.results.set(query, result);
    return {
      ...base,
      state: isUnresolved ? 'unresolved' : 'unavailable',
      reason: result.error ?? 'no-physical-target',
    };
  } catch (error) {
    return {
      ...base,
      state: 'failed',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
