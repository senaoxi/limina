import {
  type EvidenceReservation,
  reserveEvidenceBytes,
} from '#utils/evidence-budget';
import { workflowMode } from '#utils/workflow-mode';
import { types } from 'node:util';
import { serialize } from 'node:v8';
import { isPublishedNativeData } from '../../domain/analysis/native-evidence-freeze';

const chunk = 65_536;
const typedArray = Object.getPrototypeOf(Uint8Array.prototype) as object;

function storageBytes(value: object): number {
  const prototype = types.isDataView(value)
    ? DataView.prototype
    : ArrayBuffer.isView(value)
      ? typedArray
      : types.isSharedArrayBuffer(value)
        ? SharedArrayBuffer.prototype
        : ArrayBuffer.prototype;
  return Object.getOwnPropertyDescriptor(prototype, 'byteLength')!.get!.call(
    value,
  ) as number;
}

function preflight(value: unknown, budget: EvidenceReservation) {
  const seen = new WeakSet<object>();
  let bytes = 0;
  let capacity = chunk;

  function charge(count: number) {
    bytes += count;
    if (bytes <= capacity) return;
    capacity = Math.ceil(bytes / chunk) * chunk;
    budget.resize(capacity);
  }

  function visit(item: unknown): void {
    if (item === null || typeof item !== 'object') {
      charge(typeof item === 'string' ? 4 * item.length + 16 : 48);
      return;
    }
    if (seen.has(item)) {
      charge(16);
      return;
    }
    const isPublished = isPublishedNativeData(item);
    charge(128);
    seen.add(item);
    if (types.isProxy(item)) return;
    if (isPublished && Array.isArray(item)) {
      charge(16 * item.length);
      for (const entry of item) visit(entry);
    } else if (types.isMap(item)) {
      Map.prototype.forEach.call(item, (entry: unknown, key: unknown) => {
        visit(key);
        visit(entry);
      });
    } else if (types.isSet(item)) {
      Set.prototype.forEach.call(item, visit);
    } else if (ArrayBuffer.isView(item) || types.isAnyArrayBuffer(item)) {
      charge(storageBytes(item) * 2);
    } else {
      if (Array.isArray(item)) charge(16 * item.length);
      const keys = Object.keys(item);
      for (const key of keys) {
        charge(16 + 4 * key.length);
        visit(
          isPublished
            ? (item as Record<string, unknown>)[key]
            : Object.getOwnPropertyDescriptor(item, key)?.value,
        );
      }
    }
  }

  visit(value);
}

export function serializeEvidence(value: unknown): Buffer {
  if (workflowMode() !== 'active') return serialize(value);
  const budget = reserveEvidenceBytes('encode', chunk);
  try {
    preflight(value, budget);
    const raw = serialize(value);
    budget.resize(raw.byteLength);
    return raw;
  } finally {
    budget.release();
  }
}
