import { isDeepStrictEqual } from 'node:util';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import { previousCoverageEvidence } from '../analysis-cache/context-records';
import type { DiscoveryRecord } from '../analysis-cache/contracts';
import type { EpochInputs } from '../analysis-cache/epoch-inputs';
import { nativeContextInputReceipt } from '../analysis-cache/native-context-input-receipt';
import type { ProjectDependencyRequest } from './contracts';
import { retainNativeObservation } from './native-evidence-retention';
import {
  completedNativeEvidence,
  rebindNativeReferenceFacts,
} from './native-reference-facts';
import { registerNativeConfigContext } from './provider';
import type { ReferenceGraphFacts } from './reference-facts';
import { restoreCollectionContext } from './semantic-facts';

// Resident blocks issue a fresh snapshot root per invocation. Their frozen
// arrays can repeat, so remember only exact pairs that passed a full comparison.
// Neither side owns the other or keeps an execution receipt alive.
const equalParts = new WeakMap<object, WeakSet<object>>();

export function hasMatchingNativeEvidence(
  current: NativeEvidenceSnapshot,
  prior: NativeEvidenceSnapshot | undefined,
): boolean {
  if (!prior) return false;
  const keys = Object.keys(current) as (keyof NativeEvidenceSnapshot)[];
  if (keys.length !== Object.keys(prior).length) return false;
  for (const key of keys) {
    if (!Object.hasOwn(prior, key)) return false;
    const part = current[key];
    const previous = prior[key];
    if (part === previous) continue;
    if (!Array.isArray(part) || !Array.isArray(previous)) return false;
    const matches = equalParts.get(previous);
    if (matches?.has(part)) continue;
    if (!isDeepStrictEqual(part, previous)) return false;
    if (Object.isFrozen(previous) && Object.isFrozen(part)) {
      if (matches) matches.add(part);
      else equalParts.set(previous, new WeakSet([part]));
    }
  }
  return true;
}

// Only the compiler projection installs this pair. An adapter fallback can
// also have Native evidence, but it has a different observation contract.
export function captureNativeReferences(
  request: ProjectDependencyRequest,
  collection: ReferenceGraphFacts,
  key: string,
  reads: EpochInputs,
): DiscoveryRecord[] | undefined {
  const memo = request.caches?.referenceFacts?.get(key);
  const snapshot = collection.nativeEvidence;
  if (
    !snapshot ||
    memo?.facts !== collection ||
    memo.context?.nativeEvidence !== snapshot
  )
    return undefined;
  const receipt = nativeContextInputReceipt(snapshot);
  if (receipt?.configPath !== request.context.configPath) return undefined;
  // A partial compiler collection also publishes its resolution probes to the
  // caller. They already have a current-context replay path. Omit only shared
  // observations and keep any independent adapter or resource lookups.
  return reads.snapshot({ coveredBy: receipt.inputs });
}

export function resumeNativeReferences(
  request: ProjectDependencyRequest,
  prior: ReferenceGraphFacts,
  key: string,
  rebindReads: EpochInputs | undefined,
): ReferenceGraphFacts | undefined {
  const { caches } = request;
  if (!caches?.referenceFacts || caches.referenceFacts.has(key))
    return undefined;
  const context =
    caches.typeScriptSemanticFactsCache.get(key) ??
    restoreCollectionContext(request);
  const snapshot = context && completedNativeEvidence(context);
  if (
    !context ||
    !snapshot ||
    nativeContextInputReceipt(snapshot)?.configPath !==
      request.context.configPath
  )
    return undefined;

  // The current snapshot owns this invocation's execution inputs and any
  // archive binding. Only the immutable projection crosses the boundary.
  const original = rebindReads ? previousCoverageEvidence(context) : snapshot;
  if (!original || !hasMatchingNativeEvidence(original, prior.nativeEvidence))
    return undefined;
  const facts = rebindReads
    ? rebindReads.collect(() =>
        rebindNativeReferenceFacts(context, request.context, snapshot, prior),
      )
    : { ...prior, nativeEvidence: snapshot };
  if (!facts) return undefined;
  caches.typeScriptSemanticFactsCache.set(key, context);
  registerNativeConfigContext(request, context);
  retainNativeObservation(caches, snapshot);
  caches.referenceFacts.set(key, { context, facts });
  return facts;
}
