import type { DependencyAnalysisResult } from '../build-graph/types';
import type { EpochInputs } from './epoch-inputs';

interface GeneratedInputReceipt {
  readonly inputs: EpochInputs;
  readonly stagedFiles: Set<string>;
}
const inputsByAnalysis = new WeakMap<
  DependencyAnalysisResult,
  Map<string, GeneratedInputReceipt>
>();

export function retainGeneratedExecutionInputs(
  analysis: DependencyAnalysisResult,
  generatedConfig: string,
  inputs: EpochInputs,
  stagedFiles: readonly string[] = inputs.stagedFiles(),
): void {
  if (!inputs.hasReads && stagedFiles.length === 0) return;
  let byConfig = inputsByAnalysis.get(analysis);
  if (byConfig === undefined) {
    byConfig = new Map();
    inputsByAnalysis.set(analysis, byConfig);
  }
  const existing = byConfig.get(generatedConfig);
  if (existing === undefined) {
    inputs.compact();
    byConfig.set(generatedConfig, {
      inputs,
      stagedFiles: new Set(stagedFiles),
    });
    return;
  }
  existing.inputs.append(inputs);
  existing.inputs.compact();
  for (const file of stagedFiles) existing.stagedFiles.add(file);
}

export function generatedExecutionInputs(
  analysis: DependencyAnalysisResult | undefined,
  generatedConfig: string,
):
  | { readonly inputs: EpochInputs; readonly stagedFiles: ReadonlySet<string> }
  | undefined {
  return analysis && inputsByAnalysis.get(analysis)?.get(generatedConfig);
}
