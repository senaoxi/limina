import type {
  NativeFileIdentity,
  SourceConfigCoverageIndex,
  SourceConfigEnumeration,
} from './native-coverage';
import { isPublishedNativeData } from './native-evidence-freeze';

type FileKey = (file: string) => string;

interface SelectedConfig {
  readonly position: number;
  readonly enumeration: SourceConfigEnumeration | undefined;
  readonly gaps: readonly string[];
}

interface Candidate {
  readonly config: SelectedConfig;
  readonly matches: NativeFileIdentity[];
}

interface ConfigSelection {
  readonly configurations: readonly SelectedConfig[];
  readonly universeGaps: readonly string[];
}

interface CoverageCandidates {
  readonly universeGaps: readonly string[];
  readonly candidates: Iterable<Candidate>;
}

const publishedMembers = new WeakMap<
  SourceConfigCoverageIndex,
  CoverageMembers
>();

export function hasVerifiedIdentity(
  file: NativeFileIdentity,
  version: string,
): boolean {
  return (
    file.physical.state === 'verified' && file.physical.inputVersion === version
  );
}

/**
A derived view of privately published coverage, never file authority.
*/
export function coverageCandidates(
  index: SourceConfigCoverageIndex,
  target: NativeFileIdentity,
  fileKey: FileKey,
): CoverageCandidates {
  if (!isPublishedNativeData(index)) {
    const { configurations, universeGaps } = selectConfigurations(index);
    return {
      universeGaps,
      candidates: scanCandidates(configurations, target, fileKey),
    };
  }
  let view = publishedMembers.get(index);
  if (view === undefined) {
    view = new CoverageMembers(index);
    publishedMembers.set(index, view);
  }
  return {
    universeGaps: view.universeGaps,
    candidates: view.candidates(target, fileKey),
  };
}

class CoverageMembers {
  readonly #compilerMembers = new WeakMap<FileKey, Map<string, Candidate[]>>();
  readonly #configurations: readonly SelectedConfig[];
  readonly #gapCandidates: readonly Candidate[];
  readonly universeGaps: readonly string[];

  constructor(index: SourceConfigCoverageIndex) {
    const { universeGaps, configurations } = selectConfigurations(index);
    this.universeGaps = universeGaps;
    this.#configurations = configurations;
    this.#gapCandidates = configurations
      .filter(
        ({ enumeration, gaps }) =>
          gaps.length > 0 || enumeration?.state === 'failed',
      )
      .map((config) => ({ config, matches: [] }));
  }

  candidates(
    target: NativeFileIdentity,
    fileKey: FileKey,
  ): Iterable<Candidate> {
    if (target.physical.state !== 'verified') return this.#gapCandidates;
    let members = this.#compilerMembers.get(fileKey);
    if (members === undefined) {
      members = indexCompilerMembers(this.#configurations, fileKey);
      this.#compilerMembers.set(fileKey, members);
    }
    const matches = members.get(fileKey(target.lexicalPath));
    if (matches === undefined) return this.#gapCandidates;
    return this.#gapCandidates.length === 0
      ? matches
      : mergeCandidates(this.#gapCandidates, matches);
  }
}

function selectConfigurations(
  index: SourceConfigCoverageIndex,
): ConfigSelection {
  const isCurrent = index.universe.inputVersion === index.inputVersion;
  const ids = new Set(index.universe.sourceConfigIds);
  const observed = new Map<string, SourceConfigEnumeration | null>();
  if (isCurrent && ids.size > 0) {
    for (const config of index.configurations) {
      if (config === undefined || config.inputVersion !== index.inputVersion)
        continue;
      const id = config.configId;
      if (ids.has(id)) observed.set(id, observed.has(id) ? null : config);
    }
  }
  const universeGaps: string[] = [];
  if (!isCurrent) universeGaps.push('universe-input-drift');
  else if (index.universe.discovery !== 'closed')
    universeGaps.push('discovery-open');
  if (ids.size !== index.universe.sourceConfigIds.length)
    universeGaps.push('duplicate-universe-member');
  const configurations = ids
    .values()
    .map((id, position) => {
      const enumeration = observed.get(id) ?? undefined;
      return {
        position,
        enumeration,
        gaps: configGaps(id, enumeration, index.inputVersion),
      };
    })
    .toArray();
  return { universeGaps, configurations };
}

function configGaps(
  id: string,
  enumeration: SourceConfigEnumeration | undefined,
  version: string,
): string[] {
  if (enumeration === undefined) return [`config-unavailable:${id}`];
  if (enumeration.state === 'failed') return [];
  const gaps: string[] = [];
  if (
    enumeration.members.some((member) => !hasVerifiedIdentity(member, version))
  )
    gaps.push('member-identity-unavailable');
  if (!enumeration.complete) gaps.push('member-enumeration-open');
  return gaps;
}

function indexCompilerMembers(
  configurations: readonly SelectedConfig[],
  fileKey: FileKey,
) {
  const index = new Map<string, Candidate[]>();
  for (const config of configurations) {
    if (config.enumeration?.state !== 'enumerated') continue;
    for (const member of config.enumeration.members) {
      if (member.physical.state !== 'verified') continue;
      const key = fileKey(member.lexicalPath);
      const candidates = index.get(key);
      const prior = candidates?.at(-1);
      if (prior?.config === config) prior.matches.push(member);
      else if (candidates === undefined)
        index.set(key, [{ config, matches: [member] }]);
      else candidates.push({ config, matches: [member] });
    }
  }
  return index;
}

function* scanCandidates(
  configurations: readonly SelectedConfig[],
  target: NativeFileIdentity,
  fileKey: FileKey,
): Iterable<Candidate> {
  const targetKey =
    target.physical.state === 'verified'
      ? fileKey(target.lexicalPath)
      : undefined;
  for (const config of configurations) {
    const matches =
      targetKey !== undefined && config.enumeration?.state === 'enumerated'
        ? config.enumeration.members.filter(
            (member) =>
              member.physical.state === 'verified' &&
              fileKey(member.lexicalPath) === targetKey,
          )
        : [];
    yield { config, matches };
  }
}

function* mergeCandidates(
  gaps: readonly Candidate[],
  matches: readonly Candidate[],
): Iterable<Candidate> {
  let matchIndex = 0;
  for (const gap of gaps) {
    const position = gap.config.position;
    while (
      matchIndex < matches.length &&
      matches[matchIndex]!.config.position < position
    )
      yield matches[matchIndex++]!;
    if (matches[matchIndex]?.config.position === position)
      yield matches[matchIndex++]!;
    else yield gap;
  }
  while (matchIndex < matches.length) yield matches[matchIndex++]!;
}
