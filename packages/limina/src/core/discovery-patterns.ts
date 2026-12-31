import rawPicomatch from 'picomatch';

export const skippedDiscoveryDirectories = [
  'node_modules',
  '.git',
  '.limina',
] as const;

const isCaseSensitive = process.platform === 'linux';

// Native watcher patterns and glob ignores cannot carry RegExp flags.
export function fixedDirectoryPattern(
  name: string,
  shouldMatchCase: boolean = isCaseSensitive,
): string {
  return shouldMatchCase
    ? name
    : name.replaceAll(
        /[a-z]/giu,
        (char) => `[${char.toLowerCase()}${char.toUpperCase()}]`,
      );
}

export function directorySegmentPattern(names: Iterable<string>): RegExp {
  const literals = Array.from(names, (name) =>
    name.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`),
  );
  return new RegExp(
    `(?:^|/)(?:${literals.join('|')})(?:/|$)`,
    isCaseSensitive ? 'u' : 'iu',
  );
}

export const skippedDirectory: RegExp = directorySegmentPattern(
  skippedDiscoveryDirectories,
);

const picomatch = rawPicomatch as unknown as (
  pattern: string,
  options: { dot: boolean; posix: boolean; posixSlashes: boolean },
) => (value: string) => boolean;

export function hasDotSegment(relativePath: string): boolean {
  return relativePath
    .split('/')
    .some((part) => part.startsWith('.') && part !== '.' && part !== '..');
}

function includeSegment(segment: string): string {
  // TypeScript lets the leading * consume zero characters before a literal
  // period. *.tools matches .tools and x.tools, but not .x.tools.
  return segment.startsWith('*.') && !/[\\[\]{}()]/u.test(segment)
    ? `?([!.]*)${segment.slice(1)}`
    : segment;
}

export function createDiscoveryMatcher(
  patterns: readonly string[],
  mode: 'include' | 'exclude',
): (relativePath: string) => boolean {
  const isExclude = mode === 'exclude';
  const matchers = patterns.map((pattern) =>
    picomatch(
      isExclude ? pattern : pattern.split('/').map(includeSegment).join('/'),
      {
        dot: isExclude,
        posix: true,
        posixSlashes: true,
      },
    ),
  );
  return (relativePath) => matchers.some((matches) => matches(relativePath));
}
