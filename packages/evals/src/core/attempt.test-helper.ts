import type { ModelProfile } from './model-profile.ts';
import type { AttemptRecord } from './run-store.ts';

export const evidenceKinds = [
  'fixture',
  'start',
  'final',
  'trace',
  'assertions',
] as const;

export function activation(
  installed: AttemptRecord['activation']['installed'] = 'unknown',
): AttemptRecord['activation'] {
  return { installed, discovered: 'unknown', used: 'unknown' };
}

export function campaignEvidence(
  kind: (typeof evidenceKinds)[number],
  profile: ModelProfile,
  isUnverified = false,
) {
  if (kind !== 'trace')
    return JSON.stringify({ syntheticOfflineEvidence: true });
  return JSON.stringify({
    evidence: {
      status: isUnverified ? 'partial' : 'complete',
      modelProfileId: profile.id,
      observedModelIds: [
        isUnverified ? 'another-model' : profile.canonicalModelId,
      ],
    },
  });
}
