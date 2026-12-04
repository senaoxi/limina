import { reserveEvidenceBytes } from '#utils/evidence-budget';
import { normalizeAbsolutePath } from '#utils/path';
import { workflowMode } from '#utils/workflow-mode';
import { statSync } from 'node:fs';

const MEMBER_OVERHEAD = 4096;
const DECLARATION_EXPANSION = 24;
const SOURCE_EXPANSION = 80;

export function reserveProgram(
  roots: readonly string[],
  virtual?: ReadonlyMap<string, string>,
  isMappingOnly = false,
): ProgramBudget {
  if (workflowMode() !== 'active') return undefined;
  let bytes = roots.length * MEMBER_OVERHEAD;
  const reservation = reserveEvidenceBytes('program', bytes);
  const seen = new Set<string>();
  const include = (file: string, overhead = MEMBER_OVERHEAD) => {
    if (seen.has(file)) return;
    const text = virtual?.get(normalizeAbsolutePath(file));
    const size =
      text === undefined
        ? (statSync(file, { throwIfNoEntry: false })?.size ?? 0)
        : Buffer.byteLength(text);
    bytes +=
      overhead +
      size *
        (/\.d\.[cm]?ts$/iu.test(file)
          ? DECLARATION_EXPANSION
          : SOURCE_EXPANSION);
    reservation.resize(bytes);
    seen.add(file);
  };
  try {
    if (!isMappingOnly) for (const file of roots) include(file, 0);
    return { include, release: reservation.release };
  } catch (error) {
    reservation.release();
    throw error;
  }
}

export type ProgramBudget =
  | { include(file: string): void; release(): void }
  | undefined;
