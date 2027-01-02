import { cac } from 'cac';
import { createElapsedTimer, formatErrorMessage } from 'logaria/helper';
import process from 'node:process';
import { runChangelogCommand } from './changelog.ts';
import { runReleaseCommand } from './release.ts';
import {
  ChangelogLogger,
  ReleaseLogger,
  isReleaseType,
  splitCsvValues,
  type ChangelogCliOptions,
  type ReleaseCliOptions,
  type ReleaseType,
} from './shared.ts';

type RepeatableStringOption = string | string[] | undefined;
type PositionalArguments = string | string[] | undefined;

interface ReleaseCommandFlags extends ChangelogCommandFlags {
  yes?: boolean;
  skipTests?: boolean;
  skipBuild?: boolean;
}

interface ChangelogCommandFlags {
  package?: RepeatableStringOption;
  type?: string;
  version?: string;
  preid?: string;
  dryRun?: boolean;
  fromTag?: string;
}

function toRawArgv(commandName: string, argv: string[]): string[] {
  return [process.execPath, commandName, ...argv];
}

function normalizeRepeatableOption(
  optionName: string,
  value: RepeatableStringOption,
): string[] {
  if (value === undefined) {
    return [];
  }

  const rawValues = Array.isArray(value) ? value : [value];
  const normalized = rawValues.flatMap(splitCsvValues);
  if (normalized.length === 0) {
    throw new Error(`Missing value for ${optionName}`);
  }

  return normalized;
}

function normalizePositionals(value: PositionalArguments): string[] {
  if (value === undefined) {
    return [];
  }

  return (Array.isArray(value) ? value : [value]).flatMap(splitCsvValues);
}

function normalizeOptionalString(
  optionName: string,
  value: string | undefined,
): string | undefined {
  if (value === undefined || value.trim() === '') {
    return undefined;
  }

  const normalized = value.trim();
  if (normalized.length === 0) {
    throw new Error(`Missing value for ${optionName}`);
  }

  return normalized;
}

function normalizeReleaseType(
  value: string | undefined,
): ReleaseType | undefined {
  const normalized = normalizeOptionalString('--type', value);
  if (!normalized) {
    return undefined;
  }
  if (!isReleaseType(normalized)) {
    throw new Error(
      `Invalid --type value: ${normalized}. Expected next, patch, minor, major, or prerelease`,
    );
  }
  return normalized;
}

function createReleaseCliOptions(
  positionals: PositionalArguments,
  flags: ReleaseCommandFlags,
): ReleaseCliOptions {
  return {
    ...createChangelogCliOptions(positionals, flags),
    yes: Boolean(flags.yes),
    skipTests: Boolean(flags.skipTests),
    skipBuild: Boolean(flags.skipBuild),
  };
}

function createChangelogCliOptions(
  positionals: PositionalArguments,
  flags: ChangelogCommandFlags,
): ChangelogCliOptions {
  return {
    packageSelectors: [
      ...normalizePositionals(positionals),
      ...normalizeRepeatableOption('--package', flags.package),
    ],
    type: normalizeReleaseType(flags.type),
    version: normalizeOptionalString('--version', flags.version),
    preId: normalizeOptionalString('--preid', flags.preid),
    dryRun: Boolean(flags.dryRun),
    fromTag: normalizeOptionalString('--from-tag', flags.fromTag),
  };
}

function createReleaseCli() {
  const cli = cac('release');
  cli.help();

  cli
    .command(
      '[...packages]',
      'Prepare versions and the shared changelog for a release PR',
      {
        ignoreOptionDefaultValue: true,
      },
    )
    .option(
      '-p, --package <name>',
      'Package key or full package name (repeatable or comma-separated)',
    )
    .option(
      '--type <type>',
      'Version increment type (next|patch|minor|major|prerelease, default: next)',
    )
    .option('--version <version>', 'Specific version to release')
    .option('--preid <id>', 'Prerelease identifier (alpha|beta|rc)')
    .option('--dry-run', 'Preview the release plan without modifying files')
    .option(
      '-y, --yes',
      'Prepare without interactive prompts or changelog review',
    )
    .option('--skip-tests', 'Skip workspace test steps')
    .option('--skip-build', 'Skip the build and package verification')
    .option(
      '--from-tag <tag>',
      'Override the starting git tag for changelog collection',
    )
    .action(async (packages: string[], flags: ReleaseCommandFlags) => {
      await runReleaseCommand(createReleaseCliOptions(packages, flags));
    });

  return cli;
}

function createChangelogCli() {
  const cli = cac('changelog');
  cli.help();

  cli
    .command(
      '[...packages]',
      'Generate changelog entries for public packages',
      {
        ignoreOptionDefaultValue: true,
      },
    )
    .option(
      '-p, --package <name>',
      'Package key or full package name (repeatable or comma-separated)',
    )
    .option(
      '--type <type>',
      'Version increment type (next|patch|minor|major|prerelease, default: next)',
    )
    .option('--version <version>', 'Specific version to document')
    .option('--preid <id>', 'Prerelease identifier (alpha|beta|rc)')
    .option(
      '--from-tag <tag>',
      'Override the starting git tag for commit collection',
    )
    .option('--dry-run', 'Preview changelog changes without writing files')
    .action(async (packages: string[], flags: ChangelogCommandFlags) => {
      await runChangelogCommand(createChangelogCliOptions(packages, flags));
    });

  return cli;
}

async function runReleaseCli(rawArgv = process.argv): Promise<void> {
  const cli = createReleaseCli();
  const releaseElapsed = createElapsedTimer();
  try {
    cli.parse(rawArgv, { run: false });
    await cli.runMatchedCommand();
  } catch (error) {
    ReleaseLogger.error(
      `release command failed: ${formatErrorMessage(error)}`,
      releaseElapsed(),
    );
    process.exitCode = 1;
  }
}

async function runChangelogCli(rawArgv = process.argv): Promise<void> {
  const cli = createChangelogCli();
  const changelogElapsed = createElapsedTimer();
  try {
    cli.parse(rawArgv, { run: false });
    await cli.runMatchedCommand();
  } catch (error) {
    ChangelogLogger.error(
      `changelog command failed: ${formatErrorMessage(error)}`,
      changelogElapsed(),
    );
    process.exitCode = 1;
  }
}

export async function mainReleaseCli(
  argv = process.argv.slice(2),
): Promise<void> {
  await runReleaseCli(toRawArgv('release', argv));
}

export async function mainChangelogCli(
  argv = process.argv.slice(2),
): Promise<void> {
  await runChangelogCli(toRawArgv('changelog', argv));
}
