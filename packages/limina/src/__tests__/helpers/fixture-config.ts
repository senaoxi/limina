import path from 'node:path';
import { stringifyConfig } from './fixture-files';

export function solutionConfig(references: string[]): string {
  return stringifyConfig({
    files: [],
    references: references.map((reference) => ({ path: reference })),
  });
}

function isFixtureSourceLeafConfig(relativePath: string): boolean {
  const fileName = path.posix.basename(relativePath);

  return (
    /^tsconfig(?:\..+)?\.json$/u.test(fileName) &&
    fileName !== 'tsconfig.json' &&
    !/\.dts\.json$/u.test(fileName) &&
    !/\.build\.json$/u.test(fileName) &&
    !/\.base\.json$/u.test(fileName) &&
    !/\.check\.json$/u.test(fileName)
  );
}

export function addFixtureEntryConfigs(
  files: Record<string, string>,
): Record<string, string> {
  const output = { ...files };
  const referencesByDirectory = new Map<string, string[]>();

  for (const relativePath of Object.keys(files)) {
    if (!isFixtureSourceLeafConfig(relativePath)) {
      continue;
    }

    const directory = path.posix.dirname(relativePath);
    const references = referencesByDirectory.get(directory) ?? [];

    references.push(`./${path.posix.basename(relativePath)}`);
    referencesByDirectory.set(directory, references);
  }

  for (const [directory, references] of referencesByDirectory) {
    const entryPath =
      directory === '.'
        ? 'tsconfig.json'
        : path.posix.join(directory, 'tsconfig.json');

    if (Object.hasOwn(output, entryPath)) {
      continue;
    }

    output[entryPath] = solutionConfig(
      references.sort(
        (left, right) => Number(left > right) - Number(left < right),
      ),
    );
  }

  return output;
}
