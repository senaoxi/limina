import {
  type EvidenceReservation,
  reserveEvidenceBytes,
} from '#utils/evidence-budget';
import { workflowMode } from '#utils/workflow-mode';
import { types } from 'node:util';
import { serialize } from 'node:v8';
import { isPublishedNativeData } from '../../domain/analysis/native-evidence-freeze';

type Encoding = 'v8' | 'json' | 'data';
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

function preflight(
  value: unknown,
  format: Encoding,
  budget: EvidenceReservation,
) {
  const seen = new WeakMap<object, number>();
  const isBinary = format === 'v8';
  const isTagged = format === 'data';
  const unit = isBinary ? 4 : 12;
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
      const size = typeof item === 'string' ? unit * item.length + 16 : 48;
      charge(isTagged ? size + 128 : size);
      return;
    }
    const prior = seen.get(item);
    if (prior !== undefined) {
      charge(prior);
      return;
    }
    const isPublished = isPublishedNativeData(item);
    const start = bytes;
    charge(128);
    seen.set(item, 16);
    if (types.isProxy(item)) return;
    if (isPublished && Array.isArray(item)) {
      charge(16 * item.length);
      for (const entry of item) visit(entry);
    } else if (format !== 'json' && types.isMap(item)) {
      Map.prototype.forEach.call(item, (entry: unknown, key: unknown) => {
        visit(key);
        visit(entry);
      });
    } else if (format !== 'json' && types.isSet(item)) {
      Set.prototype.forEach.call(item, visit);
    } else if (ArrayBuffer.isView(item) || types.isAnyArrayBuffer(item)) {
      charge(storageBytes(item) * (isBinary ? 2 : 24));
    } else {
      const isArray = Array.isArray(item);
      if (isArray) charge(16 * item.length);
      const keys =
        isTagged && !isArray
          ? Object.getOwnPropertyNames(item)
          : Object.keys(item);
      for (const key of keys) {
        if (!isArray || isBinary) charge(16 + unit * key.length);
        visit(
          isPublished
            ? (item as Record<string, unknown>)[key]
            : Object.getOwnPropertyDescriptor(item, key)?.value,
        );
      }
    }
    if (!isBinary) seen.set(item, bytes - start);
  }

  visit(value);
}

export function withEvidenceEncoding<T>(
  value: unknown,
  format: Encoding,
  encode: (budget?: EvidenceReservation) => T,
): T {
  if (workflowMode() !== 'active') return encode();
  const budget = reserveEvidenceBytes('encode', chunk);
  try {
    preflight(value, format, budget);
    return encode(budget);
  } finally {
    budget.release();
  }
}

export function serializeEvidence(value: unknown): Buffer {
  return withEvidenceEncoding(value, 'v8', (budget) => {
    const raw = serialize(value);
    budget?.resize(raw.byteLength);
    return raw;
  });
}
