import type { ResolvedLiminaInputs } from 'limina/internal/config/runner';
import {
  type InputTopologyResult,
  readAutoInputEntries,
} from 'limina/internal/core/build-graph/input-topology';
import { stat } from 'node:fs/promises';
import path from 'pathe';
import { escapePath } from 'tinyglobby';
import type { MigrationEntries } from './inventory';
import { createMembershipState, reachableSources } from './membership';
import type { MigrationPlanningState } from './planning-state';

export interface AutoExclusion {
  file: string;
  pattern: string;
  reason: string;
}

export function rejectIsolation(
  state: MigrationPlanningState,
  reason: string,
): [] {
  state.incomplete = true;
  for (const [configPath, message] of state.failedInputs)
    state.records.push({
      configPath,
      kind: 'isolation-blocked',
      message: `${reason} Original input failure: ${message}`,
    });
  return [];
}

// Keep the original edges of each affected component. Migration may still
// normalize independent projects, but removing an edge cannot make a broken
// member eligible for automatic entry exclusion.
function protectReferrers(state: MigrationPlanningState): void {
  const pending = state.failedInputs.keys().toArray();
  const seen = new Set(pending);
  while (pending.length > 0) {
    const target = pending.pop()!;
    const parents = state.referencedBy.get(target) ?? [];
    for (const parent of parents) {
      if (seen.has(parent)) continue;
      seen.add(parent);
      pending.push(parent);
      state.blockedTargets.add(parent);
      state.objects.delete(parent);
      state.records.push({
        kind: 'normalization-blocked',
        configPath: parent,
        message: `Preserved the declaration referring to ${target}.`,
      });
    }
  }
}

function excludedView(
  config: ResolvedLiminaInputs,
  exclusions: readonly AutoExclusion[],
): ResolvedLiminaInputs {
  const checkers = config.regions?.checkers;
  const auto = checkers?.auto;
  const exclude = [
    ...(auto?.exclude ?? []),
    ...exclusions.map(({ pattern }) => pattern),
  ];
  return {
    ...config,
    regions: {
      ...config.regions,
      checkers: { ...checkers, auto: { ...auto, exclude } },
    },
  };
}

async function physicalIdentity(file: string): Promise<string | undefined> {
  try {
    const info = await stat(file, { bigint: true });
    if (info.isFile() && info.ino !== 0n) return `${info.dev}:${info.ino}`;
  } catch {
    // An unverified identity cannot justify a permanent exclusion.
  }
  return undefined;
}

export async function protectReferencedAliases(
  state: MigrationPlanningState,
  unlisted: readonly string[],
): Promise<void> {
  if (unlisted.length === 0) return;
  const failures = new Map<string, string>();
  for (const file of state.failedInputs.keys()) {
    const identity = await physicalIdentity(file);
    if (identity) failures.set(identity, file);
  }
  for (const file of unlisted) {
    const identity = await physicalIdentity(file);
    const failure = identity && failures.get(identity);
    if (!failure) continue;
    const parents = state.referencedBy.get(failure) ?? new Set<string>();
    for (const parent of state.referencedBy.get(file)!) parents.add(parent);
    state.referencedBy.set(failure, parents);
  }
}

export async function isolationConflict(
  excluded: readonly string[],
  retained: Iterable<string>,
): Promise<string | undefined> {
  if (excluded.length === 0) return undefined;
  const identities = new Map<string, string>();
  for (const file of excluded) {
    const identity = await physicalIdentity(file);
    if (!identity) return `Cannot verify the physical file at ${file}.`;
    const other = identities.get(identity);
    if (other) return `Entry aliases share a physical file: ${other}, ${file}.`;
    identities.set(identity, file);
  }
  for (const file of retained) {
    const identity = await physicalIdentity(file);
    if (!identity) return `Cannot verify the physical file at ${file}.`;
    const excludedPath = identities.get(identity);
    if (excludedPath)
      return `Excluded config ${excludedPath} is still reachable as ${file}.`;
  }
  return undefined;
}

function ineligibleEntry(
  state: MigrationPlanningState,
  entries: MigrationEntries,
): string | undefined {
  const automatic = new Set(entries.automatic);
  for (const file of state.failedInputs.keys()) {
    if (entries.named.has(file)) return `A named Checker selects ${file}.`;
    if (state.referencedBy.has(file))
      return `Another config references ${file}.`;
    if (!automatic.has(file))
      return `The file is not an automatic entry: ${file}.`;
  }
  return undefined;
}

function exactEntryPattern(rootDirectory: string, file: string): string {
  const escaped = escapePath(path.relative(rootDirectory, file));
  // A leading glob escape looks like a rooted Windows path to the public schema.
  return escaped.startsWith('\\') || escaped.startsWith(' ')
    ? `./${escaped}`
    : escaped;
}

export async function planIsolation(
  state: MigrationPlanningState,
  entries: MigrationEntries,
): Promise<AutoExclusion[]> {
  if (state.failedInputs.size === 0) return [];
  protectReferrers(state);
  const unsafe = ineligibleEntry(state, entries);
  if (unsafe) return rejectIsolation(state, unsafe);
  const conflict = await isolationConflict(
    state.failedInputs.keys().toArray(),
    state.paths.filter((file) => !state.failedInputs.has(file)),
  );
  if (conflict) return rejectIsolation(state, conflict);

  const exclusions = [...state.failedInputs].map(([file, reason]) => ({
    file,
    reason,
    pattern: exactEntryPattern(state.config.rootDir, file),
  }));
  const candidate = excludedView(state.config, exclusions);
  const after = new Set(
    await readAutoInputEntries(
      candidate,
      entries.owners.keys().toArray(),
      (file) => entries.owners.get(file),
    ),
  );
  for (const file of entries.automatic) {
    const shouldRemain = !state.failedInputs.has(file);
    if (after.has(file) !== shouldRemain)
      return rejectIsolation(
        state,
        `The proposed auto.exclude rules do not isolate exactly the failed entries. Check existing patterns for ${file}.`,
      );
  }
  state.candidateConfig = candidate;
  return exclusions;
}

export function isolationProblem(
  state: MigrationPlanningState,
  entries: MigrationEntries,
  topology: InputTopologyResult,
  splitSolutions: ReadonlySet<string>,
): string | undefined {
  if (state.incomplete || !topology.complete || topology.sources.length === 0)
    return 'Cannot establish a complete input topology with at least one governed source.';
  const admitted = new Set([
    ...topology.entries,
    ...topology.sources,
    ...topology.solutions,
  ]);
  for (const file of state.failedInputs.keys())
    if (admitted.has(file))
      return `The failed config is still reachable: ${file}.`;
  const membership = createMembershipState({
    rootDir: state.config.rootDir,
    targets: state.targets,
    objects: state.objects,
    records: [],
    splitSolutions,
  });
  const retained = new Set(topology.entries);
  const original = new Set([...entries.automatic, ...entries.named.keys()]);
  for (const entry of original) {
    if (state.failedInputs.has(entry)) continue;
    if (!retained.has(entry)) return `Missing healthy entry: ${entry}.`;
    const sources = membership.sources.has(entry)
      ? [entry]
      : reachableSources(membership, entry);
    const actual = new Set(topology.reachableSources[entry]);
    for (const source of sources)
      if (!actual.has(source))
        return `Missing healthy membership: ${entry} -> ${source}.`;
  }
  return undefined;
}
