import type { ResolvedLiminaConfig } from '#config/runner';
import { isDtsProjectConfig } from '#core/import-graph/context';
import { existsSync } from 'node:fs';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { CheckCounter } from '../execution/stats';
import type { SourceFinding } from './findings';
import {
  addProjectOwnerProblems,
  collectProjectOwners,
  type ProjectOwnerFacts,
} from './project-owner-findings';
import type { SourceProjectEntry } from './source-types';

export function collectSourceProjectOwners(
  config: ResolvedLiminaConfig,
  { project, companionFileNames }: SourceProjectEntry,
  workspaceLookup: WorkspaceLookupIndex,
  hasCompanion: boolean = existsSync(project.resolverConfigPath),
): ProjectOwnerFacts[] {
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
  return owners;
}

export function addSourceProjectOwnerProblems(options: {
  checks: CheckCounter;
  config: ResolvedLiminaConfig;
  findings: SourceFinding[];
  sourceProjectEntries: SourceProjectEntry[];
  workspaceLookup: WorkspaceLookupIndex;
}): void {
  for (const entry of options.sourceProjectEntries) {
    addProjectOwnerProblems({
      ...options,
      owners: collectSourceProjectOwners(
        options.config,
        entry,
        options.workspaceLookup,
      ),
    });
  }
}
