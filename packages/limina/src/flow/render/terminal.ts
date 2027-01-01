import {
  formatClippedOmissionSummary,
  isFullSnapshotExceedingLogicalLines,
  renderSnapshotEntries,
} from './snapshot';
import {
  fitRenderedLinesToTerminal,
  getRenderedLineLimit,
  isFitsRenderedLines,
} from './terminal-fit';
import type { FlowRenderSnapshot, FlowTerminalDimensions } from './types';

export {
  fitRenderedLinesToTerminal,
  isFitsRenderedLines as fitsRenderedLines,
  type FitRenderedLinesOptions,
} from './terminal-fit';

function shouldPreferCompact(snapshot: FlowRenderSnapshot): boolean {
  return (
    snapshot.compactMode === 'check-flow' && snapshot.outroMessage !== undefined
  );
}

function toLineArray(
  entries: readonly { line: string }[],
  footerLine: string | undefined,
): string[] {
  const lines = entries.map((entry) => entry.line);
  return footerLine === undefined ? lines : [...lines, footerLine];
}

export function renderSnapshotLinesForTerminal(
  snapshot: FlowRenderSnapshot,
  spinnerFrameIndex: number,
  dimensions: FlowTerminalDimensions,
): string[] {
  if (!shouldPreferCompact(snapshot)) {
    const fullLineLimit = getRenderedLineLimit(dimensions, {
      reserveContext: true,
    });
    const isDefinitelyOverflowing =
      fullLineLimit !== undefined &&
      isFullSnapshotExceedingLogicalLines(snapshot, fullLineLimit);
    if (!isDefinitelyOverflowing) {
      const full = renderSnapshotEntries(snapshot, spinnerFrameIndex, {
        compact: false,
      });
      const fullLines = toLineArray(full.bodyEntries, full.footerLine);
      if (
        isFitsRenderedLines(fullLines, dimensions, { reserveContext: true })
      ) {
        return fitRenderedLinesToTerminal(fullLines, dimensions, {
          omittedLines: false,
        });
      }
    }
  }

  const compactLineLimit = getRenderedLineLimit(dimensions);
  const compact = renderSnapshotEntries(snapshot, spinnerFrameIndex, {
    compact: true,
    maxFormattedBodyLines: compactLineLimit,
  });
  const compactLines = toLineArray(compact.bodyEntries, compact.footerLine);
  const isTruncatedBody =
    compact.totalBodyEntryCount !== undefined &&
    compact.totalBodyEntryCount > compact.bodyEntries.length;
  return fitRenderedLinesToTerminal(compactLines, dimensions, {
    omissionSummary: (visibleBodyLineCount) =>
      formatClippedOmissionSummary({
        bodyEntries: compact.bodyEntries,
        overflowRootIndices: compact.overflowRootIndices,
        snapshot,
        totalBodyEntryCount: compact.totalBodyEntryCount,
        visibleBodyLineCount,
      }),
    omittedLines: isTruncatedBody,
  });
}
