import { runReleaseCheck } from '../../commands/release';
import { parseRepeatedStrings } from '../parse';
import { runStandaloneCommand } from '../standalone';
import type { CheckFlags } from '../types';

export async function runReleaseAction(
  action: string,
  flags: CheckFlags,
): Promise<void> {
  if (action !== 'check')
    throw new Error(`Unknown release action "${action}". Expected check.`);
  await runStandaloneCommand({
    domain: 'release',
    task: 'release:check',
    title: 'Release check',
    flags,
    run: (config, options) =>
      runReleaseCheck({
        ...options,
        config,
        cwd: process.cwd(),
        packageNames: parseRepeatedStrings(flags.package),
      }),
  });
}
