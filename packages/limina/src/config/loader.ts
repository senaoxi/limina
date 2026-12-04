import { configResolved } from '#utils/workflow-notifications';
import { resolveGovernanceRoot } from '#utils/workspace-root';
import { randomUUID } from 'node:crypto';
import path from 'pathe';
import { bindConfigInputs, observeConfigLoad } from './input-observation';
import { captureInvocationData } from './invocation-data';
import { configLoaderIdentity } from './loader-identity';
import { loadConfigModule, resolveConfigLoader } from './loader-import';
import { resolveExecutionConfigLocation } from './loader-paths';
import type {
  LiminaConfig,
  LiminaConfigEnvironment,
  LiminaConfigFunction,
  LoadConfigOptions,
  ResolvedLiminaConfig,
} from './root-types';
import { normalizeConfig } from './runtime';

async function resolveConfigExport(
  configExport: unknown,
  configEnvironment_: LiminaConfigEnvironment,
): Promise<LiminaConfig> {
  return captureInvocationData(
    normalizeConfig(
      typeof configExport === 'function'
        ? await (configExport as LiminaConfigFunction)(configEnvironment_)
        : await configExport,
    ),
  );
}

function configEnvironment(
  options: LoadConfigOptions,
): LiminaConfigEnvironment {
  return { command: options.command ?? 'check', mode: configMode(options) };
}
function configMode(options: LoadConfigOptions): string {
  return options.mode ?? process.env.NODE_ENV ?? 'default';
}

export async function loadConfig(
  options: LoadConfigOptions = {},
  observeRoot?: (rootDirectory: string) => void,
): Promise<ResolvedLiminaConfig> {
  const location = resolveExecutionConfigLocation(options);
  const governanceRoot = resolveGovernanceRoot(location.configPath);
  observeRoot?.(governanceRoot.rootDir);
  const loader = resolveConfigLoader(options.configLoader);
  const loaderIdentity = configLoaderIdentity(loader);
  const namespace = loader === 'tsx' ? randomUUID() : undefined;
  const loaded = await observeConfigLoad(
    location.configPath,
    async (entryURL) =>
      loadConfigModule(loader, {
        entryURL,
        namespace,
        evaluate: (module) =>
          resolveConfigExport(module, configEnvironment(options)),
      }),
    {
      initialInputs: [
        ...loaderIdentity.runtimeFiles,
        governanceRoot.manifestPath,
        path.join(governanceRoot.rootDir, 'pnpm-workspace.yaml'),
      ],
      loader: loaderIdentity.identity,
      namespace,
      hasTransforms: loaderIdentity.hasTransforms,
      unknownReasons: loaderIdentity.unknownReasons,
    },
  );
  const metadata = {
    configPath: location.configPath,
    governanceRoot,
    rootDir: governanceRoot.rootDir,
  };
  // Non-enumerable user fields still control execution and cache policy.
  const config = Object.defineProperties(metadata, {
    ...Object.getOwnPropertyDescriptors(loaded.value),
    ...Object.getOwnPropertyDescriptors(metadata),
  });
  const resolved = bindConfigInputs(
    captureInvocationData(config),
    loaded.inputs,
  );
  configResolved(location.configPath, governanceRoot.rootDir);
  return resolved;
}
