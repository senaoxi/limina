import { compareCodeUnits } from '#utils/collections';

export function orderedProjectReferences(
  references: ReadonlySet<string>,
  selectedProviders?: ReadonlySet<string>,
): string[] {
  return [...references].sort(
    (left, right) =>
      Number(selectedProviders?.has(left) ?? false) -
        Number(selectedProviders?.has(right) ?? false) ||
      compareCodeUnits(left, right),
  );
}
