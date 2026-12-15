import { compareCodeUnits } from '#utils/collections';
import { createHash, randomBytes } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import { resolveInternalProcessEntry } from '../execution/internal-process-entry';

export const protocol = 7;
const isWindows = process.platform === 'win32';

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

export function toolCallIdentity(): string | undefined {
  const id = process.env.CODEX_TOOL_CALL_ID;
  return id === undefined ? undefined : digest(id);
}

export function runtimeIdentity(root: string): string {
  const local = createRequire(import.meta.url);
  const manifest = local.resolve('limina/package.json');
  const project = createRequire(path.join(root, 'package.json'));
  const environment = Object.keys(process.env)
    .sort(compareCodeUnits)
    .filter((key) => key !== 'LIMINA_DAEMON' && key !== 'CODEX_TOOL_CALL_ID')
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
  const dependencies = names.map((name) => {
    try {
      return fileStamp(project.resolve(`${name}/package.json`));
    } catch {
      return null;
    }
  });
  return digest([
    process.execPath,
    process.version,
    process.cwd(),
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
export function endpoint(workspace: string): Endpoint {
  const root = realpathSync(workspace);
  const uid =
    typeof process.getuid === 'function' ? process.getuid() : undefined;
  const directory = isWindows
    ? path.join(homedir(), '.limina-runtime')
    : `/tmp/limina-${String(uid)}`;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (
    !stat.isDirectory() ||
    (!isWindows && (stat.uid !== uid || (stat.mode & 0o077) !== 0))
  )
    throw new Error(
      'Daemon directory must be private and owned by the current user.',
    );
  const key = digest([root, protocol]).slice(0, 24);
  const file = path.join(directory, `${key}.json`);
  return {
    root,
    file,
    address(token: string) {
      if (!/^[a-f0-9]{32}$/u.test(token))
        throw new Error('Invalid daemon address.');
      return isWindows
        ? String.raw`\\.\pipe\limina-` + token
        : path.join(directory, `${token}.sock`);
    },
  };
}

export function newToken(): string {
  return randomBytes(16).toString('hex');
}

export function readOwner(
  location: Endpoint,
): { pid: number; token: string } | undefined {
  try {
    const owner = JSON.parse(readFileSync(location.file, 'utf8'));
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0)
      throw new Error('Invalid daemon owner.');
    location.address(owner.token);
    return owner;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
