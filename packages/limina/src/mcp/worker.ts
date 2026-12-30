import { getConfigModuleEvidence } from '#config/input-observation';
import { invocationDataVersion } from '#config/invocation-data';
import { configLoaderIdentity } from '#config/loader-identity';
import type { ResolvedLiminaConfig } from '#config/runner';
import { normalizeAbsolutePath } from '#utils/path';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parentPort } from 'node:worker_threads';
import { loadCliConfig } from '../cli/command-runtime';
import { isDaemonEnabled } from '../cli/daemon-policy';
import { executeGovernance } from '../cli/governance';
import { enableCliCompileCache } from '../cli/load-actions';
import { dispatch } from '../daemon/client';
import type { McpWorkerRequest, McpWorkerResponse } from './protocol';

const ISOLATED_ESM_FORMATS = new Set(['json', 'module', 'module-typescript']);

const CONFIG_LEAKED_RESOURCE_TYPES = new Set([
  'FSWatcher',
  'Immediate',
  'PipeServerWrap',
  'PipeWrap',
  'ProcessWrap',
  'TCPServerWrap',
  'TCPWrap',
  'Timeout',
  'Worker',
]);

const workerRequire = createRequire(import.meta.url);

function snapshotEnvironment(
  environment: NodeJS.ProcessEnv,
): readonly (readonly [string, string | undefined])[] {
  return Object.entries(environment);
}

function isSameEnvironment(
  current: NodeJS.ProcessEnv,
  baseline: readonly (readonly [string, string | undefined])[],
): boolean {
  const keys = Object.keys(current);
  if (keys.length !== baseline.length) return false;
  for (const [key, value] of baseline) {
    if (!Object.hasOwn(current, key) || current[key] !== value) return false;
  }
  return true;
}

function snapshotRequireCache(): ReadonlySet<string> {
  return new Set(Object.keys(workerRequire.cache));
}

function hasNewRequireCacheEntries(baseline: ReadonlySet<string>): boolean {
  for (const key of Object.keys(workerRequire.cache)) {
    if (!baseline.has(key)) return true;
  }
  return false;
}

function hasSameOwnKeys(
  current: readonly (string | symbol)[],
  baseline: ReadonlySet<string | symbol>,
): boolean {
  if (current.length !== baseline.size) return false;
  for (const key of current) {
    if (!baseline.has(key)) return false;
  }
  return true;
}

function countLeakedConfigResources(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const resource of process.getActiveResourcesInfo()) {
    if (!CONFIG_LEAKED_RESOURCE_TYPES.has(resource)) continue;
    counts.set(resource, (counts.get(resource) ?? 0) + 1);
  }
  return counts;
}

function hasNewLeakedConfigResources(
  baseline: ReadonlyMap<string, number>,
): boolean {
  const current = countLeakedConfigResources();
  for (const [type, count] of current) {
    if (count > (baseline.get(type) ?? 0)) return true;
  }
  return false;
}

function isPureIsolatedEsmConfig(config: ResolvedLiminaConfig): boolean {
  const evidence = getConfigModuleEvidence(config);
  if (!evidence || evidence.unknown.size > 0) return false;
  const normalizedEntry = normalizeAbsolutePath(config.configPath);
  if (!evidence.files.has(normalizedEntry)) return false;
  const cachedCjsPaths = new Set(
    Object.keys(workerRequire.cache).map((key) => normalizeAbsolutePath(key)),
  );
  for (const file of evidence.files.values()) {
    // Symlinked entries or symlinked ancestor directories skip URL query
    // isolation in observeConfigLoad, so never reuse the worker for them.
    if (file.logicalPath !== undefined) return false;
    if (cachedCjsPaths.has(file.path)) return false;
    if (
      file.role === 'module' &&
      (file.format === null || !ISOLATED_ESM_FORMATS.has(file.format))
    ) {
      return false;
    }
  }
  return true;
}

// Preload Limina's governance runtime before serving any tool call so the
// standby worker pays module parse/compile cost off the request critical path
// while remaining completely free of user configuration modules.
enableCliCompileCache();
configLoaderIdentity('native');
await import('../cli/governance-actions');

const port = parentPort!;
const activeJobs = new Map<number, AbortController>();

async function runJob(
  request: Extract<McpWorkerRequest, { kind: 'run' }>,
): Promise<void> {
  const { id, command, root, configPath } = request;
  const controller = new AbortController();
  activeJobs.set(id, controller);
  const environmentBefore = snapshotEnvironment(process.env);
  const cjsBefore = snapshotRequireCache();
  const globalsBefore = new Set(Reflect.ownKeys(globalThis));
  const consoleBefore = {
    error: console.error,
    log: console.log,
    warn: console.warn,
  };
  const exitCodeBefore = process.exitCode;
  const resourcesBefore = countLeakedConfigResources();

  try {
    const start = performance.now();
    const config = await loadCliConfig(command.flags, command.name);
    if (
      realpathSync(config.rootDir) !== root ||
      realpathSync(config.configPath) !== configPath
    ) {
      throw new Error('MCP workspace changed. Restart limina mcp.');
    }
    const hasCjsAddedByConfig = hasNewRequireCacheEntries(cjsBefore);
    const hasLeakedResourcesInConfig =
      hasNewLeakedConfigResources(resourcesBefore);
    const configUs = Math.round((performance.now() - start) * 1000);
    const signal = controller.signal;
    signal.throwIfAborted();
    const result = isDaemonEnabled()
      ? await dispatch({ command, config, configUs, signal, structured: true })
      : await executeGovernance(command, config, signal, true);
    const isReusable =
      !signal.aborted &&
      (command.flags.configLoader ?? 'native') === 'native' &&
      !hasCjsAddedByConfig &&
      !hasLeakedResourcesInConfig &&
      invocationDataVersion(config) !== undefined &&
      isPureIsolatedEsmConfig(config) &&
      process.exitCode === exitCodeBefore &&
      isSameEnvironment(process.env, environmentBefore) &&
      hasSameOwnKeys(Reflect.ownKeys(globalThis), globalsBefore) &&
      console.log === consoleBefore.log &&
      console.warn === consoleBefore.warn &&
      console.error === consoleBefore.error;
    port.postMessage({
      kind: 'result',
      id,
      result,
      reusable: isReusable,
    } satisfies McpWorkerResponse);
  } catch (error) {
    port.postMessage({
      kind: 'error',
      id,
      message: error instanceof Error ? error.message : String(error),
    } satisfies McpWorkerResponse);
  } finally {
    activeJobs.delete(id);
  }
}

port.on('message', (message: McpWorkerRequest) => {
  if (message.kind === 'cancel') {
    activeJobs.get(message.id)?.abort();
    return;
  }
  runJob(message);
});

port.postMessage({ kind: 'ready' } satisfies McpWorkerResponse);
