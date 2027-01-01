import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { configFileStamp, readStampedConfig } from './config-file-stamp';
import { digestFile } from './file-digest';

export type AnalysisReadDescriptor =
  | { kind: 'directory' | 'directories' | 'realpath'; path: string }
  | { kind: 'staged-realpath'; path: string }
  | { kind: 'file'; path: string }
  | { kind: 'content'; path: string }
  | { kind: 'file-digest'; path: string }
  | { kind: 'source-digest'; path: string }
  | { kind: 'file-size'; path: string }
  | { kind: 'typescript-content'; path: string; reader?: 'physical' }
  | { kind: 'config-text'; path: string }
  | { kind: 'file-identity'; path: string }
  | { kind: 'file-binding'; path: string }
  | { kind: 'missing-child'; path: string }
  | {
      kind: 'ts-directory';
      arguments: [
        string,
        readonly string[] | null,
        readonly string[] | null,
        readonly string[] | null,
        number | null,
      ];
    }
  | {
      kind: 'glob';
      patterns: string[];
      options: {
        absolute: true;
        cwd: string;
        onlyDirectories?: boolean;
        onlyFiles?: boolean;
        expandDirectories?: boolean;
        dot?: boolean;
        followSymbolicLinks?: boolean;
        ignore: string[];
      };
      lexicalDirectories?: boolean;
    };

export interface AnalysisRead {
  /**
  This topology observation applies to every checker launch using the graph.
  */
  workspaceTopology?:
    | true
    | ((paths: ReadonlySet<string>) => AnalysisRead['read']);
  virtual?: true;
  /**
  A replayed probe with no descriptor that only qualifies the path.
  */
  pathOnly?: true;
  stagedFile?: true;
  descriptor?: AnalysisReadDescriptor;
  membership?: { mayChangeWith(file: string): boolean };
  replayReader?: object;
  configStamp?: string;
  path: string;
  key: string;
  value: unknown;
  read(): unknown | Promise<unknown>;
}
export type AnalysisReadObserver = (input: AnalysisRead) => void;
export type AnalysisReadBatchObserver = (
  source: object,
  emitToSelf: () => void,
) => void;

interface AnalysisReadStore {
  readonly invoke: AnalysisReadObserver;
  readonly observer: AnalysisReadObserver;
  readonly onPublishBatch: AnalysisReadBatchObserver | undefined;
  readonly parent: AnalysisReadStore | undefined;
}

// A tool can keep the async context of its first call for its whole lifetime.
// Detach the observers (including the parent chain) when their operation ends.
interface ReadScope {
  current: AnalysisReadStore | undefined;
}
const observations = new AsyncLocalStorage<ReadScope>();

async function settleReadScope<T>(scope: ReadScope, result: Promise<T>) {
  try {
    return await result;
  } finally {
    scope.current = undefined;
  }
}

function runReadScope<T>(current: AnalysisReadStore, operation: () => T): T {
  const scope: ReadScope = { current };
  try {
    const result = observations.run(scope, operation);
    if (result instanceof Promise) return settleReadScope(scope, result) as T;
    scope.current = undefined;
    return result;
  } catch (error) {
    scope.current = undefined;
    throw error;
  }
}

interface ReadDispatch {
  input: AnalysisRead;
  derived: Map<(input: AnalysisRead) => unknown, unknown>;
}
const dispatches: ReadDispatch[] = [];

export function withoutAnalysisReads<T>(operation: () => T): T {
  return observations.exit(operation);
}

export function hasActiveAnalysisReads(): boolean {
  return observations.getStore()?.current !== undefined;
}

/**
Scoped to a provider epoch; these callbacks are never persisted.
*/
export function withAnalysisReads<T>(
  observer: AnalysisReadObserver,
  operation: () => T,
  onPublishBatch?: AnalysisReadBatchObserver,
): T {
  return runReadScope(
    {
      invoke: observer,
      observer,
      onPublishBatch,
      parent: undefined,
    },
    operation,
  );
}

/**
Record a context's own subscriptions without hiding the enclosing transaction.
*/
export function withAdditionalAnalysisReads<T>(
  observer: AnalysisReadObserver,
  operation: () => T,
  onPublishBatch?: AnalysisReadBatchObserver,
): T {
  const parent = observations.getStore()?.current;
  const invoke: AnalysisReadObserver =
    parent === undefined
      ? observer
      : (input) => {
          parent.invoke(input);
          observer(input);
        };
  return runReadScope(
    {
      invoke,
      observer,
      onPublishBatch,
      parent,
    },
    operation,
  );
}

export function dispatchAnalysisReadTo<T>(
  observer: AnalysisReadObserver,
  input: AnalysisRead,
  validated?: { derive: (input: AnalysisRead) => T; value: T },
): void {
  const derived = new Map<(input: AnalysisRead) => unknown, unknown>();
  if (validated !== undefined) derived.set(validated.derive, validated.value);
  dispatches.push({ input, derived });
  try {
    observer(input);
  } finally {
    dispatches.pop();
  }
}

export function observeAnalysisRead<T>(
  input: AnalysisRead,
  validated?: { derive: (input: AnalysisRead) => T; value: T },
): void {
  const store = observations.getStore()?.current;
  if (store === undefined) return;
  dispatchAnalysisReadTo(store.invoke, input, validated);
}

export function publishAnalysisReadBatch(
  source: object,
  emitToObserver: (observer: AnalysisReadObserver) => void,
): void {
  const leaf = observations.getStore()?.current;
  if (leaf === undefined) return;
  const chain: AnalysisReadStore[] = [];
  for (
    let node: AnalysisReadStore | undefined = leaf;
    node !== undefined;
    node = node.parent
  ) {
    chain.push(node);
  }
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const node = chain[index]!;
    if (node.onPublishBatch === undefined) {
      emitToObserver(node.observer);
    } else {
      node.onPublishBatch(source, () => {
        emitToObserver(node.observer);
      });
    }
  }
}

/**
 * Read-only subscribers share derivations of one synchronous notification.
 * Neither the caller's object nor an asynchronous continuation extends it.
 */
export function deriveAnalysisRead<T>(
  input: AnalysisRead,
  derive: (input: AnalysisRead) => T,
): T {
  const currentDispatch = dispatches.at(-1);
  if (currentDispatch?.input !== input) return derive(input);
  const values = currentDispatch.derived;
  if (!values.has(derive)) values.set(derive, derive(input));
  return values.get(derive) as T;
}

export function readAnalysisInput<T>(
  path: string,
  read: () => T,
  purpose:
    | 'content'
    | 'file'
    | 'file-size'
    | 'source-digest'
    | 'directory'
    | 'directories'
    | 'realpath'
    | 'staged-realpath'
    | 'typescript-content'
    | 'file-binding'
    | 'file-identity' = 'content',
): T {
  const value = read();
  observeAnalysisRead({
    path,
    descriptor: { kind: purpose, path },
    key: JSON.stringify([purpose, path]),
    value,
    read,
  });
  return value;
}

export function readAnalysisFileDigest(
  path: string,
  bytes?: Buffer,
  stamped?: string,
): string {
  const read = () => digestFile(path).hash;
  const shouldObserve = observations.getStore()?.current !== undefined;
  const before =
    shouldObserve && bytes === undefined ? configFileStamp(path) : undefined;
  const value =
    bytes === undefined
      ? read()
      : createHash('sha256').update(bytes).digest('hex');
  const configStamp =
    bytes === undefined
      ? before !== undefined && before === configFileStamp(path)
        ? before
        : undefined
      : stamped;
  observeAnalysisRead({
    path,
    descriptor: { kind: 'file-digest', path },
    key: JSON.stringify(['file-digest', path]),
    configStamp,
    value,
    read,
  });
  return value;
}

export function readStampedContentInput(
  path: string,
  read: () => string,
): string {
  if (observations.getStore()?.current === undefined) return read();
  const { value, configStamp } = readStampedConfig(
    path,
    read,
    configFileStamp(path),
  );
  observeAnalysisRead({
    key: JSON.stringify(['content', path]),
    path,
    descriptor: { kind: 'content', path },
    configStamp,
    value,
    read,
  });
  return value;
}

// Associate a physical config read with metadata from both sides of the read.
export function readTypeScriptConfigInput(
  path: string,
  read: () => string | undefined,
): string | undefined {
  if (observations.getStore()?.current === undefined) return read();
  const { value, configStamp } = readStampedConfig(
    path,
    read,
    configFileStamp(path),
  );
  observeAnalysisRead({
    key: JSON.stringify(['config-text', path]),
    path,
    descriptor: { kind: 'config-text', path },
    configStamp,
    value,
    read,
  });
  return value;
}

export function readTypeScriptContentInput(
  path: string,
  system: { readFile(path: string): string | undefined },
  isPhysical = false,
  canStamp: boolean = isPhysical,
): string | undefined {
  if (observations.getStore()?.current === undefined)
    return system.readFile(path);
  const read = () => system.readFile(path);
  const { value, configStamp } = canStamp
    ? readStampedConfig(path, read, configFileStamp(path))
    : { value: read(), configStamp: undefined };
  observeAnalysisRead({
    key: JSON.stringify(['typescript-content', path]),
    path,
    descriptor: { kind: 'typescript-content', path },
    configStamp,
    ...(!isPhysical && { replayReader: system }),
    value,
    read,
  });
  return value;
}

export function typeScriptDirectoryDescriptor(
  arguments_: readonly [
    string,
    (readonly string[] | undefined)?,
    (readonly string[] | undefined)?,
    (readonly string[] | undefined)?,
    number?,
  ],
): Extract<AnalysisReadDescriptor, { kind: 'ts-directory' }> {
  const root = arguments_[0];
  const optional = [
    arguments_[1],
    arguments_[2],
    arguments_[3],
    arguments_[4],
  ].map((value) => value ?? null);
  return {
    kind: 'ts-directory',
    arguments: [root, ...optional] as Extract<
      AnalysisReadDescriptor,
      { kind: 'ts-directory' }
    >['arguments'],
  };
}
