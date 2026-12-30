import {
  createInputTopologyReader,
  type InputTopologyReader,
  type InputTopologyResult,
  readInputTopology,
} from 'limina/internal/core/build-graph/input-topology';
import type { JsonObject } from 'limina/internal/core/tsconfig/actions';
import { MigrationLogger } from 'limina/internal/logger';
import { isPlainRecord } from 'limina/internal/utils/values';
import { normalizeDeclarations } from './declarations';
import { type MigrationPlanningState, planningView } from './planning-state';
import {
  outputAdoptionRejectionReason,
  proposeOutputAdoption,
} from './transform';

function missingMemberships(
  baseline: InputTopologyResult,
  candidate: InputTopologyResult,
): string[] {
  const missing: string[] = [];
  for (const [entry, sources] of Object.entries(baseline.reachableSources)) {
    const candidateSources = Object.hasOwn(candidate.reachableSources, entry)
      ? new Set(candidate.reachableSources[entry])
      : undefined;
    for (const source of sources) {
      if (!candidateSources?.has(source)) {
        missing.push(`${entry} -> ${source}`);
      }
    }
  }
  return missing;
}

export function missingTopologyMembers(
  baseline: InputTopologyResult,
  candidate: InputTopologyResult,
): string[] {
  const candidateConfigPaths = new Set(candidate.configPaths);
  const candidateEntries = new Set(candidate.entries);
  const candidateSources = new Set(candidate.sources);
  const missing = [
    ...baseline.configPaths.filter((file) => !candidateConfigPaths.has(file)),
    ...baseline.entries.filter((entry) => !candidateEntries.has(entry)),
    ...baseline.sources.filter((source) => !candidateSources.has(source)),
    ...missingMemberships(baseline, candidate),
  ];
  return [...new Set(missing)].sort(
    (left, right) => Number(left > right) - Number(left < right),
  );
}

async function readBaseline(
  state: MigrationPlanningState,
): Promise<InputTopologyResult> {
  const view = planningView(state);
  const baseline = await readInputTopology(view);
  if (!baseline.workspace || baseline.entries.length === 0) return baseline;
  const validTargets = new Set(
    state.objects
      .keys()
      .filter((file) => !state.targets.get(file)!.isTypeScriptSolution),
  );
  let hasChanges = false;
  for (const file of validTargets) {
    const object = state.objects.get(file)!;
    if (object.liminaOptions === undefined) continue;
    normalizeDeclarations({
      config: view,
      configPath: file,
      object,
      validTargets,
      records: state.records,
    });
    if (JSON.stringify(object) !== view.virtualFiles!.get(file))
      hasChanges = true;
  }
  return hasChanges ? readInputTopology(planningView(state)) : baseline;
}

function withOutput(object: JsonObject, outputs: JsonObject): JsonObject {
  const metadata = isPlainRecord(object.liminaOptions)
    ? object.liminaOptions
    : {};
  return { ...object, liminaOptions: { ...metadata, outputs } };
}

interface OutputProposal {
  file: string;
  followingUnadopted: string[];
  object: JsonObject;
  outputs: JsonObject;
}

interface OutputTrial {
  state: MigrationPlanningState;
  baseline: InputTopologyResult;
  reader: InputTopologyReader;
  virtualFiles: Map<string, string>;
  reportProcessed: () => void;
}

function recordFollowingUnadopted(
  context: OutputTrial,
  files: readonly string[],
): void {
  for (const file of files) {
    recordUnadoptedOutput(context.state, file);
    context.reportProcessed();
  }
}

async function assessOutputProposals(
  context: OutputTrial,
  overlay: Map<string, string>,
  proposals: readonly OutputProposal[],
) {
  try {
    const trial = await context.reader.read(overlay);
    const missing = missingTopologyMembers(context.baseline, trial);
    const canAdopt =
      trial.complete &&
      missing.length === 0 &&
      (proposals.length === 1 ||
        context.reader.preservesDescriptors(
          trial.workspace!,
          proposals.map(({ file }) => file),
        ));
    return { trial, missing, canAdopt };
  } catch (error) {
    // Replay a failed group in order so a fatal input keeps its earlier audit records.
    if (proposals.length === 1) throw error;
    return null;
  }
}

async function checkOutputProposals(
  context: OutputTrial,
  proposals: OutputProposal[],
): Promise<void> {
  const { state, baseline, reader, virtualFiles } = context;
  const overlay = new Map(virtualFiles);
  for (const { file, object } of proposals)
    overlay.set(file, JSON.stringify(object));
  const assessment = await assessOutputProposals(context, overlay, proposals);
  if (!assessment || (!assessment.canAdopt && proposals.length > 1)) {
    const middle = Math.floor(proposals.length / 2);
    await checkOutputProposals(context, proposals.slice(0, middle));
    await checkOutputProposals(context, proposals.slice(middle));
    return;
  }
  if (assessment.canAdopt) {
    context.virtualFiles = overlay;
    for (const { file, followingUnadopted, object, outputs } of proposals) {
      state.objects.set(file, object);
      state.records.push({
        configPath: file,
        kind: 'output-adopted',
        original: outputs,
        message: 'Optional output preserves the protected input topology.',
      });
      context.reportProcessed();
      recordFollowingUnadopted(context, followingUnadopted);
    }
    return;
  }
  const { file, followingUnadopted, outputs } = proposals[0]!;
  const restored = await reader.read(virtualFiles);
  state.records.push({
    configPath: file,
    kind: 'output-rejected',
    original: outputs,
    message:
      'Optional output failed safety, visibility, membership, or input consumption checks.',
    details: {
      diagnostics: assessment.trial.diagnostics,
      missing: assessment.missing,
      restored: true,
      restoredCheck: {
        complete: restored.complete,
        diagnostics: restored.diagnostics,
        missing: missingTopologyMembers(baseline, restored),
      },
    },
  });
  context.reportProcessed();
  recordFollowingUnadopted(context, followingUnadopted);
}

export async function adoptOptionalOutputs(
  state: MigrationPlanningState,
): Promise<void> {
  const baseline = await readBaseline(state);
  const sources = baseline.sources.filter((file) => state.objects.has(file));
  let processed = 0;
  const reportProcessed = () =>
    reportOutputProgress(++processed, sources.length);
  const pending: OutputProposal[] = [];
  let context: OutputTrial | undefined;
  async function checkPending(): Promise<void> {
    if (pending.length === 0) return;
    if (!context) {
      const view = planningView(state);
      context = {
        state,
        baseline,
        reader: await createInputTopologyReader(view),
        virtualFiles: new Map(view.virtualFiles),
        reportProcessed,
      };
    }
    await checkOutputProposals(context, pending);
    pending.length = 0;
  }
  for (const file of sources) {
    const outputs = proposeOutputAdoption(state.targets.get(file)!);
    if (outputs && baseline.complete) {
      pending.push({
        file,
        followingUnadopted: [],
        object: withOutput(state.objects.get(file)!, outputs),
        outputs,
      });
      continue;
    }
    if (!outputs && pending.length > 0) {
      pending.at(-1)!.followingUnadopted.push(file);
      continue;
    }
    if (outputs)
      state.records.push({
        configPath: file,
        kind: 'output-rejected',
        original: outputs,
        message:
          'No complete input baseline; optional adoption cannot be checked.',
      });
    else recordUnadoptedOutput(state, file);
    reportProcessed();
  }
  await checkPending();
}

function reportOutputProgress(processed: number, total: number): void {
  if (processed === total || processed % 20 === 0)
    MigrationLogger.info(`output candidates processed: ${processed}/${total}`);
}

function recordUnadoptedOutput(
  state: MigrationPlanningState,
  file: string,
): void {
  const target = state.targets.get(file)!;
  state.records.push({
    configPath: file,
    kind: 'output-not-adopted',
    message: outputAdoptionRejectionReason(target)!,
    details: Object.fromEntries(
      [
        'noEmit',
        'outDir',
        'rootDir',
        'declaration',
        'declarationDir',
        'emitDeclarationOnly',
        'outFile',
        'declarationMap',
      ].map((key) => [key, target.effectiveConfig.options[key]]),
    ),
  });
}
