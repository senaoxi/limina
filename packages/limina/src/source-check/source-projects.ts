import type { ResolvedLiminaConfig } from '#config/runner';
import { isDtsProjectConfig } from '#core/import-graph/context';
import { readAnalysisInput } from '#utils/analysis-input';
import { existsSync } from 'node:fs';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import { hashGovernanceInput } from '../governance/digests';
import {
  collectProjectOwners,
  type ProjectOwnerFacts,
} from './project-owner-findings';
import type { SourceProjectEntry } from './source-types';

export function sourceOwnershipInput(
  config: ResolvedLiminaConfig,
  { project, companionFileNames, checkerNames }: SourceProjectEntry,
  workspaceLookup: WorkspaceLookupIndex,
): { owners: ProjectOwnerFacts[]; digest: string } {
  const { configPath, resolverConfigPath } = project;
  const hasCompanion = readAnalysisInput(
    resolverConfigPath,
    () => existsSync(resolverConfigPath),
    'file',
  );
  const isDtsProject = isDtsProjectConfig(project.configPath, config.rootDir);
  const owners = [
    collectProjectOwners({
      configPath: project.configPath,
      fileNames: project.ownedFileNames,
      role: isDtsProject ? 'declaration leaf' : 'governed source',
      workspaceLookup,
    }),
  ];
  if (isDtsProject && hasCompanion) {
    owners.push(
      collectProjectOwners({
        configPath: project.resolverConfigPath,
        fileNames: companionFileNames,
        role: 'typecheck companion',
        workspaceLookup,
      }),
    );
  }
  return {
    owners,
    digest: hashGovernanceInput([
      { checkerNames, configPath, resolverConfigPath },
      hasCompanion,
      project.ownedFileNames,
      companionFileNames,
      owners,
    ]),
  };
}
