import type { DirectProjectMembers } from '#core/build-graph/runner';
import { compareCodeUnits } from '#utils/collections';
import { isPathInsideDirectory } from '#utils/path';
import path from 'pathe';
import { currentDaemonGovernanceCollector } from '../application/analysis/daemon-governance-profile';
import { currentIncrementalTrace } from '../application/analysis/incremental-trace';
import type { SourceConfigHistory } from '../core/analysis-cache/contracts';
import type { AncestorInput, CoverageGap, ProofInputs } from './proof-inputs';

interface MembershipRow {
  readonly checker: string;
  readonly files: readonly string[];
  readonly entries: readonly string[];
  readonly ancestor?: AncestorInput;
}

export interface ProofMembership {
  readonly history?: SourceConfigHistory;
  readonly counts: Readonly<Record<string, number>>;
  readonly projects: Readonly<Record<string, MembershipRow>>;
  readonly required: readonly string[];
  readonly gaps: readonly string[];
}

function ancestorInput(project: DirectProjectMembers): AncestorInput {
  const first = project.files[0]!;
  let commonDirectory = path.dirname(first);
  let last = first;
  for (const file of project.files) {
    if (isPathInsideDirectory(file, commonDirectory)) continue;
    last = file;
    while (!isPathInsideDirectory(file, commonDirectory)) {
      const parent = path.dirname(commonDirectory);
      if (parent === commonDirectory)
        throw new Error(
          `Source Config has no common filesystem root: ${project.configPath}`,
        );
      commonDirectory = parent;
    }
  }
  return {
    configPath: project.configPath,
    commonDirectory,
    entries: project.entries,
    witnesses: last === first ? [first] : [first, last],
  };
}

function hasSameItems(a: readonly string[], b: readonly string[]): boolean {
  return (
    a === b ||
    (a.length === b.length && a.every((item, index) => item === b[index]))
  );
}

function isSameOrderedSet(
  items: readonly string[],
  set: ReadonlySet<string>,
): boolean {
  let index = 0;
  for (const item of set) {
    if (items[index++] !== item) return false;
  }
  return index === items.length;
}

// Update a private draft. The previous state can still be in use by an
// overlapping reader and must remain valid if this attempt is cancelled.
function updateCounts(
  projects: readonly DirectProjectMembers[],
  previous?: ProofMembership,
) {
  let draft: Record<string, number> | undefined;
  const changed = new Set<string>();
  const next: Record<string, MembershipRow> = {};
  let changedConfigs = 0;
  let removedConfigs = 0;
  function adjust(row: MembershipRow, delta: 1 | -1) {
    if (row.entries.length === 0) return;
    draft ??= { ...previous?.counts };
    for (const file of row.files) {
      const count = (draft[file] ?? 0) + delta;
      if (count === 0) delete draft[file];
      else draft[file] = count;
      changed.add(file);
    }
  }
  for (const project of projects) {
    const { configPath, entries, checker, files } = project;
    const old = previous?.projects[configPath];
    const same = old && hasSameItems(old.files, files);
    if (same && old.checker === checker && hasSameItems(old.entries, entries)) {
      next[configPath] = old;
      continue;
    }
    changedConfigs++;
    const ancestor =
      files.length === 0
        ? undefined
        : same && old.ancestor
          ? { ...old.ancestor, entries }
          : ancestorInput(project);
    const row = { checker, entries, files, ancestor };
    next[configPath] = row;
    if (same) {
      const hasPreviousEntry = old.entries.length > 0;
      const hasEntry = entries.length > 0;
      if (hasPreviousEntry === hasEntry) continue;
    }
    if (old) adjust(old, -1);
    adjust(row, 1);
  }
  if (previous !== undefined) {
    for (const [config, old] of Object.entries(previous.projects)) {
      if (Object.hasOwn(next, config)) continue;
      removedConfigs++;
      adjust(old, -1);
    }
  }
  const counts = draft ?? previous?.counts ?? {};
  const areProjectsUnchanged =
    previous !== undefined && changedConfigs === 0 && removedConfigs === 0;
  return {
    counts,
    projects: areProjectsUnchanged ? previous.projects : next,
    changed,
    changedConfigs,
    areProjectsUnchanged,
  };
}

export function projectProofMembership(
  expected: ReadonlySet<string>,
  projects: readonly DirectProjectMembers[],
  describe: (file: string) => CoverageGap,
  previous?: ProofMembership,
  history?: SourceConfigHistory,
): ProofInputs {
  const trace = currentIncrementalTrace();
  const collector = currentDaemonGovernanceCollector();
  const started = trace?.now();
  const startUs = collector?.now();
  const state = updateCounts(projects, previous);
  let compared = 0;
  let removed = 0;
  let missing: readonly string[];
  let required: readonly string[];
  if (
    previous !== undefined &&
    state.changed.size === 0 &&
    previous.required.length === expected.size &&
    isSameOrderedSet(previous.required, expected)
  ) {
    missing = previous.gaps;
    required = previous.required;
  } else {
    const old = new Set(previous?.required);
    const gaps = new Set(previous?.gaps);
    for (const file of expected) {
      const count = state.counts[file];
      if (
        old.delete(file) &&
        (!state.changed.has(file) ||
          (count === undefined) === (previous?.counts[file] === undefined))
      )
        continue;
      compared++;
      if (count === undefined) gaps.add(file);
      else gaps.delete(file);
    }
    for (const file of old) gaps.delete(file);
    removed = old.size;
    missing =
      previous !== undefined && compared === 0 && removed === 0
        ? previous.gaps
        : [...gaps].sort(compareCodeUnits);
    required =
      previous !== undefined &&
      compared === 0 &&
      removed === 0 &&
      previous.required.length === expected.size &&
      isSameOrderedSet(previous.required, expected)
        ? previous.required
        : [...expected];
  }
  const membership: ProofMembership =
    previous !== undefined &&
    state.areProjectsUnchanged &&
    state.counts === previous.counts &&
    required === previous.required &&
    missing === previous.gaps &&
    previous.history === history
      ? previous
      : {
          history,
          counts: state.counts,
          projects: state.projects,
          required,
          gaps: missing,
        };
  const ancestors = Object.values(state.projects)
    .flatMap((row) => (row.ancestor ? [row.ancestor] : []))
    .sort((a, b) => compareCodeUnits(a.configPath, b.configPath));
  const result: ProofInputs = {
    membership,
    changes: {
      compared,
      removed,
      configs: state.changedConfigs,
    },
    coverage: { files: expected.size, gaps: missing.map(describe) },
    ancestors,
  };
  if (trace || collector) {
    const isUnchanged = (config: string) =>
      state.projects[config] === previous?.projects[config];
    const configs = Object.keys(state.projects);
    const updatedConfigs = configs.filter((config) => !isUnchanged(config));
    const removedConfigs = Object.keys(previous?.projects ?? {}).filter(
      (config) => !Object.hasOwn(state.projects, config),
    );
    const reusedConfigs = configs.filter(isUnchanged);
    if (collector !== undefined && startUs !== undefined) {
      collector.recordProofMembership({
        durationUs: Math.max(0, collector.now() - startUs),
        updated: updatedConfigs,
        reusedConfigs,
        reusedCount: reusedConfigs.length,
        removed: removedConfigs,
        comparedFiles: compared,
        removedFiles: removed,
      });
    }
    trace?.emit({
      kind: 'proof-membership',
      durationUs: trace.elapsed(started),
      previous: previous !== undefined,
      updated: trace.paths(updatedConfigs),
      removed: trace.paths(removedConfigs),
      reused: trace.paths(reusedConfigs),
      changed: trace.paths(state.changed, 4096),
      compared,
      removedFiles: removed,
    });
  }
  return result;
}
