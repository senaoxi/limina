import { buildLineStarts, type ImportRecord } from '../import-analysis/records';
import {
  type CompilerCandidate,
  projectCompilerCandidate,
  type ProjectionFailure,
  type ProjectionInput,
} from './compiler-candidate';
import {
  createMappedSourceRecord,
  type GeneratedSemanticDependency,
  rangeIdentity,
} from './generated-dependencies';

export type StrictBackprojection =
  | { kind: 'mapped'; sourceRecord: ImportRecord }
  | { kind: 'source-map-ambiguity' }
  | { kind: 'source-map-mismatch'; reason: string }
  | { kind: 'unmapped' };

interface StrictSourceMapper {
  toSourceRange(
    start: number,
    end: number,
    isFallbackToAnyMatch: boolean,
  ): Iterable<readonly [number, number, unknown, unknown]>;
}

function collectRanges(mapper: StrictSourceMapper, from: number, to: number) {
  const byIdentity = new Map<string, { start: number; end: number }>();
  for (const [start, end] of mapper.toSourceRange(from, to, false))
    byIdentity.set(rangeIdentity(start, end), { start, end });
  return byIdentity;
}

function validateRange(
  start: number,
  end: number,
  sourceText: string,
): string | null {
  if (![start, end].every(Number.isInteger))
    return 'Strict source-map projection returned non-integer source offsets.';
  if (start < 0 || end <= start)
    return 'Strict source-map projection returned an unordered source range.';
  return end > sourceText.length
    ? 'Strict source-map projection escaped the current source snapshot.'
    : null;
}

export function strictBackprojectVolarDependency(options: {
  dependency: GeneratedSemanticDependency;
  mapper: StrictSourceMapper;
  sourceFilePath: string;
  sourceText: string;
  getLineStarts?: () => readonly number[];
}): StrictBackprojection {
  const { dependency, mapper, sourceFilePath, sourceText } = options;
  const { sourceStart, sourceEnd } = dependency.record.locator;
  let ranges = collectRanges(mapper, sourceStart, sourceEnd);
  if (ranges.size === 0)
    ranges = collectRanges(mapper, sourceStart + 1, sourceEnd - 1);
  if (ranges.size === 0) return { kind: 'unmapped' };
  if (ranges.size > 1) return { kind: 'source-map-ambiguity' };
  const range = ranges.values().next().value!;
  const reason = validateRange(range.start, range.end, sourceText);
  if (reason !== null) return { kind: 'source-map-mismatch', reason };
  return {
    kind: 'mapped',
    sourceRecord: createMappedSourceRecord(
      dependency.record,
      range,
      sourceFilePath,
      options.getLineStarts?.() ?? buildLineStarts(sourceText),
    ),
  };
}

export function collectVolarCandidates(
  input: ProjectionInput & {
    framework: 'vue' | 'astro';
    dependencies: readonly GeneratedSemanticDependency[];
    mapper: StrictSourceMapper;
    sourceText: string;
  },
): ProjectionFailure | { candidates: CompilerCandidate[]; kind: 'supported' } {
  const { dependencies, framework, mapper, sourceText, filePath } = input;
  const candidates: CompilerCandidate[] = [];
  let lineStarts: number[] | undefined;
  const getLineStarts = () => (lineStarts ??= buildLineStarts(sourceText));
  for (const dependency of dependencies) {
    const projection =
      framework === 'vue' &&
      dependency.literal !== null &&
      dependency.literal.pos < 0
        ? ({ kind: 'unmapped' } as const)
        : strictBackprojectVolarDependency({
            dependency,
            mapper,
            sourceText,
            sourceFilePath: filePath,
            getLineStarts,
          });
    const candidate = projectCompilerCandidate(input, dependency, projection);
    if (candidate === null) continue;
    if ('kind' in candidate) return candidate;
    candidates.push(candidate);
  }
  return { candidates, kind: 'supported' };
}
