import { compareCodeUnits } from '#utils/collections';
import {
  acquireCrossProcessWriteLease,
  CrossProcessLeaseTimeoutError,
} from '#utils/mutation/cross-process-lease';
import {
  InvalidRuntimeDirectory,
  privateRuntimeDirectory,
} from '#utils/runtime-directory';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { resolveInternalProcessEntry } from '../execution/internal-process-entry';
import { type ExitReason, type IncompatibleTrigger, recordExit } from './exit';

export const protocol = 26;
export const handshakeTimeoutMs = 10_000;
const isWindows = process.platform === 'win32';
const ownerFileMode = 0o600;

function digest(data: unknown): string {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

export function daemonEntry(): ReturnType<typeof resolveInternalProcessEntry> {
  return resolveInternalProcessEntry({
    moduleUrl: import.meta.url,
    sourceFileName: 'server.ts',
    bundleFileName: 'daemon-process.js',
    sourceLoader: 'direct',
  });
}

export interface FileMetadataStamp {
  readonly exists: boolean;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly mode: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

const missingFileStamp: FileMetadataStamp = Object.freeze({
  exists: false,
  dev: 0n,
  ino: 0n,
  mode: 0n,
  size: 0n,
  mtimeNs: 0n,
  ctimeNs: 0n,
});

export function readFileMetadataStamp(
  filePath: string,
  shouldFollowSymlinks: boolean,
): FileMetadataStamp {
  try {
    const stat = shouldFollowSymlinks
      ? statSync(filePath, { bigint: true, throwIfNoEntry: false })
      : lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) return missingFileStamp;
    return {
      exists: true,
      dev: stat.dev,
      ino: stat.ino,
      mode: stat.mode,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
    };
  } catch {
    return missingFileStamp;
  }
}

export function areFileMetadataStampsEqual(
  left: FileMetadataStamp,
  right: FileMetadataStamp,
): boolean {
  return (
    left.exists === right.exists &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function createEnvironmentLookup(
  environment: NodeJS.ProcessEnv,
  isCaseInsensitive: boolean,
): (key: string) => string | undefined {
  if (!isCaseInsensitive) return (key) => environment[key];
  const byUpper = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(environment)) {
    const upper = key.toUpperCase();
    if (key === upper || !byUpper.has(upper)) byUpper.set(upper, value);
  }
  return (key) =>
    Object.hasOwn(environment, key)
      ? environment[key]
      : byUpper.get(key.toUpperCase());
}

// The foreground owns configuration evaluation, output paths and Checker
// execution. Its environment is never installed in the shared process.
export function callerIdentity(root: string): {
  cwd: string;
  environment: string;
  resolution: string;
} {
  const cwd = process.cwd();
  const isWin32 = process.platform === 'win32';
  const nodePath = createEnvironmentLookup(process.env, isWin32)('NODE_PATH');
  const relative = path.relative(root, cwd);
  const isOutside =
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative);
  // Hash the full caller environment (including PATH) so executable framework
  // configs or Vue plugins that call requireCallerEnvironment() never execute
  // with a mismatched daemon environment. PATH stays out of `resolution`
  // because the daemon executes Checkers and Knip in the foreground and spawns
  // internal helpers by absolute path; differing terminal PATH entries reuse
  // the shared daemon instead of falling back locally.
  const fullEnvironment = Object.entries(process.env)
    .map(([key, value]) => [isWin32 ? key.toUpperCase() : key, value] as const)
    .sort((left, right) => compareCodeUnits(left[0], right[0]));
  return {
    cwd: digest(cwd),
    environment: digest([cwd, fullEnvironment]),
    resolution: digest([
      isOutside ? cwd : root,
      nodePath
        ?.split(path.delimiter)
        .map((entry) =>
          path.isAbsolute(entry) ? entry : `${cwd}${path.sep}${entry}`,
        ),
    ]),
  };
}

// Only environment variables that affect the Node runtime or daemon-internal
// execution semantics invalidate the shared daemon process.
const runtimeEnvironmentVariables = [
  'NODE_ENV',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'TZ',
  'NAPI_RS_NATIVE_LIBRARY_PATH',
  'NAPI_RS_FORCE_WASI',
  'OXC_RESOLVER_YARN_PNP',
  'LIMINA_WORKFLOW',
  'LIMINA_DAEMON_PREWARM',
  'LIMINA_DAEMON_PREWARM_DEBOUNCE_MS',
  'LIMINA_DAEMON_IDLE_TIMEOUT_MS',
  'LIMINA_DAEMON_IDLE_CHECK_MS',
] as const;

export function runtimeEnvironmentDigest(): string {
  const isWin32 = process.platform === 'win32';
  const read = createEnvironmentLookup(process.env, isWin32);
  return digest([
    // Keep a single owner at the same endpoint across upgrades. Reject a
    // peer that cannot decode scoped execution or the expanded work trace
    // before it can acquire a command, even after an in-place install.
    'indexed-preparation-v1',
    'execution-selection-v1',
    'output-build-v1',
    'vue-worker-work-v1',
    runtimeEnvironmentVariables.map((key) => read(key)),
    isWin32 ? read('SystemRoot') : undefined,
  ]);
}

export interface ClientRuntimeHello {
  readonly liminaVersion: string;
  readonly liminaEntry: string;
  readonly nodeVersion: string;
  readonly execPath: string;
  readonly execPathStamp: FileMetadataStamp;
  readonly execArgv: readonly string[] | 'source';
  readonly envDigest: string;
}

interface CachedLiminaRuntime {
  readonly entry: string;
  readonly isSource: boolean;
  readonly version: string;
}

const getLiminaRuntime: () => CachedLiminaRuntime = (() => {
  let cached: CachedLiminaRuntime | undefined;
  return () => {
    if (cached !== undefined) return cached;
    const local = createRequire(import.meta.url);
    const manifestPath = local.resolve('limina/package.json');
    const version = (local(manifestPath) as { version: string }).version;
    const rawEntry = daemonEntry()?.args.at(-1);
    const entryTarget = rawEntry ?? manifestPath;
    let entry = entryTarget;
    try {
      entry = realpathSync.native(entryTarget);
    } catch {
      // Retain the unresolved entry path if canonicalization fails.
    }
    cached = {
      entry,
      isSource: rawEntry?.endsWith('.ts') === true,
      version,
    };
    return cached;
  };
})();

export function clientRuntimeHello(): ClientRuntimeHello {
  const limina = getLiminaRuntime();
  return {
    liminaVersion: limina.version,
    liminaEntry: limina.entry,
    nodeVersion: process.version,
    execPath: process.execPath,
    execPathStamp: readFileMetadataStamp(process.execPath, true),
    execArgv: limina.isSource ? 'source' : process.execArgv,
    envDigest: runtimeEnvironmentDigest(),
  };
}

export interface Endpoint {
  root: string;
  file: string;
  address(token: string): string;
}
export function endpoint(workspace: string, shouldCreate = true): Endpoint {
  const root = realpathSync(workspace);
  let directory: string;
  try {
    directory = privateRuntimeDirectory(shouldCreate);
  } catch (error) {
    if (error instanceof InvalidRuntimeDirectory)
      throw new EndpointFailure('read-owner', 'private-directory');
    throw endpointFailure('read-owner', error);
  }
  const key = digest([root, protocol]).slice(0, 24);
  const file = path.join(directory, `${key}.json`);
  return {
    root,
    file,
    address(token: string) {
      if (typeof token !== 'string' || !/^[a-f0-9]{32}$/u.test(token))
        throw new EndpointFailure('parse-owner', 'corrupt-record');
      return isWindows
        ? String.raw`\\.\pipe\limina-` + token
        : path.join(directory, `${token}.sock`);
    },
  };
}

export function newToken(): string {
  return randomBytes(16).toString('hex');
}

const advice = {
  'private-directory':
    'Check the ownership and permissions of the private runtime directory.',
  'corrupt-record':
    'Inspect the daemon owner record before starting another service.',
  'permission-denied': 'Check the runtime directory and process permissions.',
  'process-exited':
    'Run an eligible Limina command such as limina check to recover the workspace service.',
  'address-missing': 'Check whether the recorded daemon is still running.',
  'connection-refused':
    'Check the recorded daemon and retry once it is listening.',
  timeout: 'Check whether the daemon is responding and retry.',
  incompatible:
    'Check the Limina and Node versions and retry after active commands finish.',
  'caller-environment':
    'Use the original working directory and NODE_PATH or run locally.',
  busy: 'Wait for active commands to finish before stopping or restarting the daemon.',
  'reload-required':
    'Run an eligible Limina command such as limina check to reload the workspace configuration.',
  disconnected: 'Check daemon status and retry.',
  unavailable: 'Check the local Limina installation and runtime directory.',
} as const;

type Stage =
  | 'read-owner'
  | 'parse-owner'
  | 'probe-owner'
  | 'startup'
  | 'connect'
  | 'handshake'
  | 'queue'
  | 'prepare';

export class EndpointFailure extends Error {
  readonly stage: Stage;
  readonly code: keyof typeof advice;

  constructor(stage: Stage, code: keyof typeof advice) {
    super(`Daemon ${stage} failed (${code}). ${advice[code]}`);
    this.stage = stage;
    this.code = code;
  }

  toJSON(): {
    stage: Stage;
    code: keyof typeof advice;
    fallback: false;
    advice: string;
  } {
    return {
      stage: this.stage,
      code: this.code,
      fallback: false,
      advice: advice[this.code],
    };
  }
}

export function endpointFailure(stage: Stage, error: unknown): EndpointFailure {
  if (error instanceof EndpointFailure) return error;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  switch (code) {
    case 'EPERM':
    case 'EACCES': {
      return new EndpointFailure(stage, 'permission-denied');
    }
    case 'ENOENT': {
      return new EndpointFailure(stage, 'address-missing');
    }
    case 'ECONNREFUSED': {
      return new EndpointFailure(stage, 'connection-refused');
    }
    case 'ETIMEDOUT': {
      return new EndpointFailure(stage, 'timeout');
    }
    default: {
      return new EndpointFailure(
        stage,
        stage === 'handshake' || stage === 'queue'
          ? 'disconnected'
          : 'unavailable',
      );
    }
  }
}

function readOwnerRecord(file: string) {
  // Bind the size limit, ownership check and revision to the bytes we read.
  let descriptor: number;
  try {
    descriptor = openSync(
      file,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
      // Keep the private mode explicit. Only publication sets O_CREAT.
      ownerFileMode,
    );
  } catch (error) {
    // A link (including a dangling one) must not be mistaken for a missing owner.
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (entry && !entry.isFile())
      throw new EndpointFailure('read-owner', 'corrupt-record');
    throw error;
  }
  try {
    const stat = fstatSync(descriptor, { bigint: true });
    if (
      !stat.isFile() ||
      stat.size > 4096n ||
      (!isWindows && stat.uid !== BigInt(process.getuid!())) ||
      (!constants.O_NOFOLLOW && !lstatSync(file).isFile())
    )
      throw new EndpointFailure('read-owner', 'corrupt-record');
    const bytes = Buffer.alloc(Number(stat.size));
    const count = readSync(descriptor, bytes);
    const current = lstatSync(file, { bigint: true });
    if (
      count !== bytes.length ||
      !current.isFile() ||
      current.dev !== stat.dev ||
      current.ino !== stat.ino ||
      current.size !== stat.size ||
      current.ctimeNs !== stat.ctimeNs
    )
      throw new EndpointFailure('read-owner', 'corrupt-record');
    return { stat, text: bytes.toString('utf8') };
  } finally {
    closeSync(descriptor);
  }
}

export function readOwner(location: Endpoint):
  | {
      pid: number;
      token: string;
      revision: string;
    }
  | undefined {
  try {
    const { stat, text } = readOwnerRecord(location.file);
    let owner: { pid: number; token: string };
    try {
      owner = JSON.parse(text);
    } catch {
      throw new EndpointFailure('parse-owner', 'corrupt-record');
    }
    if (
      !Number.isSafeInteger(owner?.pid) ||
      Object.keys(owner).length !== 2 ||
      owner.pid <= 0 ||
      owner.pid > 0x7f_ff_ff_ff
    )
      throw new EndpointFailure('parse-owner', 'corrupt-record');
    location.address(owner.token);
    return {
      pid: owner.pid,
      token: owner.token,
      revision: digest([
        location.file,
        String(stat.dev),
        String(stat.ino),
        String(stat.ctimeNs),
        text,
      ]),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw endpointFailure('read-owner', error);
  }
}

export function hasExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
    throw endpointFailure('probe-owner', error);
  }
}

// The listening server alone may mutate its record. A competing starter must
// rediscover the winner instead of waiting for a live daemon's lease to expire.
export async function claimEndpoint(
  location: Endpoint,
  token: string,
  expected: string | undefined,
  deadline: number,
): Promise<
  | ((reason: ExitReason, trigger?: IncompatibleTrigger) => Promise<void>)
  | undefined
> {
  let lease;
  while (!lease) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new EndpointFailure('startup', 'timeout');
    try {
      lease = await acquireCrossProcessWriteLease(path.dirname(location.file), {
        leaseName: path.basename(location.file),
        timeoutMs: Math.min(50, remaining),
      });
    } catch (error) {
      if (!(error instanceof CrossProcessLeaseTimeoutError)) throw error;
      if (readOwner(location)?.revision !== expected) return undefined;
    }
  }
  const held = lease;
  let isPublished = false;
  try {
    if (Date.now() >= deadline) throw new EndpointFailure('startup', 'timeout');
    const current = readOwner(location);
    if (current?.revision !== expected || (current && !hasExited(current.pid)))
      return undefined;
    const candidate = `${location.file}.${token}`;
    writeFileSync(candidate, JSON.stringify({ pid: process.pid, token }), {
      flag: 'wx',
      mode: ownerFileMode,
    });
    try {
      if (current) {
        if (
          readOwner(location)?.revision !== current.revision ||
          !hasExited(current.pid)
        )
          return undefined;
        unlinkSync(location.file);
      }
      linkSync(candidate, location.file);
    } finally {
      unlinkSync(candidate);
    }
    const owner = readOwner(location);
    if (owner?.token !== token || owner.pid !== process.pid) return undefined;
    isPublished = true;
    return async (reason: ExitReason, trigger?: IncompatibleTrigger) => {
      try {
        if (readOwner(location)?.revision === owner.revision) {
          recordExit(location, token, reason, trigger);
          unlinkSync(location.file);
        }
      } finally {
        await held.release();
      }
    };
  } finally {
    if (!isPublished) await held.release();
  }
}
