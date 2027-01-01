import type { ResolvedLiminaInputs } from '#config/runner';
import { randomUUID } from 'node:crypto';
import type { LiminaCheckIssue } from '../../../../check-reporting/snapshot';
import {
  DEFAULT_WORKSPACE_IO_CONCURRENCY,
  mapWithConcurrency,
} from '../shared';
import type { WorkspaceOutputMutationAuthority } from '../types';
import {
  createOutputAuthorityIssue,
  createOutputAuthorityPassContext,
  createWorkspaceOutputMutationAuthority,
  type OutputAuthorityPassContext,
} from './authority';
import { throwOutputIssues } from './collection';

export interface WorkspaceOutputAuthorities {
  outputMutationAuthorities: Map<string, WorkspaceOutputMutationAuthority>;
  workspaceMutationGeneration: string;
}

type AuthorityOutcome =
  | {
      readonly authority: WorkspaceOutputMutationAuthority;
      readonly declaringSourceConfig: string;
      readonly kind: 'authority';
    }
  | { readonly issue: LiminaCheckIssue; readonly kind: 'issue' };

async function evaluateOutputAuthority(options: {
  activatedPackageRoots: readonly string[];
  config: ResolvedLiminaInputs;
  declaringSourceConfig: string;
  outputRoot: string;
  passContext: OutputAuthorityPassContext;
  workspaceMutationGeneration: string;
}): Promise<AuthorityOutcome> {
  try {
    return {
      authority: await createWorkspaceOutputMutationAuthority({
        activatedPackageRoots: options.activatedPackageRoots,
        config: options.config,
        declaringSourceConfig: options.declaringSourceConfig,
        outputRoot: options.outputRoot,
        passContext: options.passContext,
        workspaceGeneration: options.workspaceMutationGeneration,
      }),
      declaringSourceConfig: options.declaringSourceConfig,
      kind: 'authority',
    };
  } catch (error) {
    return {
      issue: createOutputAuthorityIssue({
        config: options.config,
        declaredAt: options.declaringSourceConfig.split('#', 1)[0]!,
        error,
        outputRoot: options.outputRoot,
      }),
      kind: 'issue',
    };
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
  const entries = [...options.declarations];
  if (entries.length > 0) {
    const passContext = createOutputAuthorityPassContext(
      options.config,
      options.activatedPackageRoots,
    );
    const outcomes = await mapWithConcurrency(
      entries,
      DEFAULT_WORKSPACE_IO_CONCURRENCY,
      ([declaringSourceConfig, outputRoot]) =>
        evaluateOutputAuthority({
          activatedPackageRoots: options.activatedPackageRoots,
          config: options.config,
          declaringSourceConfig,
          outputRoot,
          passContext,
          workspaceMutationGeneration,
        }),
    );
    for (const outcome of outcomes) {
      if (outcome.kind === 'authority') {
        outputMutationAuthorities.set(
          outcome.declaringSourceConfig,
          outcome.authority,
        );
      } else {
        issues.push(outcome.issue);
      }
    }
  }
  throwOutputIssues(issues);
  return { outputMutationAuthorities, workspaceMutationGeneration };
}
