import { compareCodeUnits } from '#utils/collections';
import {
  createExplicitMutationAuthority,
  type MutationAuthority,
  type MutationBoundaryTarget,
} from '#utils/mutation-boundary';
import {
  fileIdentityKey,
  readRegularFileState,
  readRegularFileStateIfPresent,
} from './state';
import type {
  OutputDeclarationCopyPlanEntry,
  OutputDeclarationCopyProblem,
  PreparedDeclarationCollection,
  PreparedDeclarationEntry,
  RegularFileState,
} from './types';

interface PrepareState {
  addedDirectoryTargets: Map<string, Set<MutationAuthority>>;
  authoritiesByOutDir: Map<string, Promise<MutationAuthority>>;
  boundaryTargets: MutationBoundaryTarget[];
  preparedByTarget: Map<string, PreparedDeclarationEntry>;
  problems: OutputDeclarationCopyProblem[];
}

const outputIoConcurrency = 16;

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  if (items.length === 1) return [await worker(items[0]!, 0)];
  const results = Array.from<R>({ length: items.length });
  const concurrency = Math.max(1, Math.min(limit, items.length));
  let nextIndex = 0;
  let failure: { error: unknown; index: number } | undefined;
  const recordFailure = (error: unknown, index: number) => {
    if (failure === undefined || index < failure.index) {
      failure = { error, index };
    }
  };

  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      if (failure !== undefined) return;
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = await worker(items[index]!, index);
      } catch (error) {
        recordFailure(error, index);
        return;
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, runWorker));
  if (failure !== undefined) throw failure.error;
  return results;
}

async function resolveEntryAuthority(options: {
  authoritiesByOutDir: Map<string, Promise<MutationAuthority>>;
  entry: OutputDeclarationCopyPlanEntry;
  projectRootDir: string;
  requireAuthenticatedAuthorities: boolean;
}): Promise<MutationAuthority> {
  if (options.entry.authority !== undefined) return options.entry.authority;
  if (options.requireAuthenticatedAuthorities) {
    throw new Error(
      `Missing validated declaration output authority for ${options.entry.outDir}.`,
    );
  }
  const existing = options.authoritiesByOutDir.get(options.entry.outDir);
  if (existing !== undefined) return existing;
  const pending = createExplicitMutationAuthority({
    logicalMutationRoot: options.entry.outDir,
    scope: 'directory',
    trustedBasePath: options.projectRootDir,
  });
  options.authoritiesByOutDir.set(options.entry.outDir, pending);
  return pending;
}

function createConflictProblem(
  entry: OutputDeclarationCopyPlanEntry,
): OutputDeclarationCopyProblem {
  return {
    filePath: entry.sourcePath,
    outDir: entry.outDir,
    reason: 'target-conflict',
    rootDir: entry.rootDir,
    severity: 'error',
    targetPath: entry.targetPath,
  };
}

function addBoundaryTargets(
  state: PrepareState,
  entry: OutputDeclarationCopyPlanEntry,
  authority: MutationAuthority,
): void {
  let seenAuthorities = state.addedDirectoryTargets.get(entry.outDir);
  if (seenAuthorities === undefined) {
    seenAuthorities = new Set();
    state.addedDirectoryTargets.set(entry.outDir, seenAuthorities);
  }
  if (!seenAuthorities.has(authority)) {
    seenAuthorities.add(authority);
    state.boundaryTargets.push({
      authority,
      kind: 'directory',
      path: entry.outDir,
      recursive: true,
    });
  }
  state.boundaryTargets.push({
    authority,
    kind: 'file',
    path: entry.targetPath,
  });
}

function hasContentConflict(
  sourceState: RegularFileState,
  targetState: RegularFileState,
): boolean {
  return !sourceState.content.equals(targetState.content);
}

function createPreparedEntry(options: {
  authority: MutationAuthority;
  entry: OutputDeclarationCopyPlanEntry;
  sourceState: RegularFileState;
  targetState: RegularFileState | undefined;
}): PreparedDeclarationEntry {
  if (options.targetState === undefined) {
    return {
      authority: options.authority,
      entry: options.entry,
      sourceState: options.sourceState,
    };
  }
  return {
    authority: options.authority,
    entry: options.entry,
    sourceState: options.sourceState,
    targetState: options.targetState,
  };
}

function handleDuplicate(options: {
  duplicate: PreparedDeclarationEntry;
  entry: OutputDeclarationCopyPlanEntry;
  sourceState: RegularFileState;
  state: PrepareState;
}): void {
  if (hasContentConflict(options.sourceState, options.duplicate.sourceState)) {
    options.state.problems.push(createConflictProblem(options.entry));
  }
}

function addTargetConflictIfNeeded(options: {
  entry: OutputDeclarationCopyPlanEntry;
  sourceState: RegularFileState;
  state: PrepareState;
  targetState: RegularFileState | undefined;
}): void {
  if (
    options.targetState === undefined ||
    !hasContentConflict(options.sourceState, options.targetState)
  )
    return;
  options.state.problems.push(createConflictProblem(options.entry));
}

function recordPreparedEntry(options: {
  authority: MutationAuthority;
  entry: OutputDeclarationCopyPlanEntry;
  sourceState: RegularFileState;
  state: PrepareState;
  targetStateByPath: ReadonlyMap<string, RegularFileState | undefined>;
}): void {
  addBoundaryTargets(options.state, options.entry, options.authority);
  const duplicate = options.state.preparedByTarget.get(
    options.entry.targetPath,
  );
  if (duplicate !== undefined) {
    handleDuplicate({
      duplicate,
      entry: options.entry,
      sourceState: options.sourceState,
      state: options.state,
    });
    return;
  }
  const targetState = options.targetStateByPath.get(options.entry.targetPath);
  addTargetConflictIfNeeded({
    entry: options.entry,
    sourceState: options.sourceState,
    state: options.state,
    targetState,
  });
  options.state.preparedByTarget.set(
    options.entry.targetPath,
    createPreparedEntry({
      authority: options.authority,
      entry: options.entry,
      sourceState: options.sourceState,
      targetState,
    }),
  );
}

function comparePreparedEntries(
  left: PreparedDeclarationEntry,
  right: PreparedDeclarationEntry,
): number {
  return compareCodeUnits(left.entry.targetPath, right.entry.targetPath);
}

export async function prepareDeclarationEntries(options: {
  entries: readonly OutputDeclarationCopyPlanEntry[];
  projectRootDir: string;
  requireAuthenticatedAuthorities: boolean;
}): Promise<PreparedDeclarationCollection> {
  const state: PrepareState = {
    addedDirectoryTargets: new Map(),
    authoritiesByOutDir: new Map(),
    boundaryTargets: [],
    preparedByTarget: new Map(),
    problems: [],
  };
  const authorities = await mapBounded(
    options.entries,
    outputIoConcurrency,
    (entry) =>
      resolveEntryAuthority({
        authoritiesByOutDir: state.authoritiesByOutDir,
        entry,
        projectRootDir: options.projectRootDir,
        requireAuthenticatedAuthorities:
          options.requireAuthenticatedAuthorities,
      }),
  );
  const uniqueTargetPaths = [
    ...new Set(options.entries.map((entry) => entry.targetPath)),
  ];
  const [sourceStates, targetStates] = await Promise.all([
    mapBounded(options.entries, outputIoConcurrency, (entry) =>
      readRegularFileState(entry.sourcePath),
    ),
    mapBounded(uniqueTargetPaths, outputIoConcurrency, (targetPath) =>
      readRegularFileStateIfPresent(targetPath),
    ),
  ]);
  const targetStateByPath = new Map<string, RegularFileState | undefined>(
    uniqueTargetPaths.map((targetPath, index) => [
      targetPath,
      targetStates[index],
    ]),
  );
  for (const [index, entry] of options.entries.entries()) {
    recordPreparedEntry({
      authority: authorities[index]!,
      entry,
      sourceState: sourceStates[index]!,
      state,
      targetStateByPath,
    });
  }
  return {
    boundaryTargets: state.boundaryTargets,
    entries: state.preparedByTarget
      .values()
      .toArray()
      .sort(comparePreparedEntries),
    problems: state.problems,
  };
}

function assertSameIdentity(options: {
  current: RegularFileState;
  expected: RegularFileState;
  message: string;
}): void {
  if (fileIdentityKey(options.current) !== fileIdentityKey(options.expected)) {
    throw new Error(options.message);
  }
}

function assertUnexpectedTargetAbsent(
  currentTarget: RegularFileState | undefined,
  prepared: PreparedDeclarationEntry,
): void {
  if (currentTarget === undefined) return;
  throw new Error(
    `Missing declaration target appeared after preflight: ${prepared.entry.targetPath}.`,
  );
}

function assertExpectedTargetCurrent(options: {
  currentTarget: RegularFileState | undefined;
  expectedTarget: RegularFileState;
  prepared: PreparedDeclarationEntry;
}): void {
  if (options.currentTarget === undefined) {
    throw new Error(
      `Identical declaration target drifted after preflight: ${options.prepared.entry.targetPath}.`,
    );
  }
  assertSameIdentity({
    current: options.currentTarget,
    expected: options.expectedTarget,
    message: `Identical declaration target drifted after preflight: ${options.prepared.entry.targetPath}.`,
  });
}

function assertPreparedTargetCurrent(options: {
  currentTarget: RegularFileState | undefined;
  prepared: PreparedDeclarationEntry;
}): void {
  const expectedTarget = options.prepared.targetState;
  if (expectedTarget === undefined) {
    assertUnexpectedTargetAbsent(options.currentTarget, options.prepared);
    return;
  }
  assertExpectedTargetCurrent({ ...options, expectedTarget });
}

async function assertPreparedEntryCurrent(
  prepared: PreparedDeclarationEntry,
): Promise<void> {
  const [currentSource, currentTarget] = await Promise.all([
    readRegularFileState(prepared.entry.sourcePath),
    readRegularFileStateIfPresent(prepared.entry.targetPath),
  ]);
  assertSameIdentity({
    current: currentSource,
    expected: prepared.sourceState,
    message: `Declaration source drifted after transaction preflight: ${prepared.entry.sourcePath}.`,
  });
  assertPreparedTargetCurrent({
    currentTarget,
    prepared,
  });
}

export async function assertPreparedEntriesCurrent(
  entries: readonly PreparedDeclarationEntry[],
): Promise<void> {
  await mapBounded(entries, outputIoConcurrency, (prepared) =>
    assertPreparedEntryCurrent(prepared),
  );
}
