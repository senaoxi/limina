import { copyFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type BundledTestRunner,
  bundleLiminaTestEntries,
} from '../../src/__tests__/helpers/bundled-runner';

const faultLauncherPath = fileURLToPath(
  new URL('fault-injection-launcher.ts', import.meta.url),
);
const faultProcessHelperPath = fileURLToPath(
  new URL('fault-process-helper.mjs', import.meta.url),
);

export interface FaultInjectionRuntimeEntry {
  readonly args: readonly string[];
  readonly executable: string;
}

const launcherState: { promise?: Promise<BundledTestRunner> } = {};

async function buildBundledFaultLauncher(): Promise<BundledTestRunner> {
  let bundled: BundledTestRunner | undefined;
  try {
    bundled = await bundleLiminaTestEntries({
      entries: {
        'checker-host-process': fileURLToPath(
          new URL('../../src/typecheck/host-process.ts', import.meta.url),
        ),
        'flow-renderer-process': fileURLToPath(
          new URL('../../src/flow/renderer-process.ts', import.meta.url),
        ),
        launcher: faultLauncherPath,
      },
      name: 'fault-launcher',
      primaryEntry: 'launcher',
      useTypeScriptPeerPlugin: true,
    });
    copyFileSync(
      faultProcessHelperPath,
      path.join(bundled.dir, 'fault-process-helper.mjs'),
    );
    return bundled;
  } catch (error) {
    launcherState.promise = undefined;
    bundled?.cleanup();
    throw error;
  }
}

async function ensureBundledFaultLauncher(): Promise<BundledTestRunner> {
  launcherState.promise ??= buildBundledFaultLauncher();
  return launcherState.promise;
}

export async function cleanupFaultInjectionRuntimeEntry(): Promise<void> {
  const pending = launcherState.promise;
  if (pending === undefined) return;
  let bundled: BundledTestRunner;
  try {
    bundled = await pending;
  } catch {
    // The caller already receives the build failure.
    return;
  }
  bundled.cleanup();
  if (launcherState.promise === pending) launcherState.promise = undefined;
}

export async function createFaultInjectionRuntimeEntry(): Promise<FaultInjectionRuntimeEntry> {
  const bundled = await ensureBundledFaultLauncher();
  return {
    args: [bundled.entryPath],
    executable: process.execPath,
  };
}
