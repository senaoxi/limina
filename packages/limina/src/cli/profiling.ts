import { performance } from 'node:perf_hooks';
import { readArgvOptionValue } from './argv';
import type { createLiminaCli } from './factory';
import type * as ProfilingRuntime from './profiling-runtime';

type LiminaCli = ReturnType<typeof createLiminaCli>;

export interface CliProfilingStateOptions {
  command: string;
  incremental: boolean;
  directory: string | undefined;
  profiling: CliProfiling;
  stderr: 'silent' | 'summary' | 'verbose';
}

export interface CliProfiling {
  readonly entry: 'source' | 'distribution' | undefined;
  readonly fromEnvironment: boolean;
  readonly startedAt: number;
  active?: ProfilingRuntime.CliProfileState;
  pendingParseFailure?: Omit<CliProfilingStateOptions, 'profiling'>;
}

const profilingRuntimeState: { loaded?: typeof ProfilingRuntime } = {};

async function loadProfilingRuntime(): Promise<typeof ProfilingRuntime> {
  profilingRuntimeState.loaded ??= await import('./profiling-runtime');
  return profilingRuntimeState.loaded;
}

function hasProfileArgument(argv: readonly string[]): boolean {
  for (let index = 2; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--') return false;
    if (
      argument === '--trace-incremental' ||
      argument === '--profile' ||
      argument === '--profile-output' ||
      argument?.startsWith('--trace-incremental=') ||
      argument?.startsWith('--profile=') ||
      argument?.startsWith('--profile-output=')
    )
      return true;
  }
  return false;
}

export function beginCliProfiling(
  argv: readonly string[],
  cliModuleUrl: string,
): CliProfiling | undefined {
  const isFromEnvironment = process.env.LIMINA_PROFILE === '1';
  if (!isFromEnvironment && !hasProfileArgument(argv)) return undefined;
  const startedAt = performance.now();
  const entry = cliModuleUrl.endsWith('/src/cli.ts')
    ? 'source'
    : cliModuleUrl.endsWith('/cli.js')
      ? 'distribution'
      : undefined;
  return { entry, fromEnvironment: isFromEnvironment, startedAt };
}

function argumentsBeforeForwarding(argv: readonly string[]): readonly string[] {
  const separator = argv.indexOf('--', 2);
  return separator === -1 ? argv : argv.slice(0, separator);
}

function readOutputDirectoryFlag(cli: LiminaCli): string | undefined {
  const value: unknown = cli.options.profileOutput;
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const directory = readArgvOptionValue(
    argumentsBeforeForwarding(cli.rawArgs),
    '--profile-output',
  );
  return directory !== undefined && directory.trim() !== ''
    ? directory
    : undefined;
}

function getCommandLabel(
  command: string | undefined,
  action: string | undefined,
): string | undefined {
  switch (command) {
    case 'check': {
      return action === undefined ? 'limina check' : 'limina check pipeline';
    }
    case 'graph': {
      return ['check', 'prepare', 'export'].includes(action ?? '')
        ? `limina graph ${action}`
        : 'limina graph';
    }
    case 'source':
    case 'proof': {
      return action === 'check'
        ? `limina ${command} check`
        : `limina ${command}`;
    }
    default: {
      return undefined;
    }
  }
}

function getProfileCommand(cli: LiminaCli): string | undefined {
  return cli.matchedCommand?.name === 'check' && cli.options?.issues === true
    ? undefined
    : getCommandLabel(cli.matchedCommand?.name, cli.args[0]);
}

export function assertCliProfileArgv(argv: readonly string[]): void {
  for (let index = 2; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--') return;
    // CAC treats other inline boolean values as positional arguments.
    if (
      argument !== '--trace-incremental=true' &&
      argument !== '--trace-incremental=false' &&
      argument?.startsWith('--trace-incremental=')
    )
      throw new Error('--trace-incremental does not take a value.');
    if (
      argument !== '--profile=true' &&
      argument !== '--profile=false' &&
      argument?.startsWith('--profile=')
    )
      throw new Error('--profile does not take a value.');
  }
}

export function getCliProfileOptionsError(cli: LiminaCli): Error | undefined {
  const incremental: unknown = cli.options?.traceIncremental;
  if (incremental !== undefined && typeof incremental !== 'boolean')
    return new Error('--trace-incremental does not take a value.');
  if (
    incremental === true &&
    ![
      'limina check',
      'limina check pipeline',
      'limina graph check',
      'limina source check',
      'limina proof check',
    ].includes(getProfileCommand(cli) ?? '')
  )
    return new Error(
      '--trace-incremental is available for check, graph check, source check and proof check.',
    );
  const profile: unknown = cli.options?.profile;
  if (profile !== undefined && typeof profile !== 'boolean')
    return new Error('--profile does not take a value.');
  if (
    cli.options?.profileOutput !== undefined &&
    readOutputDirectoryFlag(cli) === undefined
  )
    return new Error('--profile-output requires a directory.');
  return (profile === true || cli.options?.profileOutput !== undefined) &&
    getProfileCommand(cli) === undefined
    ? new Error(
        'Profiling is available for check, graph check, graph prepare, graph export, source check and proof check.',
      )
    : undefined;
}

export function captureProfiledParseFailure(
  profiling: CliProfiling,
  cli: LiminaCli,
): void {
  if (getCliProfileOptionsError(cli) !== undefined) return;
  const command = getProfileCommand(cli);
  const directory = readOutputDirectoryFlag(cli);
  if (command === undefined || directory === undefined) return;
  profiling.pendingParseFailure = {
    command,
    incremental: cli.options.traceIncremental === true,
    directory,
    stderr: cli.options.verbose === true ? 'verbose' : 'summary',
  };
}

export async function executeProfiledCommand(options: {
  cli: LiminaCli;
  execute: () => Promise<void>;
  isHelp: boolean;
  profiling: CliProfiling | undefined;
}): Promise<void> {
  const { cli, profiling } = options;
  if (profiling === undefined || options.isHelp) return options.execute();
  const command = getProfileCommand(cli);
  if (command === undefined) return options.execute();
  const isExplicit =
    cli.options.traceIncremental === true ||
    cli.options.profile === true ||
    cli.options.profileOutput !== undefined;
  if (
    !isExplicit &&
    !(profiling.fromEnvironment && cli.matchedCommand?.name === 'check')
  )
    return options.execute();
  const runtime = await loadProfilingRuntime();
  const active = runtime.createCliProfileState({
    command,
    incremental: cli.options.traceIncremental === true,
    directory: readOutputDirectoryFlag(cli),
    profiling,
    stderr: isExplicit
      ? cli.options.verbose === true
        ? 'verbose'
        : 'summary'
      : 'silent',
  });
  if (active === undefined) return options.execute();
  return runtime.runWithCliProfileState({
    active,
    execute: options.execute,
    profiling,
  });
}

export async function finishCliProfiling(
  profiling: CliProfiling,
  isPassed: boolean,
  error: unknown,
): Promise<void> {
  let active = profiling.active;
  if (active === undefined && profiling.pendingParseFailure !== undefined) {
    const runtime = await loadProfilingRuntime();
    active = runtime.createCliProfileState({
      ...profiling.pendingParseFailure,
      profiling,
    });
    profiling.active = active;
  }
  if (active === undefined) return;
  const runtime = await loadProfilingRuntime();
  await runtime.finishActiveCliProfiling(active, isPassed, error);
}

export function observeCliPhase<T>(
  operation: string,
  execute: () => Promise<T>,
): Promise<T> {
  return profilingRuntimeState.loaded === undefined
    ? execute()
    : profilingRuntimeState.loaded.observeActiveCliPhase(operation, execute);
}
