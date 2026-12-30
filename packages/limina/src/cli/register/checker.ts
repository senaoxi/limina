import { withCheckFileDigests } from '#utils/file-digest';
import { withRawSourceConfigCache } from '#utils/source-config-text';
import { runCheckerBuild, runCheckerTypecheck } from '../../commands/typecheck';
import {
  getCheckerWatchFlag,
  parseBuildPreset,
  rejectUnknownCheckerOptions,
} from '../parse';
import { runStandaloneCommand } from '../standalone';
import type { CheckerFlags } from '../types';

type CheckerAction = 'build' | 'check' | 'typecheck';

function validateCheckerFlags(
  action: CheckerAction,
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
  if (action === 'check') {
    if (configPath !== undefined)
      throw new Error('checker check does not accept a config argument.');
    if (flags.preset !== undefined)
      throw new Error('checker check does not accept --preset.');
    if (getCheckerWatchFlag(flags)) {
      throw new Error(
        'checker check does not accept --watch; use `limina checker build <config> --watch` to watch a single config.',
      );
    }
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

export function runCliCheckerAction(
  action: string,
  configPath: string | undefined,
  flags: CheckerFlags,
): Promise<void> {
  return withCheckFileDigests(() =>
    withRawSourceConfigCache(() => runCheckerAction(action, configPath, flags)),
  );
}

export async function runCheckerAction(
  action: string,
  configPath: string | undefined,
  flags: CheckerFlags,
): Promise<void> {
  rejectUnknownCheckerOptions(flags);
  if (action !== 'build' && action !== 'check' && action !== 'typecheck') {
    throw new Error(
      `Unknown checker action "${action}". Expected check, build, or typecheck.`,
    );
  }
  const executableTask =
    action === 'typecheck' ? 'checker:typecheck' : 'checker:build';
  await runStandaloneCommand({
    ...(action === 'check' && {
      command: 'limina checker check',
      subscriptionTasks: ['checker:build', 'checker:typecheck'] as const,
    }),
    domain: 'checker',
    task: executableTask,
    title: `Checker ${action}`,
    configCommand:
      action === 'check' || configPath === undefined ? 'check' : 'build',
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
      const buildResult = await runCheckerBuild({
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
      if (action === 'build' || !buildResult.passed) {
        return buildResult.passed;
      }
      const typecheckResult = await runCheckerTypecheck({
        ...options,
        config,
        cwd: process.cwd(),
      });
      return typecheckResult.disabled || typecheckResult.passed;
    },
  });
}
