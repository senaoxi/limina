import { appendRecords } from '#utils/collections';
import {
  type EvidenceReservation,
  reserveEvidenceBytes,
} from '#utils/evidence-budget';
import { workflowMode } from '#utils/workflow-mode';
import {
  type CompressedEvidencePage,
  compressEvidenceBytes,
  decodeEvidencePage,
} from '../analysis-cache/compressed-evidence-page';
import { serializeEvidence } from '../analysis-cache/evidence-encoding';
import { retainEvidenceReservation } from '../analysis-cache/evidence-scope';
import type { DependencyAnalysisResult } from './types';

export function joinEvidenceDiagnostics(
  details: Iterable<string>,
  isDistinct = false,
): string {
  const budget =
    workflowMode() === 'active'
      ? reserveEvidenceBytes('diagnostic', 0)
      : undefined;
  const seen = isDistinct ? new Set<string>() : undefined;
  const messages: string[] = [];
  let bytes = 0;
  try {
    for (const detail of details) {
      if (seen?.has(detail)) continue;
      bytes += 64 + 4 * (detail.length + 2);
      budget?.resize(bytes);
      seen?.add(detail);
      messages.push(detail);
    }
    return messages.join('\n\n');
  } finally {
    budget?.release();
  }
}

export function archiveAnalysisDiagnostics(
  analysis: DependencyAnalysisResult,
): void {
  const messages = analysis.diagnostics;
  if (workflowMode() !== 'active' || messages.length < 512) return;
  const pages: CompressedEvidencePage[] = [];
  let total = 0;
  let start = 0;
  let size = 0;
  let retained = 0;
  const budget = reserveEvidenceBytes('diagnostic', 0);
  try {
    for (const [index, message] of messages.entries()) {
      size += 32 + 2 * message.length;
      if (size < 256 * 1024 && index + 1 < messages.length) continue;
      budget.resize(retained + 8 * (index + 1 - start));
      const batch = messages.slice(start, index + 1);
      const page = compressEvidenceBytes(serializeEvidence(batch), undefined);
      retained += Buffer.isBuffer(page.bytes)
        ? page.bytes.buffer.byteLength
        : page.bytes.byteLength;
      budget.resize(retained);
      pages.push(page);
      total += size;
      size = 0;
      start = index + 1;
    }
    attachDiagnostics(analysis, pages, total, retained, budget);
  } catch (error) {
    budget.release();
    throw error;
  }
}

function attachDiagnostics(
  analysis: DependencyAnalysisResult,
  pages: CompressedEvidencePage[],
  size: number,
  retained: number,
  reservation: EvidenceReservation,
): void {
  let current: string[];
  Object.defineProperty(analysis, 'diagnostics', {
    enumerable: true,
    configurable: true,
    get() {
      if (pages.length === 0) return current;
      const budget = reserveEvidenceBytes(
        'diagnostic',
        lease.isHeld ? size : size + retained,
      );
      try {
        const result: string[] = [];
        for (const page of pages)
          appendRecords(result, decodeEvidencePage<string[]>(page));
        if (pages.length > 0) {
          current = result;
          pages.length = 0;
          lease.release();
        }
        return current;
      } finally {
        budget.release();
      }
    },
    set(value: string[]) {
      if (Object.isFrozen(analysis))
        throw new TypeError('Frozen analysis diagnostics.');
      current = value;
      pages.length = 0;
      lease.release();
    },
  });
  const lease = retainEvidenceReservation(reservation);
}
