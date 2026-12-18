import { compareCodeUnits } from '#utils/collections';
import {
  acquireCrossProcessWriteLease,
  CrossProcessLeaseTimeoutError,
} from '#utils/mutation/cross-process-lease';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import { resolveInternalProcessEntry } from '../execution/internal-process-entry';
import { type ExitReason, recordExit } from './exit';

export const protocol = 12;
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

function fileStamp(file: string) {
  const stat = statSync(file, { throwIfNoEntry: false });
  return (
    stat && [
      realpathSync(file),
      stat.dev,
      stat.ino,
      stat.size,
      stat.ctimeMs,
      stat.mtimeMs,
    ]
  );
}

// The foreground owns configuration evaluation, output paths and Checker
// execution. Its environment is never installed in the shared process.
export function callerIdentity(root: string): {
  cwd: string;
  environment: string;
  resolution: string;
} {
  const cwd = process.cwd();
  const { PATH, NODE_PATH } = process.env;
  const relative = path.relative(root, cwd);
  const isOutside =
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative);
  // Checker execution already prepends this directory. Only collapse exact
  // duplicates, preserving order, unknown directories and cwd-relative entries.
  const search = [
    path.join(root, 'node_modules', '.bin'),
    ...(PATH?.split(path.delimiter) ?? []),
  ].map((entry) => {
    if (path.isAbsolute(entry)) return entry;
    const absolute = `${cwd}${path.sep}${entry}`;
    return statSync(absolute, { throwIfNoEntry: false }) ? absolute : null;
  });
  return {
    cwd: digest(cwd),
    environment: digest([
      cwd,
      process.env.PWD,
      process.env.TERM,
      process.env.PATH,
      process.env.CODEX_TOOL_CALL_ID,
      process.env.LIMINA_DAEMON,
    ]),
    resolution: digest([
      isOutside ? cwd : root,
      Array.from(new Set(search)),
      NODE_PATH?.split(path.delimiter).map((entry) =>
        path.isAbsolute(entry) ? entry : `${cwd}${path.sep}${entry}`,
      ),
    ]),
  };
}

const callerVariables = new Set([
  'LIMINA_DAEMON',
  'CODEX_TOOL_CALL_ID',
  'TERM',
  'PWD',
  'PATH',
]);

export function runtimeIdentity(root: string): string {
  const local = createRequire(import.meta.url);
  const manifest = local.resolve('limina/package.json');
  const project = createRequire(path.join(root, 'package.json'));
  const environment = Object.keys(process.env)
    .sort(compareCodeUnits)
    .filter((key) => !callerVariables.has(isWindows ? key.toUpperCase() : key))
    .map((key) => [key, process.env[key]]);
  const entry = daemonEntry()?.args.at(-1);
  const names = [
    'typescript',
    'oxc-resolver',
    '@typescript/native-preview',
    'vue-tsc',
    'svelte-check',
    '@astrojs/check',
  ];
  const dependency = (resolver: NodeJS.Require, name: string) => {
    try {
      return fileStamp(resolver.resolve(name));
    } catch {
      return null;
    }
  };
  const dependencies = names.map((name) => [
    dependency(project, `${name}/package.json`),
    dependency(project, name),
  ]);
  return digest([
    protocol,
    'indexed-preparation-v1',
    realpathSync(root),
    process.execPath,
    fileStamp(process.execPath),
    process.version,
    dependency(local, 'oxc-resolver'),
    dependency(local, 'typescript'),
    environment,
    entry?.endsWith('.ts') ? 'source' : process.execArgv,
    fileStamp(manifest),
    entry && fileStamp(entry),
    [
      'pnpm-lock.yaml',
      'yarn.lock',
      'package-lock.json',
      'node_modules/.modules.yaml',
    ].map((name) => fileStamp(path.join(root, name))),
    dependencies,
  ]);
}

export interface Endpoint {
  root: string;
  file: string;
  address(token: string): string;
}
export function endpoint(workspace: string, shouldCreate = true): Endpoint {
  const root = realpathSync(workspace);
  const uid =
    typeof process.getuid === 'function' ? process.getuid() : undefined;
  const directory = isWindows
    ? path.join(homedir(), '.limina-runtime')
    : `/tmp/limina-${String(uid)}`;
  try {
    if (shouldCreate) mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(directory, { throwIfNoEntry: false });
    if (
      stat &&
      (!stat.isDirectory() ||
        (!isWindows && (stat.uid !== uid || (stat.mode & 0o077) !== 0)))
    )
      throw new EndpointFailure('read-owner', 'private-directory');
  } catch (error) {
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
  'process-exited': 'Run limina daemon start to recover the workspace service.',
  'address-missing': 'Check whether the recorded daemon is still running.',
  'connection-refused':
    'Check the recorded daemon and retry once it is listening.',
  timeout: 'Check whether the daemon is responding and retry.',
  incompatible:
    'Check the Limina and Node versions and retry after active commands finish.',
  'caller-environment':
    'Use the original working directory and tool search path or run locally.',
  busy: 'Wait for active commands to finish before stopping the daemon.',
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
): Promise<((reason: ExitReason) => Promise<void>) | undefined> {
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
    return async (reason: ExitReason) => {
      try {
        if (readOwner(location)?.revision === owner.revision) {
          recordExit(location, token, reason);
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
