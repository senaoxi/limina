import type { CheckerName, ResolvedLiminaInputs } from '#config/runner';
import {
  collectReferencePathInfosFromConfigObject,
  isDefaultTsconfigPath,
  isLiminaSolutionConfig,
  isOrdinaryTypecheckConfigPath,
  readJsonConfig,
  TsconfigInputError,
  validateUserMaintainedLiminaTsconfigMetadata,
} from '#core/tsconfig/actions';
import { toPosixPath, toRelativePath } from '#utils/path';
import { readPhysicalFileBinding } from '#utils/physical-file-identity';
import { TypeScriptConfigInputError } from '../../../../checker/project-base';
import { selectWorkspaceEntries } from '../../../checkers/entry-selection';
import { readSolutionRoleFileNames } from '../../../checkers/solution-inputs';
import { hasDotSegment } from '../../../discovery-patterns';
import { readWorkspaceTsconfigOutputRoot } from '../outputs/read';
import {
  createReadableTsconfigCandidate,
  type WorkspaceDescriptorCandidate,
  type WorkspaceTsconfigOutputRootRead,
} from '../types';

interface ProjectRole {
  references?: string[];
  output?: WorkspaceTsconfigOutputRootRead;
}

interface Entry {
  path: string;
  checkerName?: CheckerName;
}

function isHiddenConfig(candidate: WorkspaceDescriptorCandidate): boolean {
  return (
    candidate.kind === 'tsconfig' &&
    hasDotSegment(
      toPosixPath(toRelativePath(candidate.ownerDirectory, candidate.path)),
    )
  );
}

function collectEntries(
  config: ResolvedLiminaInputs,
  candidates: ReadonlyMap<string, WorkspaceDescriptorCandidate>,
) {
  const { autoSelection, namedSelections } = selectWorkspaceEntries({
    config,
    sourceConfigPaths: candidates.keys().toArray(),
    packageRootForPath: (file) => candidates.get(file)?.ownerDirectory,
  });
  // Visit named solution trees first, just as in Checker scope discovery.
  const named = namedSelections.flatMap(({ checker, selection }) =>
    selection.effectiveEntryPaths.map((path) => ({
      path,
      checkerName: checker.name,
    })),
  );
  const entries: Entry[] = [
    ...autoSelection.effectiveEntryPaths.map((path) => ({ path })),
    ...named,
  ];
  return {
    entries: entries.filter((entry) => isDefaultTsconfigPath(entry.path)),
    // A named include matching a non-entry must still fail after stabilization.
    invalidIncludes: new Set(
      namedSelections
        .flatMap(({ selection }) => selection.includedEntryPaths)
        .filter((file) => !isDefaultTsconfigPath(file)),
    ),
    namedOwners: new Map(
      named.map(({ path, checkerName }) => [path, checkerName]),
    ),
  };
}

function readRole(
  config: ResolvedLiminaInputs,
  lookup: ReturnType<typeof createMemberLookup>,
  candidate: WorkspaceDescriptorCandidate,
  checkerName?: CheckerName,
): ProjectRole {
  const configPath = candidate.path;
  try {
    const configObject = readJsonConfig(config, configPath);
    validateUserMaintainedLiminaTsconfigMetadata({
      configObject,
      configPath,
      rootDir: config.rootDir,
    });
    const output = readWorkspaceTsconfigOutputRoot(
      configObject,
      createReadableTsconfigCandidate(candidate),
    );
    if (
      !isDefaultTsconfigPath(configPath) ||
      !Object.hasOwn(configObject, 'references')
    )
      return { output };

    const { references } = collectReferencePathInfosFromConfigObject(
      config.rootDir,
      configPath,
      configObject,
    );
    // A role probe can change visibility only if this config declares an
    // output or could admit an inventoried member. The graph still diagnoses
    // missing targets and invalid references.
    const members = references
      .map((reference) => reference.resolvedPath)
      .filter((file) => lookup(file) !== undefined);
    if (output.kind === 'absent' && members.length === 0) return {};
    const fileNames = readSolutionRoleFileNames({
      config,
      configPath,
      configObject,
      checkerName,
    });
    return fileNames !== undefined &&
      isLiminaSolutionConfig({ configPath, configObject, fileNames })
      ? { references: members }
      : { output };
  } catch (error) {
    // Keep the entry visible for the graph's diagnostics. An unreadable
    // project cannot admit children or hide other configurations.
    if (
      error instanceof TsconfigInputError ||
      error instanceof TypeScriptConfigInputError
    )
      return {};
    throw error;
  }
}

function createRoleReader(
  config: ResolvedLiminaInputs,
  lookup: ReturnType<typeof createMemberLookup>,
) {
  const roles = new Map<string, ProjectRole>();
  return (
    candidate: WorkspaceDescriptorCandidate,
    checkerName?: CheckerName,
  ) => {
    const key = `${checkerName ?? ''}\0${candidate.path}`;
    let role = roles.get(key);
    if (role === undefined) {
      role = readRole(config, lookup, candidate, checkerName);
      roles.set(key, role);
    }
    return role;
  };
}

// The inventory deliberately skips symlinks. Resolve only explicit references
// missing from it, and require an inventoried target in the current projection.
function createMemberLookup(
  configs: ReadonlyMap<string, WorkspaceDescriptorCandidate>,
  canResolveAlias: (file: string) => boolean,
) {
  const aliases = new Map<string, WorkspaceDescriptorCandidate | undefined>();
  let physical: Map<string, WorkspaceDescriptorCandidate> | undefined;
  return (file: string) => {
    const direct = configs.get(file);
    if (direct || !isOrdinaryTypecheckConfigPath(file)) return direct;
    if (!aliases.has(file)) {
      const binding = canResolveAlias(file)
        ? readPhysicalFileBinding(file)
        : undefined;
      if (binding?.state === 'verified') {
        physical ??= new Map(
          configs
            .values()
            .map((candidate) => [candidate.canonicalPath, candidate] as const),
        );
        aliases.set(file, physical.get(binding.canonicalPath));
      } else aliases.set(file, undefined);
    }
    return aliases.get(file);
  };
}

// Entries are matched once against the full inventory. Each projection must
// follow references anew: cutting a solution can revoke its last child's output.
export function createRegionDescriptorSelector(
  config: ResolvedLiminaInputs,
  universe: readonly WorkspaceDescriptorCandidate[],
  canResolveAlias: (file: string) => boolean,
): (
  candidates: WorkspaceDescriptorCandidate[],
  isOutput: (file: string) => boolean,
) => {
  visible: WorkspaceDescriptorCandidate[];
  declarations: Map<string, WorkspaceTsconfigOutputRootRead>;
} {
  const configs = new Map(
    universe.filter((c) => c.kind === 'tsconfig').map((c) => [c.path, c]),
  );
  const { entries, invalidIncludes, namedOwners } = collectEntries(
    config,
    configs,
  );
  const lookup = createMemberLookup(configs, canResolveAlias);
  const hidden = new Set(universe.filter(isHiddenConfig).map((c) => c.path));
  const read = createRoleReader(config, lookup);
  return (candidates, isOutput) => {
    const available = new Set(candidates.map((c) => c.path));
    const reached = new Set<string>();
    const expanded = new Set<string>();
    const declarations = new Map<string, WorkspaceTsconfigOutputRootRead>();
    const pending = [...entries];
    while (pending.length > 0) {
      const entry = pending.pop()!;
      const candidate = lookup(entry.path);
      if (!candidate || !available.has(candidate.path)) continue;
      const isAlias = candidate.path !== entry.path;
      if (isAlias && isOutput(entry.path)) continue;
      reached.add(candidate.path);
      const checkerName = namedOwners.get(entry.path) ?? entry.checkerName;
      const role = read(
        isAlias ? { ...candidate, path: entry.path } : candidate,
        checkerName,
      );
      if (role.output && role.output.kind !== 'absent')
        declarations.set(entry.path, role.output);
      if (
        role.references === undefined ||
        expanded.has(candidate.canonicalPath)
      )
        continue;
      expanded.add(candidate.canonicalPath);
      for (const path of role.references) pending.push({ path, checkerName });
    }
    const visible =
      hidden.size === 0
        ? candidates
        : candidates.filter(
            (c) =>
              !hidden.has(c.path) ||
              reached.has(c.path) ||
              invalidIncludes.has(c.path),
          );
    return { visible, declarations };
  };
}
