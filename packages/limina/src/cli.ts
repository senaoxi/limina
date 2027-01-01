import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertIssueInventoryLimitArgv,
  parseCheckIssueFilterHelpKind,
} from './cli/argv';
import { createLiminaCli } from './cli/factory';
import { withCommandTiming } from './cli/invocation';
import { enableCliCompileCache } from './cli/load-actions';
import { isForwardMigrationIfRequested } from './cli/migration-forward';
import {
  assertCliProfileArgv,
  beginCliProfiling,
  captureProfiledParseFailure,
  type CliProfiling,
  executeProfiledCommand,
  finishCliProfiling,
  getCliProfileOptionsError,
} from './cli/profiling';
import { clearCliScreen } from './terminal-screen';

export { createLiminaCli } from './cli/factory';

// Use CAC's positional arguments so values such as `--mode export` never
// change output channels. CLI exports still write their own stdout or file.
function isMachineOutput(cli: ReturnType<typeof createLiminaCli>): boolean {
  switch (cli.matchedCommand?.name) {
    case 'graph': {
      return cli.args[0] === 'export';
    }
    case 'check': {
      return (
        cli.options.issues === true &&
        (cli.options.format === 'json' || cli.options.format === 'ndjson')
      );
    }
    case 'daemon': {
      return cli.options.json === true;
    }
    case 'mcp': {
      return true;
    }
    default: {
      return false;
    }
  }
}

function assertMatchedCommand(cli: ReturnType<typeof createLiminaCli>): void {
  const commandName = cli.args[0];
  if (commandName === undefined || cli.matchedCommand) return;
  throw new Error(`Unknown command "${commandName}".`);
}

function assertCheckCommandArguments(
  cli: ReturnType<typeof createLiminaCli>,
): void {
  if (cli.matchedCommand?.name === 'check') {
    cli.matchedCommand.checkUnknownOptions();
  }
}

export async function executeCli(
  argv: string[],
  profiling?: CliProfiling,
): Promise<void> {
  if (await isForwardMigrationIfRequested(argv)) return;
  await executeProductCli(argv, profiling);
}

async function executeProductCli(
  argv: string[],
  profiling: CliProfiling | undefined,
): Promise<void> {
  const cli = createLiminaCli();
  cli.showHelpOnExit = parseCheckIssueFilterHelpKind(argv) === null;
  let displayedHelp: 'command' | 'global' | undefined;
  cli.globalCommand.helpCallback = (sections) => {
    // CAC prints help during parse, then clears the matched command.
    clearCliScreen();
    assertCliProfileArgv(argv);
    assertCheckCommandArguments(cli);
    displayedHelp = cli.matchedCommand === undefined ? 'global' : 'command';
    return sections;
  };
  try {
    cli.parse(argv, { run: false });
  } catch (error) {
    if (profiling !== undefined) captureProfiledParseFailure(profiling, cli);
    throw error;
  }
  if (displayedHelp === undefined) {
    if (!cli.showHelpOnExit || !isMachineOutput(cli)) clearCliScreen();
    assertCliProfileArgv(argv);
  }
  const isDisplayedCommandHelp = displayedHelp === 'command';
  const profileOptionsError = getCliProfileOptionsError(cli);
  const execute = () =>
    executeMatchedProductCli(
      cli,
      argv,
      isDisplayedCommandHelp,
      profileOptionsError,
    );
  if (profiling === undefined || profileOptionsError !== undefined)
    return execute();
  return executeProfiledCommand({
    cli,
    isHelp: isDisplayedCommandHelp || cli.options.help === true,
    profiling,
    execute,
  });
}

async function executeMatchedProductCli(
  cli: ReturnType<typeof createLiminaCli>,
  argv: string[],
  isDisplayedCommandHelp: boolean,
  profileOptionsError: Error | undefined,
): Promise<void> {
  assertCheckCommandArguments(cli);
  assertIssueInventoryLimitArgv(argv);
  if (
    isDisplayedCommandHelp ||
    (parseCheckIssueFilterHelpKind(argv) !== null &&
      (await (
        await import('./cli/filter-help')
      ).isPrintCheckIssueFilterHelpIfRequested(argv)))
  )
    return;
  assertMatchedCommand(cli);
  if (profileOptionsError !== undefined) throw profileOptionsError;
  await withCommandTiming(() => cli.runMatchedCommand());
}

export async function runCli(argv: string[] = process.argv): Promise<void> {
  enableCliCompileCache();
  const profiling = beginCliProfiling(argv, import.meta.url);
  let failure: unknown;
  try {
    await executeCli(argv, profiling);
  } catch (error) {
    failure = error;
    const { CliLogger, formatErrorMessage } = await import('./logger');
    CliLogger.error(`limina failed: ${formatErrorMessage(error)}`);
    process.exitCode = 1;
  } finally {
    if (profiling !== undefined)
      await finishCliProfiling(
        profiling,
        Number(process.exitCode ?? 0) === 0,
        failure,
      );
  }
}

function isDirectCliExecution(): boolean {
  const invocationPath = process.argv[1];
  if (invocationPath === undefined) return false;
  const modulePath = fileURLToPath(import.meta.url);
  return nodePath.resolve(invocationPath) === modulePath;
}

if (isDirectCliExecution()) await runCli(process.argv);
