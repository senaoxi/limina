import { analysisHash } from '#utils/analysis-hash';
import { currentProfile } from '../application/analysis/observability';
import {
  type CompressedEvidencePage,
  compressEvidenceBytes,
  decodeEvidencePage,
} from '../core/analysis-cache/compressed-evidence-page';
import { serializeEvidence } from '../core/analysis-cache/evidence-encoding';
import type { OwnerSourceModuleSet } from '../source-check/knip/unused/types';

type Members = Pick<OwnerSourceModuleSet, 'files' | 'projects'>;

export interface KnipMemberPage {
  readonly bytes: string;
  readonly compression: CompressedEvidencePage['compression'];
  readonly expandedLength: number;
}
export type KnipMemberPages = Record<string, KnipMemberPage>;
export interface KnipOwnerInput
  extends Pick<OwnerSourceModuleSet, 'owner' | 'ownerIdentity'> {
  readonly version: string;
  readonly page?: KnipMemberPage;
}

// A page carries paths and their compiler contexts only. The manifest,
// content evidence and execution receipts always come from the current read.
function version(target: string, page: KnipMemberPage): string {
  return analysisHash([
    target,
    page.compression,
    page.expandedLength,
    page.bytes,
  ]);
}

export function projectKnipOwner({
  owner,
  ownerIdentity,
  files,
  projects,
}: OwnerSourceModuleSet): KnipOwnerInput {
  const raw = serializeEvidence({ files, projects } satisfies Members);
  const { bytes, compression, expandedLength } = compressEvidenceBytes(
    raw,
    undefined,
  );
  if (!Buffer.isBuffer(bytes))
    throw new Error('Expected an in-memory Knip page.');
  const page = { bytes: bytes.toString('base64'), compression, expandedLength };
  return { owner, ownerIdentity, page, version: version(ownerIdentity, page) };
}

export function knownKnipMembers(
  pages: KnipMemberPages | undefined,
): ReadonlyMap<string, string> | undefined {
  if (!pages) return undefined;
  return new Map(
    Object.entries(pages).map(([target, page]) => [
      target,
      version(target, page),
    ]),
  );
}

export function readKnipMembers(
  inputs: readonly KnipOwnerInput[],
  previous: KnipMemberPages | undefined,
): {
  modules: OwnerSourceModuleSet[];
  pages: KnipMemberPages;
  changed: boolean;
} {
  let transferred = 0;
  const pages: KnipMemberPages = {};
  const modules = inputs.map(
    ({ owner, ownerIdentity, page, version: current }) => {
      const resolved = page ?? previous?.[ownerIdentity];
      // Never decode a persisted page on its own authority. The daemon has
      // compared its exact bytes against the plan for the current graph.
      if (!resolved || current !== version(ownerIdentity, resolved))
        throw new Error(
          `Missing or mismatched Knip members for ${ownerIdentity}.`,
        );
      if (page) transferred++;
      pages[ownerIdentity] = resolved;
      const { files, projects } = decodeEvidencePage<Members>({
        ...resolved,
        bytes: Buffer.from(resolved.bytes, 'base64'),
      });
      return { owner, ownerIdentity, files, projects };
    },
  );
  currentProfile()?.metric(
    'governance.source.knip.members-transferred',
    ['invocation'],
    'items',
    transferred,
  );
  return {
    modules,
    pages,
    changed:
      transferred > 0 || Object.keys(previous ?? {}).length !== inputs.length,
  };
}
