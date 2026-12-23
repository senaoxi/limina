import type { ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { uniqueCodeUnitSortedStrings } from '#utils/collections';
import { preparePhysicalPathBatch } from '#utils/physical-file-identity';
import type { SourceProjectEntry } from '../../core/facts/source-entries';
import { hashGovernanceInput } from '../../governance/digests';
import {
  observeFile,
  type VerifiedContent,
} from '../../governance/observed-content';
import {
  getRootKnipConfigPath,
  observeRootKnipConfigFile,
} from './root-config';
import type { OwnerSourceModuleSet } from './unused/types';

export interface KnipMemberEvidence {
  readonly config: string;
  readonly projects: ReadonlyMap<string, string>;
}

export function observeKnipMembers(
  config: ResolvedLiminaConfig,
  entries: readonly SourceProjectEntry[],
  graph: Pick<GeneratedTsconfigGraphResult, 'generatedFiles'>,
  verified?: VerifiedContent,
): KnipMemberEvidence {
  const filesByProject = new Map<string, Set<string>>();
  const all = new Set<string>();
  for (const entry of entries) {
    const source = entry.sourceConfigPath ?? entry.project.resolverConfigPath;
    const files = filesByProject.get(source) ?? new Set<string>();
    filesByProject.set(source, files);
    for (const file of [
      source,
      ...entry.fileNames,
      ...entry.project.configClosure.map((item) => item.filePath),
    ]) {
      if (graph.generatedFiles.has(file)) continue;
      files.add(file);
      all.add(file);
    }
  }
  preparePhysicalPathBatch(all);
  const hashes = new Map<string, string | undefined>();
  for (const file of all) hashes.set(file, observeFile(file, verified));
  const projects = new Map<string, string>();
  for (const [source, files] of filesByProject) {
    const inputs = uniqueCodeUnitSortedStrings([...files]).map((file) => [
      file,
      hashes.get(file),
    ]);
    projects.set(source, hashGovernanceInput(inputs));
  }
  return {
    config: observeRootKnipConfigFile(getRootKnipConfigPath(config), verified),
    projects,
  };
}

export function knipPackageVersion(
  target: string,
  sets: readonly OwnerSourceModuleSet[],
  evidence: KnipMemberEvidence,
): string {
  return hashGovernanceInput([
    target,
    sets.map((set) => [
      set.ownerIdentity,
      set.files,
      set.projects.map((project) => {
        const input = evidence.projects.get(project.configPath);
        if (!input)
          throw new Error(
            `Missing Knip input evidence for ${project.configPath}.`,
          );
        return [project, input];
      }),
    ]),
  ]);
}
