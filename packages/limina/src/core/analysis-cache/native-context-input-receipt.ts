import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import type { EpochInputs } from './epoch-inputs';

export interface NativeContextInputReceipt {
  readonly configPath: string;
  readonly inputs: EpochInputs;
  readonly stagedFiles?: readonly string[];
}

const receipts = new WeakMap<
  NativeEvidenceSnapshot,
  NativeContextInputReceipt
>();
const preserved = new WeakSet<NativeEvidenceSnapshot>();

export function recordNativeContextInputReceipt(
  snapshot: NativeEvidenceSnapshot,
  receipt: NativeContextInputReceipt,
): void {
  if (!preserved.has(snapshot)) receipts.set(snapshot, receipt);
}

export function preserveNativeContextInputReceipt(
  snapshot: NativeEvidenceSnapshot,
  receipt: NativeContextInputReceipt,
): void {
  recordNativeContextInputReceipt(snapshot, receipt);
  preserved.add(snapshot);
}

export function nativeContextInputReceipt(
  snapshot: NativeEvidenceSnapshot,
): NativeContextInputReceipt | undefined {
  return receipts.get(snapshot);
}
