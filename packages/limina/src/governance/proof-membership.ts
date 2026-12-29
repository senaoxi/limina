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

// Update a private draft. The previous state can still be in use by an
// overlapping reader and must remain valid if this attempt is cancelled.
function updateCounts(
  projects: readonly DirectProjectMembers[],
  previous?: ProofMembership,
) {
  let draft: Record<string, number> | undefined;
  const changed = new Set<string>();
  const next: Record<string, MembershipRow> = {};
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
  const prior = Object.entries(previous?.projects ?? {});
  for (const [config, old] of prior)
    if (!Object.hasOwn(next, config)) adjust(old, -1);
  return { counts: draft ?? previous?.counts ?? {}, projects: next, changed };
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
  const old = new Set(previous?.required);
  const gaps = new Set(previous?.gaps);
  let compared = 0;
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
  const missing = [...gaps].sort(compareCodeUnits);
  const ancestors = Object.values(state.projects)
    .flatMap((row) => (row.ancestor ? [row.ancestor] : []))
    .sort((a, b) => compareCodeUnits(a.configPath, b.configPath));
  const result: ProofInputs = {
    membership: {
      history,
      counts: state.counts,
      projects: state.projects,
      required: [...expected],
      gaps: missing,
    },
    changes: {
      compared,
      removed: old.size,
      configs: projects.filter(
        (p) =>
          state.projects[p.configPath] !== previous?.projects[p.configPath],
      ).length,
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
        removedFiles: old.size,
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
      removedFiles: old.size,
    });
  }
  return result;
}
