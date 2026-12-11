import { workflowMode } from '#utils/workflow-mode';
import type { NativeEvidenceContext } from '../../domain/analysis/native-context';
import type { EvidencePage } from './evidence-reader';
import type { NativeAnalysisEvidence } from './native-analysis-evidence';
import {
  nativeAnalysisContexts,
  nativeEvidenceEntries,
} from './native-analysis-payload';
import { sourceCompletenessSeal } from './source-completeness-seal';
import type { DependencyAnalysisResult } from './types';

export interface ProjectionSource {
  readonly entry: NativeAnalysisEvidence;
  readonly context: NativeEvidenceContext;
}

export function projectionSources(
  analysis: DependencyAnalysisResult,
): ReadonlyMap<string, readonly ProjectionSource[]> {
  const byConfig = new Map<string, ProjectionSource[]>();
  for (const entry of nativeEvidenceEntries(analysis))
    for (const context of nativeAnalysisContexts(entry)) {
      if (
        context.authority.phase !== 'locked' ||
        context.authority.family !== 'typescript' ||
        context.inputs.config !== context.inputs.sourceConfig
      )
        continue;
      const config = context.inputs.config;
      const source = { entry, context };
      const members = byConfig.get(config);
      if (members === undefined) byConfig.set(config, [source]);
      else members.push(source);
    }
  return byConfig;
}

export async function withProjectionEvidence(
  analysis: DependencyAnalysisResult,
  sources: Iterable<ProjectionSource>,
  consume: () => undefined,
): Promise<'consumed' | 'unavailable'> {
  if (workflowMode() !== 'active') {
    consume();
    return 'consumed';
  }
  const source = sourceCompletenessSeal(analysis);
  const selected = new Map<EvidencePage, NativeAnalysisEvidence>();
  for (const { entry, context } of sources) {
    const page = source?.pageByContext.get(context.id);
    if (
      page === undefined ||
      page.endpoint !== context.inputs.config ||
      !source?.reader.isBound(page, entry)
    )
      return 'unavailable';
    selected.set(page, entry);
  }
  if (source === undefined || selected.size === 0) {
    consume();
    return 'consumed';
  }
  const isVerified = await source.reader.verify(
    { pages: selected.keys().toArray(), purpose: 'projection' },
    (view) => {
      for (const [page, entry] of selected)
        if (!view.matches(page, entry)) return false;
      consume();
      return true;
    },
  );
  return isVerified ? 'consumed' : 'unavailable';
}
