import type { ResolvedLiminaConfig } from '#config/runner';
import { withPreflight } from '../preflight/resolve';
import { withTaskReadView } from '../preflight/task-read-view';
import { isRunDaemonSourceCheck } from './daemon-source-check';
import { runKnipSourcePhase } from './knip/phase';
import { isFinishSourceCheckAnalysis, prepareSourceCheck } from './phases';
import type { RunSourceCheckImplOptions } from './runner-types';

export type { RunSourceCheckOptions } from './runner-types';

export async function isRunSourceCheckImpl(
  config: ResolvedLiminaConfig,
  options: RunSourceCheckImplOptions = {},
): Promise<boolean> {
  return withPreflight(config, options, 'source:check', (preflight) =>
    withTaskReadView('source', async (capture) => {
      const scoped = { ...options, preflight };
      const daemonResult = await isRunDaemonSourceCheck(
        config,
        scoped,
        capture,
      );
      if (daemonResult !== undefined) return daemonResult;
      const state = await prepareSourceCheck(config, scoped, capture);
      await runKnipSourcePhase(state);
      return isFinishSourceCheckAnalysis(state);
    }),
  );
}
