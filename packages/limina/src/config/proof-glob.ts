import rawPicomatch from 'picomatch';

const picomatch = rawPicomatch as unknown as (
  pattern: string,
  options: {
    dot: boolean;
    nonegate: boolean;
    posixSlashes: boolean;
    strictBrackets: boolean;
  },
) => (path: string) => boolean;

/**
Match only root-relative coverage gaps supplied by the caller.
*/
export function compileProofGlob(pattern: string): (path: string) => boolean {
  return picomatch(pattern.replaceAll('\\', '/'), {
    dot: true,
    nonegate: true,
    posixSlashes: true,
    strictBrackets: true,
  });
}
