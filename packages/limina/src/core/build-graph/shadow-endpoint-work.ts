import { analysisHash } from '#utils/analysis-hash';
import { workflowMode } from '#utils/workflow-mode';
import type { DeclarationContextReceipt } from '../../domain/analysis/declaration-context';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import type { EvidencePage } from './evidence-reader';
import { sourceCompletenessSeal } from './source-completeness-seal';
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
}

const inventories = new WeakMap<DependencyAnalysisResult, EndpointWork>();

export function shadowEndpointCompletions(
  analysis: DependencyAnalysisResult,
): EndpointWork {
  const current = inventories.get(analysis);
  if (current !== undefined) return current;
  const work = { declarations: new Map(), outputs: new Map() };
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
  const { outputs } = shadowEndpointCompletions(analysis);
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

export function recordDeclarationEndpointWork(
  input: {
    analysis: DependencyAnalysisResult;
    files: ReadonlyMap<string, string>;
  },
  endpoint: { generatedConfig: string; sourceConfig: string },
  mapping?: DeclarationContextReceipt,
): void {
  if (workflowMode() !== 'shadow') return;
  const { declarations } = shadowEndpointCompletions(input.analysis);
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
