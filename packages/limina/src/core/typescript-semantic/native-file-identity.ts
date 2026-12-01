import { analysisHash } from '#utils/analysis-hash';
import { readAnalysisInput } from '#utils/analysis-input';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import { readPhysicalFileBinding } from '#utils/physical-file-identity';
import { createHash } from 'node:crypto';
import type ts from 'typescript';
import type { NativeFileIdentity } from '../../domain/analysis/native-coverage';
import { isPublishedNativeData } from '../../domain/analysis/native-evidence-freeze';

const fingerprints = new WeakMap<object, string>();
const recordScopes: WeakMap<object, Record<string, unknown>>[] = [];

export function withNativeFingerprintRecords<T>(collect: () => T): T {
  recordScopes.push(new WeakMap());
  try {
    return collect();
  } finally {
    recordScopes.pop();
  }
}

export function nativeFingerprint(value: unknown): string {
  if (typeof value === 'string') return analysisHash(value);
  // Schema decoding may change object insertion order; ordered roots/references
  // still retain array order. A proof identity must survive a JSON round trip.
  const isImmutable = isPublishedNativeData(value);
  const previous = isImmutable ? fingerprints.get(value) : undefined;
  if (previous !== undefined) return previous;
  const fingerprint = createHash('sha256')
    .update(JSON.stringify(value, canonicalFields))
    .digest('hex');
  if (isImmutable) fingerprints.set(value, fingerprint);
  return fingerprint;
}

const sourceVersions = new WeakMap<
  ts.SourceFile,
  { text: string; version: string }
>();

// Callback resolution, syntax capture and inventory inspect the same Program source.
export function nativeSourceTextVersion(
  text: string,
  source?: ts.SourceFile,
): string {
  if (source === undefined || source.text !== text) return analysisHash(text);
  const cached = sourceVersions.get(source);
  if (cached?.text === text) return cached.version;
  const version = analysisHash(text);
  sourceVersions.set(source, { text, version });
  return version;
}

function canonicalFields(_key: string, value: unknown): unknown {
  if (!isRecord(value)) return value;
  const records = recordScopes.at(-1);
  const canReuse = records !== undefined && isPublishedNativeData(value);
  const previous = canReuse ? records.get(value) : undefined;
  if (previous !== undefined) return previous;
  const ordered = Object.fromEntries(
    Object.entries(value).sort(([left], [right]) =>
      compareCodeUnits(left, right),
    ),
  );
  // Shared nested proofs can occur beneath different (uncached) wrapper arrays.
  if (canReuse) records.set(value, ordered);
  return ordered;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function hasSameNativeFileBinding(
  previous: NativeFileIdentity,
  current: NativeFileIdentity,
): boolean {
  if (previous.lexicalPath !== current.lexicalPath) return false;
  const prior = previous.physical;
  const actual = current.physical;
  return prior.state === 'verified' && actual.state === 'verified'
    ? prior.evidenceId === actual.evidenceId &&
        prior.canonicalId === actual.canonicalId
    : nativeFingerprint(prior) === nativeFingerprint(actual);
}

/**
 * A lexical path is not proof of physical identity. In particular, a missing
 * output or an unreadable symlink must not acquire membership by its spelling.
 */
export function observeNativeFileIdentity(
  fileName: string,
  inputVersion: string,
): NativeFileIdentity {
  const lexicalPath = normalizeAbsolutePath(fileName);
  const receipt = readAnalysisInput(
    lexicalPath,
    () => readPhysicalFileBinding(lexicalPath),
    'file-binding',
  );
  return {
    lexicalPath,
    physical:
      receipt.state === 'unavailable'
        ? receipt
        : {
            state: 'verified',
            canonicalId: receipt.canonicalId,
            inputVersion,
            // Membership is a path/inode fact. Content and metadata remain
            // independent replayed inputs, rather than changing the entire
            // configuration universe after an unrelated source body edit.
            evidenceId: nativeFingerprint([
              lexicalPath,
              receipt.canonicalPath,
              receipt.canonicalId,
            ]),
          },
  };
}
