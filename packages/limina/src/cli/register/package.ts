import { isRunPackageCheck } from '../../commands/package';
import { runReleaseCheck } from '../../commands/release';
import {
  parsePackageAttwProfile,
  parsePackageTool,
  parseRepeatedStrings,
} from '../parse';
import { runStandaloneCommand } from '../standalone';
import type { CheckFlags, PackageFlags } from '../types';

export async function runPackageAction(
  action: string,
  flags: PackageFlags,
): Promise<void> {
  if (action !== 'check')
    throw new Error(`Unknown package action "${action}". Expected check.`);
  await runStandaloneCommand({
    domain: 'package',
    task: 'package:check',
    title: 'Package check',
    flags,
    run: (config, options) =>
      isRunPackageCheck({
        ...options,
        attwProfile: parsePackageAttwProfile(flags.attwProfile),
        config,
        cwd: process.cwd(),
        packageNames: parseRepeatedStrings(flags.package),
        tool: parsePackageTool(flags.tool),
      }),
  });
}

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
