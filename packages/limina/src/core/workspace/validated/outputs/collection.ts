import { configContextPath, type ResolvedLiminaInputs } from '#config/runner';
import { normalizeAbsolutePath } from '#utils/path';
import path from 'pathe';
import { LiminaStructuredError } from '../../../../check-reporting/errors';
import type { LiminaCheckIssue } from '../../../../check-reporting/snapshot';
import {
  createWorkspaceIssue,
  DEFAULT_WORKSPACE_IO_CONCURRENCY,
  displayWorkspacePath,
  mapWithConcurrency,
} from '../shared';
import type { WorkspaceTsconfigOutputRootRead } from '../types';
import {
  createOutputRootValidator,
  type OutputRootValidator,
} from './validation';

export interface PackageOutputDeclarations {
  declaredPackageOutputs: Map<string, string>;
  packageOutputs: Set<string>;
}

interface OutputCollectionState extends PackageOutputDeclarations {
  validate: OutputRootValidator;
  config: ResolvedLiminaInputs;
  issues: LiminaCheckIssue[];
}

export function throwOutputIssues(issues: readonly LiminaCheckIssue[]): void {
  if (issues.length === 0) return;
  throw new LiminaStructuredError('Workspace output validation failed.', [
    ...issues,
  ]);
}

function createAbsolutePackageOutputIssue(options: {
  config: ResolvedLiminaInputs;
  entryIndex: number;
}): LiminaCheckIssue {
  return {
    ...createWorkspaceIssue({
      code: 'LIMINA_WORKSPACE_OUTPUT_ROOT_INVALID',
      config: options.config,
      evidence: [`declaration: package.entries[${options.entryIndex}].outDir`],
      filePath: configContextPath(options.config),
      fix: 'Use a config.rootDir-relative package output path.',
      reason: 'package.entries[].outDir must be relative to config.rootDir.',
      title: 'Workspace output root is structurally unsafe',
    }),
    detailLines: [`package.entries[${options.entryIndex}].outDir`],
  };
}

type PackageEntryOutcome =
  | { readonly kind: 'issue'; readonly issue: LiminaCheckIssue }
  | {
      readonly key: string;
      readonly kind: 'output';
      readonly outputRoot: string;
    };

async function evaluatePackageOutput(options: {
  entryIndex: number;
  outDir: string;
  state: OutputCollectionState;
}): Promise<PackageEntryOutcome> {
  if (path.isAbsolute(options.outDir)) {
    return {
      issue: createAbsolutePackageOutputIssue({
        config: options.state.config,
        entryIndex: options.entryIndex,
      }),
      kind: 'issue',
    };
  }
  const outputRoot = normalizeAbsolutePath(
    path.resolve(options.state.config.rootDir, options.outDir),
  );
  const issue = await options.state.validate(
    configContextPath(options.state.config),
    outputRoot,
  );
  if (issue !== null) {
    return {
      issue: {
        ...issue,
        detailLines: [`package.entries[${options.entryIndex}].outDir`],
      },
      kind: 'issue',
    };
  }
  return {
    key: `${configContextPath(options.state.config)}#package.entries[${options.entryIndex}].outDir`,
    kind: 'output',
    outputRoot,
  };
}

async function collectPackageEntries(
  entries: NonNullable<NonNullable<ResolvedLiminaInputs['package']>['entries']>,
  state: OutputCollectionState,
): Promise<void> {
  const outcomes = await mapWithConcurrency(
    entries,
    DEFAULT_WORKSPACE_IO_CONCURRENCY,
    (entry, entryIndex) =>
      evaluatePackageOutput({ entryIndex, outDir: entry.outDir, state }),
  );
  for (const outcome of outcomes) {
    if (outcome.kind === 'issue') {
      state.issues.push(outcome.issue);
      continue;
    }
    state.packageOutputs.add(outcome.outputRoot);
    state.declaredPackageOutputs.set(outcome.key, outcome.outputRoot);
  }
}

async function collectPackageOutputs(
  state: OutputCollectionState,
): Promise<void> {
  const entries = state.config.package?.entries;
  if (entries !== undefined) await collectPackageEntries(entries, state);
  throwOutputIssues(state.issues);
}

export async function collectPackageOutputDeclarations(options: {
  activatedPackageRoots: readonly string[];
  config: ResolvedLiminaInputs;
  validateOutputRoot?: OutputRootValidator;
}): Promise<PackageOutputDeclarations> {
  const state: OutputCollectionState = {
    config: options.config,
    validate:
      options.validateOutputRoot ??
      createOutputRootValidator(options.config, options.activatedPackageRoots),
    declaredPackageOutputs: new Map(),
    issues: [],
    packageOutputs: new Set(),
  };
  await collectPackageOutputs(state);
  return {
    declaredPackageOutputs: state.declaredPackageOutputs,
    packageOutputs: state.packageOutputs,
  };
}

type DeclaredOutput = Exclude<
  WorkspaceTsconfigOutputRootRead,
  { kind: 'absent' }
>;

async function validateSourceOutput(
  config: ResolvedLiminaInputs,
  validate: OutputRootValidator,
  file: string,
  output: DeclaredOutput,
): Promise<string | LiminaCheckIssue> {
  if (output.kind === 'invalid') {
    return createWorkspaceIssue({
      code: 'LIMINA_WORKSPACE_OUTPUT_ROOT_INVALID',
      config,
      evidence: [`declaration: ${displayWorkspacePath(config.rootDir, file)}`],
      filePath: file,
      fix: 'Use a non-empty source-config-relative output path.',
      reason: output.reason,
      title: 'Workspace output root is structurally unsafe',
    });
  }
  const issue = await validate(file, output.outputRoot);
  return issue ?? output.outputRoot;
}

// A declaration may disappear when another output hides its last entry.
// Cache validation per snapshot, but publish only the stable round's issues.
export function createSourceOutputValidator(
  config: ResolvedLiminaInputs,
  activatedPackageRoots: readonly string[],
  shouldDeferOutputFields = false,
  validateOutputRoot?: OutputRootValidator,
): (
  declarations: ReadonlyMap<string, WorkspaceTsconfigOutputRootRead>,
) => Promise<{
  explicitOutputs: Map<string, string>;
  issues: LiminaCheckIssue[];
}> {
  const checked = new Map<string, string | LiminaCheckIssue>();
  const validate =
    validateOutputRoot ??
    createOutputRootValidator(config, activatedPackageRoots);
  return async (declarations) => {
    const uncached: (readonly [string, DeclaredOutput])[] = [];
    for (const [file, output] of declarations) {
      if (output.kind === 'absent') continue;
      if (
        shouldDeferOutputFields &&
        output.kind === 'invalid' &&
        output.missingPath
      )
        continue;
      if (!checked.has(file)) {
        uncached.push([file, output]);
      }
    }
    if (uncached.length > 0) {
      const validated = await mapWithConcurrency(
        uncached,
        DEFAULT_WORKSPACE_IO_CONCURRENCY,
        async ([file, output]) =>
          [
            file,
            await validateSourceOutput(config, validate, file, output),
          ] as const,
      );
      for (const [file, result] of validated) {
        checked.set(file, result);
      }
    }
    const issues: LiminaCheckIssue[] = [];
    const explicitOutputs = new Map<string, string>();
    for (const [file, output] of declarations) {
      if (output.kind === 'absent') continue;
      // An empty or non-string field grants no visibility or write authority.
      // A target build diagnoses it with the owning leaf. Real paths always
      // participate in workspace validation, including absolute/unsafe ones.
      if (
        shouldDeferOutputFields &&
        output.kind === 'invalid' &&
        output.missingPath
      )
        continue;
      const result = checked.get(file)!;
      if (typeof result === 'string') explicitOutputs.set(file, result);
      else issues.push(result);
    }
    return { explicitOutputs, issues };
  };
}
