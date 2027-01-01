import { hostname } from 'node:os';
import { normalizeAbsolutePath, normalizedParentDirectory } from '../path';
import { privateRuntimeDirectory } from '../runtime-directory';
import {
  type ActiveWriter,
  type ManagedCheckerWriterScope,
  readWriterProcess,
  readWriterState,
  registerWriterProcess,
  removeWriterProcess,
  updateWriterState,
} from './checker-writer-store';
import {
  createLeaseOwner,
  isLocalPidAlive,
} from './cross-process-lease-holder';

export type { ManagedCheckerWriterScope } from './checker-writer-store';

const MAX_COMPLETED_OUTPUTS = 1024;

function physicalKey(value: string): string {
  return process.platform === 'linux'
    ? value
    : value.normalize('NFC').toLowerCase();
}

function scopePaths({
  outputRoot,
  buildInfo,
}: ManagedCheckerWriterScope): string[] {
  return buildInfo === undefined ? [outputRoot] : [outputRoot, buildInfo];
}

function createOverlapCheck(paths: string[]): (candidate: string) => boolean {
  const roots = new Set(paths.map(normalizeAbsolutePath));
  const ancestors = new Set<string>();
  for (const root of roots) {
    let current = root;
    while (!ancestors.has(current)) {
      ancestors.add(current);
      current = normalizedParentDirectory(current);
    }
  }
  return (candidate) => {
    let current = normalizeAbsolutePath(candidate);
    if (ancestors.has(current)) return true;
    while (!roots.has(current)) {
      const parent = normalizedParentDirectory(current);
      if (parent === current) return false;
      current = parent;
    }
    return true;
  };
}

function isWriting(directory: string, writer: ActiveWriter): boolean {
  const pid = readWriterProcess(directory, writer.token);
  if (pid === undefined) return false;
  return (
    writer.hostname !== hostname() ||
    isLocalPidAlive(process.platform === 'win32' ? pid : -pid)
  );
}

function isInUse(directory: string, writer: ActiveWriter): boolean {
  if (
    writer.hostname !== hostname() ||
    isLocalPidAlive(writer.pid) ||
    isWriting(directory, writer)
  )
    return true;
  removeWriterProcess(directory, writer.token);
  return false;
}

function busyError(
  resource: string,
  directory: string,
  writer: ActiveWriter,
): Error {
  const pid = readWriterProcess(directory, writer.token);
  const owner =
    pid === undefined
      ? `build PID ${writer.pid}`
      : process.platform === 'win32'
        ? `writer PID ${pid}`
        : `process group ${pid}`;
  return new Error(
    `A Checker writer is still using ${resource} (${owner}). Stop the previous build or watch and retry after its compiler exits.`,
  );
}

export function assertNoCheckerReaders(namespace: string): void {
  const directory = privateRuntimeDirectory(false);
  const key = physicalKey(namespace);
  for (const writer of readWriterState(directory).active) {
    if (writer.namespaces.includes(key) && isWriting(directory, writer))
      throw busyError(namespace, directory, writer);
  }
}

function normalizeScope(
  scope: ManagedCheckerWriterScope,
): ManagedCheckerWriterScope {
  return {
    outputRoot: physicalKey(scope.outputRoot),
    buildInfo:
      scope.buildInfo === undefined ? undefined : physicalKey(scope.buildInfo),
    producer: scope.producer,
    declarationVersion: scope.declarationVersion,
  };
}

export class CheckerOutputWriter {
  #claim?: {
    directory: string;
    token: string;
    outputs: ManagedCheckerWriterScope[];
  };
  #delivered = false;
  #dispatched = false;

  async reserve(
    scopes: readonly ManagedCheckerWriterScope[],
    namespaces: string[],
  ): Promise<ManagedCheckerWriterScope[]> {
    const outputs = scopes.map(normalizeScope);
    const paths = outputs.flatMap(scopePaths);
    const overlaps = createOverlapCheck(paths);
    const owner = createLeaseOwner();
    const reservation = await updateWriterState((state, directory) => {
      state.active = state.active.filter((writer) =>
        isInUse(directory, writer),
      );
      for (const writer of state.active) {
        const overlap = writer.paths.find(overlaps);
        if (overlap !== undefined) throw busyError(overlap, directory, writer);
      }
      const previous = new Map(
        state.completed.map((entry) => [entry.producer, entry]),
      );
      const refresh = outputs.filter((output) => {
        const prior = previous.get(output.producer);
        return (
          prior?.outputRoot !== output.outputRoot ||
          prior.declarationVersion !== output.declarationVersion
        );
      });
      state.completed = state.completed.filter(
        (entry) => !scopePaths(entry).some(overlaps),
      );
      state.active.push({
        ...owner,
        paths,
        namespaces: namespaces.map(physicalKey),
      });
      return { directory, refresh };
    });
    this.#claim = {
      directory: reservation.directory,
      token: owner.token,
      outputs,
    };
    return reservation.refresh;
  }

  get beforeDispatch(): ((pid: number) => void) | undefined {
    const claim = this.#claim;
    if (claim === undefined) return undefined;
    return (pid) => {
      if (this.#claim !== claim || this.#dispatched)
        throw new Error('Checker writer dispatch is no longer available.');
      this.#dispatched = true;
      registerWriterProcess(claim.directory, claim.token, pid);
    };
  }

  confirmDelivery(): void {
    this.#delivered = true;
  }

  async release(): Promise<void> {
    const claim = this.#claim;
    if (!claim) return;
    this.#claim = undefined;
    await updateWriterState((state, directory) => {
      const writer = state.active.find((entry) => entry.token === claim.token);
      if (writer === undefined)
        throw new Error('Checker writer lease disappeared.');
      if (isWriting(directory, writer))
        throw busyError(
          writer.paths[0] ?? writer.namespaces[0]!,
          directory,
          writer,
        );
      removeWriterProcess(directory, claim.token);
      state.active = state.active.filter((entry) => entry !== writer);
      if (this.#delivered)
        state.completed = [...state.completed, ...claim.outputs].slice(
          -MAX_COMPLETED_OUTPUTS,
        );
    });
  }
}

export async function withCheckerWriter<T>(
  action: (writer: CheckerOutputWriter) => Promise<T>,
): Promise<T> {
  const writer = new CheckerOutputWriter();
  try {
    return await action(writer);
  } finally {
    await writer.release();
  }
}
