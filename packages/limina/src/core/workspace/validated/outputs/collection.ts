import { configContextPath, type ResolvedLiminaInputs } from '#config/runner';
import { normalizeAbsolutePath } from '#utils/path';
import path from 'pathe';
import { LiminaStructuredError } from '../../../../check-reporting/errors';
import type { LiminaCheckIssue } from '../../../../check-reporting/snapshot';
import { createWorkspaceIssue, displayWorkspacePath } from '../shared';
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

async function collectRelativePackageOutput(options: {
  entryIndex: number;
  outDir: string;
  state: OutputCollectionState;
}): Promise<void> {
  const outputRoot = normalizeAbsolutePath(
    path.resolve(options.state.config.rootDir, options.outDir),
  );
  const issue = await options.state.validate(
    configContextPath(options.state.config),
    outputRoot,
  );
  if (issue !== null) {
    options.state.issues.push({
      ...issue,
      detailLines: [`package.entries[${options.entryIndex}].outDir`],
    });
    return;
  }
  options.state.packageOutputs.add(outputRoot);
  options.state.declaredPackageOutputs.set(
    `${configContextPath(options.state.config)}#package.entries[${options.entryIndex}].outDir`,
    outputRoot,
  );
}

async function collectPackageOutput(options: {
  entryIndex: number;
  outDir: string;
  state: OutputCollectionState;
}): Promise<void> {
  if (!path.isAbsolute(options.outDir)) {
    await collectRelativePackageOutput(options);
    return;
  }
  options.state.issues.push(
    createAbsolutePackageOutputIssue({
      config: options.state.config,
      entryIndex: options.entryIndex,
    }),
  );
}

async function collectPackageEntries(
  entries: NonNullable<NonNullable<ResolvedLiminaInputs['package']>['entries']>,
  state: OutputCollectionState,
): Promise<void> {
  for (const [entryIndex, entry] of entries.entries()) {
    await collectPackageOutput({ entryIndex, outDir: entry.outDir, state });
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
}): Promise<PackageOutputDeclarations> {
  const state: OutputCollectionState = {
    config: options.config,
    validate: createOutputRootValidator(
      options.config,
      options.activatedPackageRoots,
    ),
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
): (
  declarations: ReadonlyMap<string, WorkspaceTsconfigOutputRootRead>,
) => Promise<{
  explicitOutputs: Map<string, string>;
  issues: LiminaCheckIssue[];
}> {
  const checked = new Map<string, string | LiminaCheckIssue>();
  const validate = createOutputRootValidator(config, activatedPackageRoots);
  return async (declarations) => {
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
      let result = checked.get(file);
      if (result === undefined) {
        result = await validateSourceOutput(config, validate, file, output);
        checked.set(file, result);
      }
      if (typeof result === 'string') explicitOutputs.set(file, result);
      else issues.push(result);
    }
    return { explicitOutputs, issues };
  };
}
