import type { VueProjectSemanticIdentity } from '#checkers';
import type { DeclarationLoadingPlan } from '../../domain/analysis/declaration-governance';
import { shareVueExecutionInputs } from '../analysis-cache/vue-execution-inputs';
import { nativeFingerprint } from '../typescript-semantic/native-file-identity';

const loadingIdsByCoverage = new WeakMap<
  object,
  { fingerprint: string; ids: Map<string, string> }
>();

function declarationLoadingIdentity(
  declarationBaseId: string,
  declarationLoading: DeclarationLoadingPlan,
): string {
  let byPlan = loadingIdsByCoverage.get(declarationLoading.coverage);
  if (byPlan === undefined) {
    // All projects in this invocation share the same coverage index.
    byPlan = {
      fingerprint: nativeFingerprint(declarationLoading.coverage),
      ids: new Map(),
    };
    loadingIdsByCoverage.set(declarationLoading.coverage, byPlan);
  }
  const cacheKey = `${declarationBaseId}\0${declarationLoading.version}\0${declarationLoading.sourceConfig}\0${declarationLoading.purpose}`;
  const cached = byPlan.ids.get(cacheKey);
  if (cached !== undefined) return cached;
  const id = nativeFingerprint([
    declarationBaseId,
    { ...declarationLoading, coverage: byPlan.fingerprint },
  ]);
  byPlan.ids.set(cacheKey, id);
  return id;
}

export function withVueDeclarationLoading(
  identity: VueProjectSemanticIdentity,
  declarationLoading: DeclarationLoadingPlan,
): VueProjectSemanticIdentity {
  const existing = identity.declarationLoading;
  if (
    existing !== undefined &&
    existing.coverage === declarationLoading.coverage &&
    existing.version === declarationLoading.version &&
    existing.sourceConfig === declarationLoading.sourceConfig &&
    existing.purpose === declarationLoading.purpose
  )
    return identity;
  const declarationBaseId = identity.declarationBaseId ?? identity.id;
  const id = declarationLoadingIdentity(declarationBaseId, declarationLoading);
  if (id === identity.id) return identity;
  const scoped = { ...identity, declarationBaseId, declarationLoading, id };
  shareVueExecutionInputs(identity, scoped);
  return scoped;
}
