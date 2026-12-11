import { isSourceKnipEnabled } from '#config/runner';
import { observeAnalysisRead } from '#utils/analysis-input';
import { configFileStamp, readStampedConfig } from '#utils/config-file-stamp';
import { digestFile } from '#utils/file-digest';
import { preparePhysicalPathBatch } from '#utils/physical-file-identity';
import path from 'pathe';
import { EpochInputReplay } from '../../core/analysis-cache/epoch-inputs';
import { assertObservedGraphInputsStable } from '../../core/analysis-cache/execution-inputs';
import type { SourceCheckState } from '../run-state';
import { addKnipBackedSourceProblems } from './source-validation';
import { collectOwnerSourceModuleSets } from './unused';

type KnipSourcePhaseInput = Readonly<
  Pick<
    SourceCheckState,
    | 'checkItems'
    | 'checks'
    | 'config'
    | 'findings'
    | 'generatedGraph'
    | 'options'
    | 'packages'
    | 'readView'
    | 'sourceProjectEntries'
    | 'workspaceLookup'
    | 'workspacePathIndex'
    | 'sourceIssues'
    | 'workspaceContext'
    | 'workspaceDependencyDeclarations'
  >
>;

function knipInputDigest(file: string): string | undefined {
  try {
    return digestFile(file).hash;
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      ['ENOENT', 'ENOTDIR'].includes(String(error.code))
    )
      return undefined;
    throw error;
  }
}

function observeKnipInputs(state: KnipSourcePhaseInput): void {
  const root = state.workspaceContext.workspaceRootDir;
  const paths = new Set(
    state.sourceProjectEntries.flatMap((entry) => [
      entry.project.configPath,
      ...entry.fileNames,
    ]),
  );
  preparePhysicalPathBatch(paths);
  for (const file of [
    ...state.workspaceContext.descriptorCandidates.map((entry) => entry.path),
    ...state.packages.flatMap((owner) => [
      path.join(owner.directory, 'package.json'),
      path.join(owner.directory, '.gitignore'),
    ]),
    ...[
      '.gitignore',
      'pnpm-lock.yaml',
      'package-lock.json',
      'yarn.lock',
      'bun.lock',
      'bun.lockb',
    ].map((file) => path.join(root, file)),
  ])
    paths.add(file);
  for (const file of paths) {
    const read = () => knipInputDigest(file);
    const before = configFileStamp(file);
    const verified =
      before === undefined
        ? undefined
        : state.readView?.verifiedContentDigest(file, before);
    const { value, configStamp } =
      verified === undefined
        ? readStampedConfig(file, read, before)
        : { value: verified, configStamp: before };
    observeAnalysisRead({
      path: file,
      key: JSON.stringify(['knip-input', file]),
      configStamp,
      value,
      read,
    });
  }
}

async function assertKnipInputsStable(
  state: KnipSourcePhaseInput,
): Promise<void> {
  const view = state.readView;
  if (view?.queries === undefined) return;
  view.assertCurrent();
  const replay = new EpochInputReplay();
  await assertObservedGraphInputsStable(state.generatedGraph, replay);
  await view.assertInputsStable(replay);
}

export async function runKnipSourcePhase(
  state: KnipSourcePhaseInput,
): Promise<void> {
  if (!isSourceKnipEnabled(state.config)) {
    state.checkItems.skip('knip source usage', 'source.knip is disabled', {
      unit: 'checks',
    });
    return;
  }
  state.checkItems.start('knip source usage');
  try {
    const view = state.readView;
    await addKnipBackedSourceProblems({
      ...(view?.queries !== undefined && {
        beforeAnalysis: async () => {
          view.runWithInputs(() => observeKnipInputs(state));
          await assertKnipInputsStable(state);
        },
        afterAnalysis: () => assertKnipInputsStable(state),
      }),
      checks: state.checks,
      config: state.config,
      findings: state.findings,
      generatedGraph: state.generatedGraph,
      knipRunner: state.options.knipRunner,
      ownerModuleSets: collectOwnerSourceModuleSets({
        pathIndex: state.workspacePathIndex,
        workspaceContext: state.workspaceContext,
        sourceProjectEntries: state.sourceProjectEntries,
        workspaceLookup: state.workspaceLookup,
      }),
      sourceIssues: state.sourceIssues,
      workspaceDependencyDeclarations: state.workspaceDependencyDeclarations,
      workspacePackages: state.packages,
      workspaceContext: state.workspaceContext,
      pathIndex: state.workspacePathIndex,
    });
  } catch (error) {
    state.checkItems.failActive(error);
  }
  state.checkItems.record('knip source usage', { unit: 'checks' });
}
