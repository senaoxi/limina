import {
  type EvidenceReservation,
  reserveEvidenceBytes,
} from '#utils/evidence-budget';
import { normalizeAbsolutePath } from '#utils/path';
import { reserveProcessTree } from '#utils/process-budget';
import { requestSignal } from '#utils/request-signal';
import { workflowMode } from '#utils/workflow-mode';
import { type ChildProcess, execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'pathe';
import { LiminaOptionalToolMissingError } from '../../execution/tools';
import { spawnAndMeasure } from '../../typecheck/host-protocol';
import type { KnipCliInvocation, KnipCliRunner } from './types';

const requireFromLimina = createRequire(import.meta.url);

function ensureKnipCliPathExists(cliPath: string): string {
  if (!existsSync(cliPath)) {
    throw new Error(`Resolved Knip CLI path does not exist: ${cliPath}`);
  }
  return cliPath;
}

const defaultKnipCliState: { path: string | undefined } = {
  path: undefined,
};

export function resolveKnipCliPath(
  resolvePackage?: (specifier: string) => string,
): string {
  if (resolvePackage === undefined && defaultKnipCliState.path !== undefined) {
    return defaultKnipCliState.path;
  }
  const resolver =
    resolvePackage ?? requireFromLimina.resolve.bind(requireFromLimina);
  try {
    const knipEntryPath = resolver('knip');
    const cliPath = normalizeAbsolutePath(
      path.resolve(path.dirname(knipEntryPath), '../bin/knip.js'),
    );
    const verified = ensureKnipCliPathExists(cliPath);
    if (resolvePackage === undefined) {
      defaultKnipCliState.path = verified;
    }
    return verified;
  } catch (error) {
    throw new LiminaOptionalToolMissingError({
      command: 'source check',
      error,
      packageName: 'knip',
      reason:
        'source.knip is enabled and Limina delegates unused source dependency and module detection to Knip.',
    });
  }
}

function appendOptionalArgument(
  arguments_: string[],
  name: string,
  value: string | undefined,
): void {
  if (value !== undefined) {
    arguments_.push(name, value);
  }
}

function appendWorkspaceArguments(
  arguments_: string[],
  workspaceNames: readonly string[] | undefined,
): void {
  if (workspaceNames === undefined) {
    return;
  }

  for (const workspaceName of workspaceNames) {
    arguments_.push('--workspace', workspaceName);
  }
}

function createKnipArguments(options: KnipCliInvocation): string[] {
  const arguments_ = [
    resolveKnipCliPath(),
    '--directory',
    options.rootDir,
    '--config',
    options.configPath,
  ];
  for (const issueType of options.include) {
    arguments_.push('--include', issueType);
  }
  appendOptionalArgument(arguments_, '--tsConfig', options.tsConfigFile);
  appendWorkspaceArguments(arguments_, options.workspaceNames);
  appendOptionalArgument(arguments_, '--reporter', options.coverageReporter);
  if (options.cacheLocation !== undefined) {
    arguments_.push('--cache', '--cache-location', options.cacheLocation);
  }
  arguments_.push(
    '--reporter',
    'json',
    '--no-exit-code',
    '--no-gitignore',
    '--no-progress',
    '--no-config-hints',
  );
  return arguments_;
}

function createKnipFailure(options: {
  args: readonly string[];
  error: Error;
  stderr: string;
}): Error {
  const lines = [
    'Knip source analysis failed.',
    '  reason: Limina delegates unused source dependency and module detection to Knip.',
    `  command: ${process.execPath} ${options.args.join(' ')}`,
  ];
  if (options.stderr.trim().length > 0) {
    lines.push(`  stderr:\n${options.stderr.trim()}`);
  }
  lines.push(`  error: ${options.error.message}`);
  return new Error(lines.join('\n'));
}

const maxBuffer = 64 * 1024 ** 2;

async function runOwnedKnip(
  arguments_: string[],
  cwd: string,
  environment: NodeJS.ProcessEnv,
) {
  const output = reserveEvidenceBytes('buffer', 2 * maxBuffer);
  let tree: ReturnType<typeof reserveProcessTree>;
  try {
    const controller = new AbortController();
    const request = requestSignal();
    const signal = request
      ? AbortSignal.any([request, controller.signal])
      : controller.signal;
    tree = reserveProcessTree(signal);
    const streams = { stdout: '', stderr: '' };
    const result = await spawnAndMeasure(
      {
        command: process.execPath,
        args: arguments_,
        cwd,
        env: environment,
        stdio: 'pipe',
        shell: false,
      },
      {
        signal: tree?.signal ?? signal,
        onChild(child) {
          tree?.onChild(child);
          captureOutput(child, streams, output, controller);
        },
      },
    );
    if (result.error !== undefined || result.status !== 0) {
      const error =
        result.error ??
        new Error(
          `Command failed: ${process.execPath} ${arguments_.join(' ')}\n${streams.stderr}`,
        );
      throw createKnipFailure({
        args: arguments_,
        error,
        stderr: streams.stderr,
      });
    }
    return streams.stdout;
  } finally {
    tree?.release();
    output.release();
  }
}

export const runKnipCli: KnipCliRunner = (
  options: KnipCliInvocation,
): Promise<string> => {
  requestSignal()?.throwIfAborted();
  const arguments_ = createKnipArguments(options);
  // Jiti otherwise creates node_modules/.cache on first use. That changes
  // a directory the compiler observed for workspace package resolution.
  const environment = {
    ...process.env,
    FORCE_COLOR: '0',
    NO_COLOR: '1',
    JITI_FS_CACHE: 'false',
  };
  if (workflowMode() === 'active')
    return runOwnedKnip(arguments_, options.rootDir, environment);
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      arguments_,
      {
        cwd: options.rootDir,
        encoding: 'utf8',
        env: environment,
        maxBuffer,
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(createKnipFailure({ args: arguments_, error, stderr }));
          return;
        }

        resolve(stdout);
      },
    );
  });
};

function captureOutput(
  child: ChildProcess,
  streams: { stdout: string; stderr: string },
  output: EvidenceReservation,
  controller: AbortController,
): void {
  for (const name of ['stdout', 'stderr'] as const) {
    let bytes = 0;
    const stream = child[name]!;
    stream.setEncoding('utf8');
    stream.on('error', (error) => controller.abort(error));
    stream.on('data', (chunk: string) => {
      if (controller.signal.aborted) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxBuffer) {
        controller.abort(new Error(`${name} maxBuffer length exceeded`));
        return;
      }
      try {
        const size =
          4 * (streams.stdout.length + streams.stderr.length + chunk.length);
        if (size > 2 * maxBuffer) output.resize(size);
        streams[name] += chunk;
      } catch (error) {
        controller.abort(error);
      }
    });
  }
}
