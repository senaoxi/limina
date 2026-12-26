import type { ResolvedLiminaInputs } from '#config/runner';
import { randomUUID } from 'node:crypto';
import type { LiminaCheckIssue } from '../../../../check-reporting/snapshot';
import type { WorkspaceOutputMutationAuthority } from '../types';
import {
  createOutputAuthorityIssue,
  createWorkspaceOutputMutationAuthority,
} from './authority';
import { throwOutputIssues } from './collection';

export interface WorkspaceOutputAuthorities {
  outputMutationAuthorities: Map<string, WorkspaceOutputMutationAuthority>;
  workspaceMutationGeneration: string;
}

async function addOutputAuthority(options: {
  activatedPackageRoots: readonly string[];
  config: ResolvedLiminaInputs;
  declaringSourceConfig: string;
  issues: LiminaCheckIssue[];
  outputMutationAuthorities: Map<string, WorkspaceOutputMutationAuthority>;
  outputRoot: string;
  workspaceMutationGeneration: string;
}): Promise<void> {
  try {
    options.outputMutationAuthorities.set(
      options.declaringSourceConfig,
      await createWorkspaceOutputMutationAuthority({
        activatedPackageRoots: options.activatedPackageRoots,
        config: options.config,
        declaringSourceConfig: options.declaringSourceConfig,
        outputRoot: options.outputRoot,
        workspaceGeneration: options.workspaceMutationGeneration,
      }),
    );
  } catch (error) {
    options.issues.push(
      createOutputAuthorityIssue({
        config: options.config,
        declaredAt: options.declaringSourceConfig.split('#', 1)[0]!,
        error,
        outputRoot: options.outputRoot,
      }),
    );
  }
}

export async function createValidatedOutputAuthorities(options: {
  activatedPackageRoots: readonly string[];
  config: ResolvedLiminaInputs;
  declarations: ReadonlyMap<string, string>;
}): Promise<WorkspaceOutputAuthorities> {
  const workspaceMutationGeneration = randomUUID();
  const outputMutationAuthorities = new Map<
    string,
    WorkspaceOutputMutationAuthority
  >();
  const issues: LiminaCheckIssue[] = [];
  const { declarations } = options;
  for (const [declaringSourceConfig, outputRoot] of declarations) {
    await addOutputAuthority({
      activatedPackageRoots: options.activatedPackageRoots,
      config: options.config,
      declaringSourceConfig,
      issues,
      outputMutationAuthorities,
      outputRoot,
      workspaceMutationGeneration,
    });
  }
  throwOutputIssues(issues);
  return { outputMutationAuthorities, workspaceMutationGeneration };
}
