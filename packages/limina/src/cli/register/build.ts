import { runBuild } from '../../commands/typecheck';
import {
  getCheckerWatchFlag,
  parseBuildPreset,
  rejectUnknownBuildOptions,
} from '../parse';
import { runStandaloneCommand } from '../standalone';
import type { BuildFlags } from '../types';

export async function runBuildAction(
  configPath: string,
  flags: BuildFlags,
): Promise<void> {
  rejectUnknownBuildOptions(flags);
  if (flags.raw === true && flags.preset === undefined) {
    throw new Error('limina build --raw requires --preset.');
  }
  await runStandaloneCommand({
    domain: 'build',
    task: 'checker:build',
    title: 'Build',
    flags,
    analysisCache: flags.raw !== true && 'read-only',
    async run(config, options) {
      const result = await runBuild({
        ...options,
        checker: parseBuildPreset(flags.preset, 'build'),
        config,
        configPath,
        cwd: process.cwd(),
        raw: flags.raw,
        watch: getCheckerWatchFlag(flags),
      });
      return result.passed;
    },
  });
}
