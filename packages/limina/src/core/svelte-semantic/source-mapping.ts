import { normalizeAbsolutePath } from '#utils/path';
import { decodedMappings, type TraceMap } from '@jridgewell/trace-mapping';
import { getLine, type ImportRecord } from '../import-analysis/records';

export type SvelteGeneratedRangeMapping =
  | { kind: 'mapped'; range: { end: number; start: number } }
  | { kind: 'source-map-mismatch'; reason: string }
  | { kind: 'unmapped' };

export function mapGeneratedRange(options: {
  generatedLineStarts: readonly number[];
  generatedRecord: ImportRecord;
  sourceFilePath: string;
  sourceLineStarts: readonly number[];
  trace: TraceMap;
}): SvelteGeneratedRangeMapping {
  const { generatedLineStarts, generatedRecord, sourceLineStarts, trace } =
    options;
  const { sourceStart, sourceEnd } = generatedRecord.locator;
  const mappings = decodedMappings(trace);
  let first: number | undefined;
  let previous: number | undefined;
  let hasUnmapped = false;
  let isContiguous = true;
  for (let offset = sourceStart; offset < sourceEnd; offset++) {
    const line = getLine(generatedLineStarts, offset) - 1;
    const column = offset - generatedLineStarts[line]!;
    const segment = mappings[line]?.find((entry) => entry[0] === column);
    if (segment === undefined || segment.length < 4) {
      hasUnmapped = true;
      continue;
    }
    const source = trace.resolvedSources[segment[1]!];
    if (
      source === undefined ||
      normalizeAbsolutePath(source) !== options.sourceFilePath
    ) {
      return {
        kind: 'source-map-mismatch',
        reason:
          'Svelte dependency mapping crossed into a different source file.',
      };
    }
    const start = sourceLineStarts[segment[2]!];
    if (start === undefined) {
      return {
        kind: 'source-map-mismatch',
        reason: 'Svelte dependency mapping referenced an invalid source line.',
      };
    }
    const original = start + segment[3]!;
    first ??= original;
    if (previous !== undefined && original - previous !== 1)
      isContiguous = false;
    previous = original;
  }
  if (first === undefined || previous === undefined)
    return { kind: 'unmapped' };
  if (hasUnmapped) {
    return {
      kind: 'source-map-mismatch',
      reason:
        'Svelte dependency range was only partially covered by explicit source-map segments.',
    };
  }
  if (!isContiguous) {
    return {
      kind: 'source-map-mismatch',
      reason: 'Svelte dependency mapping was not monotonic and contiguous.',
    };
  }
  return { kind: 'mapped', range: { end: previous + 1, start: first } };
}
