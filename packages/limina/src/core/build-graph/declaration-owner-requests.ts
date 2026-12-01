import { compareCodeUnits } from '#utils/collections';
import type { DeclarationCandidateRequest } from '../../domain/analysis/declaration-context';
import type { DeclarationCompilationEvidence } from '../../domain/analysis/declaration-governance';
import { DeclarationObservationUnavailable } from '../declaration-governance/candidate';

type Origin = DeclarationCompilationEvidence['requestOrigins'][number];

/**
 * Compare direct requests issued under the selected compilation context.
 */
export function validateSelectedDeclarationRequests(
  selection: {
    sourceConfig: string;
    checker: string;
    requests: readonly DeclarationCandidateRequest[];
  },
  files: ReadonlySet<string>,
  evidence: readonly DeclarationCompilationEvidence[],
  fileKey: (file: string) => string,
): void {
  const source = evidence.find(
    (item) =>
      item.sourceConfig === selection.sourceConfig &&
      item.authority.checker === selection.checker,
  );
  if (!source || source.completeness !== 'complete')
    throw new DeclarationObservationUnavailable(
      `Missing selected declaration request inventory: ${selection.sourceConfig}`,
    );
  const signature = (
    file: string,
    specifier: string,
    binding: NonNullable<Origin['binding']>,
  ) =>
    JSON.stringify([
      fileKey(file),
      specifier,
      binding.position,
      binding.channel,
      binding.mode,
      binding.resolutionState,
      binding.target === null ? null : fileKey(binding.target),
    ]);
  const expected = source.requestOrigins
    .flatMap((item) =>
      item.binding && files.has(fileKey(item.file))
        ? [signature(item.file, item.specifier, item.binding)]
        : [],
    )
    .sort(compareCodeUnits);
  const observed = selection.requests
    .filter((item) => item.channel !== 'root' && files.has(fileKey(item.file)))
    .map((item) =>
      signature(
        item.file,
        item.specifier,
        item.referencedPathInput === undefined
          ? item
          : {
              ...item,
              target: item.referencedPathInput,
              resolutionState: 'resolved',
            },
      ),
    )
    .sort(compareCodeUnits);
  if (
    expected.length !== observed.length ||
    expected.some((item, index) => item !== observed[index])
  )
    throw new DeclarationObservationUnavailable(
      `Generated declaration requests differ from their selected source context: ${selection.sourceConfig}`,
    );
}
