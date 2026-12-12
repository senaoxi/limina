import type { TaskSpec } from './task.ts';

export function offlineInstallPlan(
  toolchainDigest: string,
): TaskSpec['installPlan'] {
  return {
    toolchainDigest,
    manager: 'pnpm',
    managerVersion: '12.10.1',
    offline: true,
    ignoreScripts: true,
    setupSteps: [],
  };
}

export function fixedInputs(digest: string) {
  return {
    preparedInputsDigest: digest,
    runnerDigest: digest,
    toolchainDigest: digest,
    contextDigest: digest,
    imageDigest: digest,
  };
}

export function taskIdentities(digest: string) {
  return { closure: digest, toolchain: digest, grader: digest };
}
