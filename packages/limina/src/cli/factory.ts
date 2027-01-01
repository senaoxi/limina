import { cac } from 'cac';
import { daemonPolicy } from './daemon-policy';
import {
  runBuildAction,
  runGraphAction,
  runProofAction,
  runSourceAction,
} from './governance-actions';
import { loadCliModule } from './load-actions';
import { registerCheckCommand } from './register/check';
import { registerSetupCommands } from './register/setup';
import type {
  BuildFlags,
  CheckerFlags,
  CheckFlags,
  GraphFlags,
  PackageFlags,
  ProofFlags,
  SourceFlags,
} from './types';

function isGraphAction(value: string): value is 'check' | 'prepare' | 'export' {
  return ['check', 'prepare', 'export'].includes(value);
}

export function createLiminaCli(): ReturnType<typeof cac> {
  const cli = cac('limina');
  cli.option('--config <path>', 'Path to a Limina config file');
  cli.option('--config-loader <loader>', 'Config loader to use: native, tsx');
  cli.option('--mode <mode>', 'Mode passed to limina config functions');
  cli.option(
    '--trace-incremental',
    'Include incremental analysis and governance events in the profile',
  );
  cli.option('--profile', 'Report analysis profiling for this invocation');
  cli.option(
    '--profile-output <dir>',
    'Write the analysis profile to this directory',
  );
  cli.help();
  registerSetupCommands(cli);
  registerCheckCommand(cli);
  cli
    .command('mcp', 'Serve workspace governance tools over MCP stdio')
    .action(async (flags) => (await import('../mcp/server')).serveMcp(flags));
  cli
    .command('daemon <action>', 'Inspect, stop or restart the workspace daemon')
    .option('--json', 'Print machine-readable daemon status')
    .action(async (action, flags) =>
      (await import('../daemon/commands')).runDaemonAction(action, flags),
    );
  cli
    .command(
      'graph <action>',
      'Prepare, check, or export TypeScript graph architecture',
    )
    .option('--view <view>', 'Dependency graph view: all, source, or artifact')
    .option('--output <path>', 'Write graph export JSON to this file')
    .option('--verbose', 'Show full graph check issue details')
    .action(async (action: string, flags: GraphFlags) => {
      const { route } = daemonPolicy();
      if (route && isGraphAction(action))
        return (await import('../daemon/commands')).runDaemonCommand(
          {
            name: 'graph',
            action,
            flags,
          },
          route,
        );
      return runGraphAction(action, flags);
    });
  cli
    .command('proof <action>', 'Check root typecheck coverage proof')
    .option('--verbose', 'Show full proof check issue details')
    .action(async (action: string, flags: ProofFlags) => {
      const { route } = daemonPolicy();
      if (action === 'check' && route)
        return (await import('../daemon/commands')).runDaemonCommand(
          {
            name: 'proof',
            action,
            flags,
          },
          route,
        );
      return runProofAction(action, flags);
    });
  cli
    .command('source <action>', 'Check source package boundaries')
    .option('-p, --package <name>', 'Filter source issue details by package')
    .option('--verbose', 'Show full source issue details')
    .option('--rule <code>', 'Filter source issue details by stable rule code')
    .option('--file <path>', 'Filter source issue details by exact file path')
    .option('--scope <glob>', 'Filter source issue details by path scope')
    .action(async (action: string, flags: SourceFlags) => {
      const { route } = daemonPolicy();
      if (action === 'check' && route)
        return (await import('../daemon/commands')).runDaemonCommand(
          {
            name: 'source',
            action,
            flags,
          },
          route,
        );
      return runSourceAction(action, flags);
    });
  cli
    .command(
      'build [target]',
      'Build managed outputs for a target or ./tsconfig.json',
    )
    .option(
      '--verbose',
      'Keep completed build steps expanded and show full issue details',
    )
    .allowUnknownOptions()
    .action(async (target: string | undefined, flags: BuildFlags) => {
      (await import('./parse')).rejectUnknownBuildOptions(flags);
      const { resolveOutputBuildTarget } = await import(
        '../typecheck/build/config-path'
      );
      const configPath = resolveOutputBuildTarget(process.cwd(), target);
      const { route } = daemonPolicy();
      if (route)
        return (await import('../daemon/commands')).runDaemonCommand(
          {
            name: 'build',
            action: 'build',
            configPath,
            flags,
          },
          route,
        );
      return runBuildAction(configPath, flags);
    });
  cli
    .command(
      'checker <action> [config]',
      'Run checker check, build, or typecheck entries',
    )
    .option('--preset <preset>', 'Build checker preset: tsc, vue-tsc, or tsgo')
    .option('-w, --watch', 'Watch input files and rebuild on changes')
    .option('--verbose', 'Show full checker issue details')
    .allowUnknownOptions()
    .action(
      async (
        action: string,
        configPath: string | undefined,
        flags: CheckerFlags,
      ) => {
        const { route } = daemonPolicy();
        if (
          route &&
          (action === 'build' || action === 'check') &&
          !(flags.watch || flags.w)
        ) {
          (await import('./parse')).rejectUnknownCheckerOptions(flags);
          return (await import('../daemon/commands')).runDaemonCommand(
            {
              name: 'checker',
              action,
              configPath,
              flags,
            },
            route,
          );
        }
        return (
          await loadCliModule(() => import('./register/checker'))
        ).runCheckerAction(action, configPath, flags);
      },
    );
  cli
    .command('package <action>', 'Check configured published package outputs')
    .option('-p, --package <name>', 'Run one package check entry')
    .option('--tool <tool>', 'Run one package check tool')
    .option('--attw-profile <profile>', 'Override the configured ATTW profile')
    .option('--verbose', 'Show full package check issue details')
    .action(async (action: string, flags: PackageFlags) =>
      (
        await loadCliModule(() => import('./register/package'))
      ).runPackageAction(action, flags),
    );
  cli
    .command('release <action>', 'Check package release readiness')
    .option('-p, --package <name>', 'Run one release check package entry')
    .option('--verbose', 'Show full release check issue details')
    .action(async (action: string, flags: CheckFlags) =>
      (
        await loadCliModule(() => import('./register/release'))
      ).runReleaseAction(action, flags),
    );
  return cli;
}
