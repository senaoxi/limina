import { createAmbientTypeEvidence } from '../type-evidence/ambient-symbol';
import type { TypeEvidenceGenerationCache } from '../type-evidence/cache';
export function memoizedNativeAmbientEvidence(
  cache: TypeEvidenceGenerationCache,
): typeof createAmbientTypeEvidence {
  return (symbol, tsModule) =>
    cache.getOrCreateAmbientSymbolEvidence(symbol, () =>
      createAmbientTypeEvidence(symbol, tsModule),
    );
}
