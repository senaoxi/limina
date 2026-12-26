import {
  formatClippedOmissionSummary,
  renderSnapshotEntries,
} from './snapshot';
import {
  fitRenderedLinesToTerminal,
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

function canRenderFullSnapshot(options: {
  dimensions: FlowTerminalDimensions;
  fullLines: readonly string[];
  preferCompact: boolean;
}): boolean {
  return (
    !options.preferCompact &&
    isFitsRenderedLines(options.fullLines, options.dimensions, {
      reserveContext: true,
    })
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
  const full = renderSnapshotEntries(snapshot, spinnerFrameIndex, {
    compact: false,
  });
  const fullLines = toLineArray(full.bodyEntries, full.footerLine);

  if (
    canRenderFullSnapshot({
      dimensions,
      fullLines,
      preferCompact: shouldPreferCompact(snapshot),
    })
  ) {
    return fitRenderedLinesToTerminal(fullLines, dimensions, {
      omittedLines: false,
    });
  }

  const compact = renderSnapshotEntries(snapshot, spinnerFrameIndex, {
    compact: true,
  });
  const compactLines = toLineArray(compact.bodyEntries, compact.footerLine);
  return fitRenderedLinesToTerminal(compactLines, dimensions, {
    omissionSummary: (visibleBodyLineCount) =>
      formatClippedOmissionSummary({
        bodyEntries: compact.bodyEntries,
        snapshot,
        visibleBodyLineCount,
      }),
    omittedLines: false,
  });
}
