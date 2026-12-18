import { runCheckerBuild, runCheckerTypecheck } from '../../commands/typecheck';
import {
  getCheckerWatchFlag,
  parseBuildPreset,
  rejectUnknownCheckerOptions,
} from '../parse';
import { runStandaloneCommand } from '../standalone';
import type { CheckerFlags } from '../types';

function validateCheckerFlags(
  action: 'build' | 'typecheck',
  configPath: string | undefined,
  flags: CheckerFlags,
): void {
  if (action === 'build') {
    if (configPath !== undefined) return;
    if (flags.preset !== undefined)
      throw new Error('checker build --preset requires a config argument.');
    if (getCheckerWatchFlag(flags))
      throw new Error('checker build --watch requires a config argument.');
    return;
  }
  if (configPath !== undefined)
    throw new Error('checker typecheck does not accept a config argument.');
  if (flags.preset !== undefined)
    throw new Error('checker typecheck does not accept --preset.');
  if (getCheckerWatchFlag(flags)) {
    throw new Error(
      'checker typecheck does not accept --watch; rerun it after source config, parser package, generated type, or framework source changes.',
    );
  }
}

export async function runCheckerAction(
  action: string,
  configPath: string | undefined,
  flags: CheckerFlags,
): Promise<void> {
  rejectUnknownCheckerOptions(flags);
  if (action !== 'build' && action !== 'typecheck') {
    throw new Error(
      `Unknown checker action "${action}". Expected build or typecheck.`,
    );
  }
  await runStandaloneCommand({
    domain: 'checker',
    task: `checker:${action}`,
    title: `Checker ${action}`,
    configCommand: configPath === undefined ? 'check' : 'build',
    flags,
    validate: () => validateCheckerFlags(action, configPath, flags),
    async run(config, options) {
      if (action === 'typecheck') {
        const result = await runCheckerTypecheck({
          ...options,
          config,
          cwd: process.cwd(),
        });
        return result.passed;
      }
      const result = await runCheckerBuild({
        ...(configPath !== undefined && {
          checker: parseBuildPreset(flags.preset),
          configPath,
          watch: getCheckerWatchFlag(flags),
        }),
        ...options,
        config,
        cwd: process.cwd(),
        enforceReferencePolicy: false,
      });
      return result.passed;
    },
  });
}
