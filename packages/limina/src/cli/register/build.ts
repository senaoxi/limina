import { runBuild } from '../../commands/typecheck';
import { createCheckerTaskStats } from '../../pipeline/stats';
import { reportAfterCommand } from '../invocation';
import { runStandaloneCommand } from '../standalone';
import type { BuildFlags } from '../types';

export async function runBuildAction(
  configPath: string,
  flags: BuildFlags,
): Promise<void> {
  await runStandaloneCommand({
    domain: 'build',
    task: 'checker:build',
    title: 'Build',
    flags,
    analysisCache: 'read-only',
    outputBuildTarget: configPath,
    async run(config, options) {
      const result = await runBuild({
        ...options,
        // Direct terminal writes shift the live tree's cursor. Replay the
        // original bytes after the renderer closes, before the summary.
        checkerOutput: options.flow.interactive
          ? (stream, chunk) =>
              reportAfterCommand(() => {
                process[stream].write(chunk);
              })
          : 'inherit',
        config,
        configPath,
        cwd: process.cwd(),
      });
      options.onStats?.(
        result.failureKind === 'target-selection'
          ? { items: result.phases ?? [], passed: 0, total: 0 }
          : createCheckerTaskStats(
              { ...result, targetResults: result.targetResults ?? [] },
              { unit: 'entries' },
            ),
      );
      return result.passed;
    },
  });
}
