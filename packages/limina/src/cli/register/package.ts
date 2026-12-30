import { isRunPackageCheck } from '../../commands/package';
import {
  parsePackageAttwProfile,
  parsePackageTool,
  parseRepeatedStrings,
} from '../parse';
import { runStandaloneCommand } from '../standalone';
import type { PackageFlags } from '../types';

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
