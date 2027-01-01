import { createRequire } from 'node:module';
import type { TypecheckTarget } from '../target-types';

const requireFromLimina = createRequire(import.meta.url);

// The solution builder prints its summary before startWatching. The bundled
// CommonJS CLI returns synchronously after installing its file watchers.
const watchReadyPreload = `--import=data:text/javascript,${encodeURIComponent(`
  import { createRequire } from 'node:module';
  const entry = process.argv[1];
  process.once('disconnect', () => process.exit(1));
  process.channel.unref();
  setImmediate(() => {
    if (!createRequire(entry).cache[entry]?.loaded)
      throw new Error('TypeScript watch startup did not complete.');
    process.send('tsc-watch-ready');
  });
`)}`;

function isBuiltInTsc(
  target: TypecheckTarget,
  entry: string | undefined,
): boolean {
  return (
    target.checkerName === 'tsc' &&
    target.command === process.execPath &&
    entry === requireFromLimina.resolve('typescript/bin/tsc')
  );
}

export function createTscWatchTarget(
  target: TypecheckTarget,
  isRecovery: boolean,
): TypecheckTarget {
  if (!isBuiltInTsc(target, target.args[0])) return target;
  return {
    ...target,
    args: [
      watchReadyPreload,
      ...target.args,
      ...(isRecovery ? ['--force'] : []),
    ],
  };
}

export function hasTscWatchHandoff(target: TypecheckTarget): boolean {
  return (
    target.args[0] === watchReadyPreload &&
    isBuiltInTsc(target, target.args[1]) &&
    target.args.includes('--watch')
  );
}

export function checkerArguments(target: TypecheckTarget): string[] {
  if (!hasTscWatchHandoff(target)) return target.args;
  return target.args.slice(
    1,
    target.args.at(-1) === '--force' ? -1 : undefined,
  );
}
