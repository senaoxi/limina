import type { DiscoveryRecord } from '../analysis-cache/contracts';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import { nativeContextInputReceipt } from '../analysis-cache/native-context-input-receipt';
import { peekVueExecutionInputs } from '../analysis-cache/vue-execution-inputs';
import { vueModuleOwnerVersion } from '../analysis-cache/vue-record-state';
import { managedOutputLookupIdentity } from '../import-graph/managed-output-provider';
import type { ProjectDependencyRequest } from './contracts';
import { completedNativeEvidence } from './native-reference-facts';
import { withDeclarationLoading } from './provider';
import type { ReferenceGraphFacts } from './reference-facts';
import { vueDependencyVersion } from './resident-collection';
import { hasMatchingNativeEvidence } from './resident-native';
import {
  getReusableCoverageBoundedContext,
  projectDependencyFactsKey,
  restoreCollectionContext,
  retainReusableCoverageBoundedContext,
} from './semantic-facts';

export type FrameworkReferenceProof = {
  readonly reads: readonly DiscoveryRecord[];
} & (
  | {
      readonly family: 'vue';
      readonly version: string;
      readonly moduleOwners?: string;
    }
  | { readonly family: 'astro' | 'svelte' }
);

// The enclosing project entry binds roots, compiler options, coverage and
// package ownership. Adapter reads still need their own, replayable evidence.
export function captureFrameworkReferences(
  input: ProjectDependencyRequest,
  collection: ReferenceGraphFacts,
  observations: EpochInputs,
  publish: (proof: FrameworkReferenceProof) => void,
): void {
  const analysis = input.caches?.analysisCache;
  if (
    !analysis ||
    input.compilationObligationScope !== 'generated-declaration-project-v1' ||
    input.purpose ||
    input.runtimeSourceResolver ||
    managedOutputLookupIdentity(input.managedOutputLookup) === undefined ||
    collection.dependencies.some((row) => row.supplementalAssessment)
  )
    return;
  const { family } = input.context.semanticAuthority;
  if (family === 'vue') {
    const request = withDeclarationLoading(input);
    const identity = request.context.vueSemanticIdentity;
    if (
      !identity ||
      collection.nativeEvidence ||
      !analysis.vue.supports(identity)
    )
      return;
    // The Vue provider rebinds its own compiler observations on graph
    // admission. Exclude only receipts shared with that exact subscription.
    const reads = observations.snapshot({
      coveredBy: peekVueExecutionInputs(identity),
    });
    if (reads)
      analysis.vue.afterCapture(identity, (record) => {
        if (record.complete)
          publish({
            family,
            version: vueDependencyVersion(request, record),
            moduleOwners: vueModuleOwnerVersion(identity, record, reads),
            reads,
          });
      });
    return;
  }
  if ((family !== 'astro' && family !== 'svelte') || !collection.nativeEvidence)
    return;
  const receipt = nativeContextInputReceipt(collection.nativeEvidence);
  if (receipt?.configPath !== input.context.configPath) return;
  const reads = observations.snapshot({ coveredBy: receipt.inputs });
  if (reads) publish({ family, reads });
}

export function resumeFrameworkReferences(
  request: ProjectDependencyRequest,
  prior: ReferenceGraphFacts,
  proof: FrameworkReferenceProof,
): { reads: EpochInputs; collection: ReferenceGraphFacts } | undefined {
  const caches = request.caches;
  const analysis = caches?.analysisCache;
  if (
    !caches ||
    !analysis ||
    request.context.semanticAuthority.family !== proof.family
  )
    return undefined;
  const reads = new EpochInputs(analysis.inputs);
  const replay = analysis.configReads.replay();
  if (!reads.validateSynchronous(proof.reads, replay)) return undefined;
  if (proof.family === 'vue') {
    const scoped = withDeclarationLoading(request);
    const identity = scoped.context.vueSemanticIdentity;
    if (!identity) return undefined;
    const record = replay.runBindings(() =>
      analysis.vue.restoreGraphRecord(identity, proof.moduleOwners),
    );
    return record?.complete &&
      scoped.importAnalysis.restoreVueGraphFacts?.(identity) &&
      vueDependencyVersion(scoped, record) === proof.version
      ? { reads, collection: { ...prior } }
      : undefined;
  }

  // Astro and Svelte each own a separate native compiler inventory. Never
  // publish its detached copy as current compiler authority.
  const key = projectDependencyFactsKey(request);
  const context =
    caches.typeScriptSemanticFactsCache.get(key) ??
    getReusableCoverageBoundedContext(request) ??
    restoreCollectionContext(request);
  const snapshot = context && completedNativeEvidence(context);
  const receipt = snapshot && nativeContextInputReceipt(snapshot);
  if (
    !context ||
    !snapshot ||
    receipt?.configPath !== request.context.configPath ||
    snapshot.contexts.length !== 1 ||
    !hasMatchingNativeEvidence(snapshot, prior.nativeEvidence)
  )
    return undefined;
  reads.append(receipt.inputs);
  caches.typeScriptSemanticFactsCache.set(key, context);
  retainReusableCoverageBoundedContext(request, context);
  return { reads, collection: { ...prior, nativeEvidence: snapshot } };
}
