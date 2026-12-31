import { type ChildProcess, spawn } from 'node:child_process';
import { Writable } from 'node:stream';
import type { DirectCheckerSpawnSpec } from './host-protocol';

const execAfterGrant = `
  IFS= read -r limina_command <&3 || exit 1
  while :; do
    IFS= read -r limina_grant <&3 || exit 1
    case "$limina_grant" in
      run) break ;;
      +*) limina_command="$limina_command
\${limina_grant#+}" ;;
      *) exit 1 ;;
    esac
  done
  exec 3<&-
  case "$limina_command" in ''|-*) exit 126;; esac
  exec "$limina_command" "$@"
`;

const waitForGrant = `--import=data:text/javascript,${encodeURIComponent(`
  if (!process.connected) process.exit(1);
  await new Promise(resolve => {
    const refuse = () => process.exit(1);
    process.once('disconnect', refuse);
    process.once('message', message => {
      if (message !== 'run') refuse();
      process.off('disconnect', refuse);
      process.channel.unref();
      resolve();
    });
  });
`)}`;

const runExternal = String.raw`
  const [shell, command, ...args] = process.argv.slice(1);
  const child = require('node:child_process').spawn(command, args, {
    shell: shell === 'true',
    stdio: 'inherit',
  });
  child.once('error', error => {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  });
  child.once('close', code => { process.exitCode ??= code ?? 1; });
`;

export function spawnWriterGate(
  spec: DirectCheckerSpawnSpec,
  isWatching: boolean,
): { child: ChildProcess; grant: (fail: (error: Error) => void) => void } {
  const { args, command, cwd, env, shell, stdio } = spec;
  const isDetached = process.platform !== 'win32';
  if (isDetached && !shell) {
    // The executable no longer goes through spawn's argv validation.
    if (command.includes('\0'))
      throw new TypeError('The executable name must not contain null bytes.');
    const child = spawn('/bin/sh', ['-c', execAfterGrant, 'limina', ...args], {
      cwd,
      env,
      detached: isDetached,
      shell: false,
      stdio: isWatching
        ? [stdio, stdio, stdio, 'pipe', 'ipc']
        : [stdio, stdio, stdio, 'pipe'],
    });
    return {
      child,
      grant(fail) {
        const pipe = child.stdio[3];
        if (!(pipe instanceof Writable))
          throw new Error('Checker writer gate pipe is unavailable.');
        pipe.on('error', fail);
        // Send the executable as data only after registration. Prefix any
        // continuation lines so a newline in a path cannot end the grant.
        pipe.end(`${command.replaceAll('\n', '\n+')}\nrun\n`);
      },
    };
  }

  const entry =
    !shell && command === process.execPath
      ? args
      : ['-e', runExternal, '--', String(shell), command, ...args];
  const child = spawn(process.execPath, [waitForGrant, ...entry], {
    cwd,
    env,
    detached: isDetached,
    stdio: [stdio, stdio, stdio, 'ipc'],
  });
  return {
    child,
    grant(fail) {
      child.send('run', (error) => {
        if (error) fail(error);
      });
    },
  };
}
