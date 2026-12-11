import { analysisHash } from '#utils/analysis-hash';
import { workflowMode } from '#utils/workflow-mode';
import type { DeclarationContextReceipt } from '../../domain/analysis/declaration-context';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import type { ProjectDependencyCaches } from '../project-dependencies/contracts';
import type { EvidencePage } from './evidence-reader';
import type { OutputProjectionReceipt } from './output-projection';
import {
  sourceCompletenessSeal,
  sourceWorkReader,
} from './source-completeness-seal';
import type { SvelteConsumerView } from './svelte-consumer-view';
import type { DependencyAnalysisResult } from './types';

interface DeclarationWork {
  readonly sourceConfig: string;
  readonly staged: string;
  readonly mapping: string | undefined;
}

interface EndpointWork {
  readonly declarations: Map<string, DeclarationWork | null>;
  readonly outputs: Map<
    string,
    { page: EvidencePage; semanticId: string } | null
  >;
  readonly outputReceipts: Map<
    string,
    { receipt: OutputProjectionReceipt; digest: string } | null
  >;
}

const inventories = new WeakMap<DependencyAnalysisResult, EndpointWork>();

interface SvelteHandoffWork {
  readonly source: string;
  readonly staged: string;
  readonly pages: ReadonlyMap<string, EvidencePage>;
}
const handoffs = new WeakMap<
  SvelteConsumerView,
  Map<string, SvelteHandoffWork | null>
>();

export function recordSvelteHandoffWork(
  caches: ProjectDependencyCaches,
  view: SvelteConsumerView | undefined,
  source: string,
  config: string | undefined,
  snapshot: NativeEvidenceSnapshot | undefined,
): void {
  if (view === undefined || config === undefined || workflowMode() === 'legacy')
    return;
  const reader = sourceWorkReader(caches);
  if (reader === undefined) return;
  const completed =
    handoffs.get(view) ?? new Map<string, SvelteHandoffWork | null>();
  handoffs.set(view, completed);
  try {
    const bytes = view.files.get(config);
    const before = completed.get(config);
    if (bytes === undefined || before === null)
      throw new Error(`Unbound Svelte check work: ${config}`);
    const pages = new Map(before?.pages);
    if (snapshot !== undefined) {
      const proof = snapshot.contexts[0];
      if (
        proof?.inputs.config !== source ||
        proof.inputs.sourceConfig !== config
      )
        throw new Error(`Unbound Svelte check evidence: ${config}`);
      const page = reader.register(
        JSON.stringify(['svelte-check', config, source]),
        snapshot,
      );
      pages.set(page.contextId, page);
    }
    completed.set(
      config,
      Object.freeze({ source, staged: analysisHash(bytes), pages }),
    );
  } catch {
    completed.set(config, null);
  }
}

export function svelteHandoffWork(
  view: SvelteConsumerView,
): ReadonlyMap<string, SvelteHandoffWork | null> {
  return handoffs.get(view) ?? new Map();
}

export function endpointCompletions(
  analysis: DependencyAnalysisResult,
): EndpointWork {
  const current = inventories.get(analysis);
  if (current !== undefined) return current;
  const work = {
    declarations: new Map(),
    outputs: new Map(),
    outputReceipts: new Map(),
  };
  inventories.set(analysis, work);
  return work;
}

export function recordNativeOutputPage(
  analysis: DependencyAnalysisResult,
  config: string,
  semanticId: string,
  snapshot: NativeEvidenceSnapshot,
): void {
  const seal = sourceCompletenessSeal(analysis);
  if (seal === undefined) return;
  const { outputs } = endpointCompletions(analysis);
  try {
    const page =
      outputs.has(config) || snapshot.run !== 'completed'
        ? null
        : seal.reader.register(JSON.stringify(['output', config]), snapshot);
    outputs.set(
      config,
      page === null ? null : Object.freeze({ page, semanticId }),
    );
  } catch {
    outputs.set(config, null);
  }
}

export function recordOutputReceipt(
  analysis: DependencyAnalysisResult,
  receipt: OutputProjectionReceipt,
): void {
  if (workflowMode() === 'legacy') return;
  const { outputReceipts } = endpointCompletions(analysis);
  const config = receipt.generatedConfig;
  outputReceipts.set(
    config,
    outputReceipts.has(config)
      ? null
      : { receipt, digest: analysisHash(receipt) },
  );
}

export function isIssuedOutputReceipt(
  analysis: DependencyAnalysisResult,
  receipt: OutputProjectionReceipt,
): boolean {
  const work = inventories
    .get(analysis)
    ?.outputReceipts.get(receipt.generatedConfig);
  return work?.receipt === receipt && work.digest === analysisHash(receipt);
}

export function recordDeclarationEndpointWork(
  input: {
    analysis: DependencyAnalysisResult;
    files: ReadonlyMap<string, string>;
  },
  endpoint: { generatedConfig: string; sourceConfig: string },
  mapping?: DeclarationContextReceipt,
): void {
  if (workflowMode() === 'legacy') return;
  const { declarations } = endpointCompletions(input.analysis);
  const config = endpoint.generatedConfig;
  const staged = input.files.get(config);
  declarations.set(
    config,
    staged === undefined || declarations.has(config)
      ? null
      : Object.freeze({
          sourceConfig: endpoint.sourceConfig,
          staged: analysisHash(staged),
          mapping: mapping === undefined ? undefined : analysisHash(mapping),
        }),
  );
}
