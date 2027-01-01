import { types } from 'node:util';
import { invocationDataVersion } from './invocation-data';
import type { ResolvedLiminaConfig } from './root-types';

const boundEffectiveVersions = new WeakMap<
  ResolvedLiminaConfig,
  string | undefined
>();

const impacts = {
  regions: 'semantic',
  graph: 'semantic',
  source: 'semantic',
  proof: 'semantic',
  package: 'semantic',
  release: 'semantic',
  pipelines: 'semantic',
  concurrency: 'scheduling',
  cache: 'semantic',
  configPath: 'namespace',
  governanceRoot: 'namespace',
  rootDir: 'namespace',
  virtualFiles: 'generation',
} satisfies Record<
  keyof ResolvedLiminaConfig,
  'semantic' | 'scheduling' | 'namespace' | 'generation'
>;

function hasVirtualInputs(config: ResolvedLiminaConfig): boolean {
  return (config.virtualFiles?.size ?? 0) > 0;
}

function isPlainPluginContainer(value: object): boolean {
  if (types.isProxy(value) || Object.getOwnPropertySymbols(value).length > 0)
    return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  const isAllowed =
    (Array.isArray(value) && prototype === Array.prototype) ||
    (!Array.isArray(value) &&
      (prototype === Object.prototype || prototype === null));
  return (
    isAllowed &&
    Object.values(Object.getOwnPropertyDescriptors(value)).every(
      (descriptor) => 'value' in descriptor,
    )
  );
}

function stripPluginFunctions(
  value: unknown,
  seen: Set<object> = new Set(),
): unknown {
  if (typeof value === 'function') return '[plugin-function]';
  if (value === null || typeof value !== 'object') return value;
  if (!isPlainPluginContainer(value) || seen.has(value)) return value;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const descriptors = Object.entries(
        Object.getOwnPropertyDescriptors(value),
      );
      const result: unknown[] = [];
      for (const [key, descriptor] of descriptors) {
        if (key === 'length') {
          Object.defineProperty(result, 'length', {
            value: descriptor.value,
            writable: true,
          });
          continue;
        }
        Object.defineProperty(result, key, {
          configurable: true,
          enumerable: descriptor.enumerable,
          value: stripPluginFunctions(descriptor.value, seen),
          writable: true,
        });
      }
      return result;
    }
    const result: Record<string, unknown> = {};
    const objectDescriptors = Object.entries(
      Object.getOwnPropertyDescriptors(value),
    );
    for (const [key, descriptor] of objectDescriptors) {
      if (typeof descriptor.value === 'function') continue;
      Object.defineProperty(result, key, {
        configurable: true,
        enumerable: descriptor.enumerable,
        value: stripPluginFunctions(descriptor.value, seen),
        writable: true,
      });
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

/**
Bind the client-computed effective configuration version to a slimmed daemon
config slice so cache identities and fact manifests stay identical without
transferring client-only fields (such as graph rules or user plugins).
*/
export function bindEffectiveConfigVersion(
  config: ResolvedLiminaConfig,
  version: string | undefined,
): ResolvedLiminaConfig {
  boundEffectiveVersions.set(config, version);
  return config;
}

/**
Version unknown fields conservatively. The exhaustive map forces each new typed
field to be classified; only proven scheduling data avoids semantic invalidation.
Executable functions inside `plugins` are stripped because plugin source bytes
are independently tracked by the configuration module snapshot.
Configuration module observations independently qualify every new invocation.
*/
export function effectiveConfigVersion(
  config: ResolvedLiminaConfig,
): string | undefined {
  if (boundEffectiveVersions.has(config))
    return boundEffectiveVersions.get(config);
  const properties: PropertyDescriptorMap =
    Object.getOwnPropertyDescriptors(config);
  delete properties.configPath;
  delete properties.governanceRoot;
  delete properties.rootDir;
  delete properties.virtualFiles;
  const plugins = properties.plugins;
  if (plugins !== undefined && 'value' in plugins) {
    properties.plugins = {
      ...plugins,
      value: stripPluginFunctions(plugins.value),
    };
  }
  const data = Object.defineProperties({}, properties);
  if (invocationDataVersion(data) === undefined) return undefined;
  for (const [field, impact] of Object.entries(impacts))
    if (impact === 'scheduling') delete properties[field];
  return hasVirtualInputs(config)
    ? undefined
    : invocationDataVersion(Object.defineProperties({}, properties));
}
