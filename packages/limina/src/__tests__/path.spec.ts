import {
  isInsideNodeModules,
  isPathInsideDirectory,
  normalizeAbsolutePath,
  normalizeAbsolutePathIdentity,
} from '#utils/path';
import { describe, expect, it } from 'vitest';

describe('normalizeAbsolutePath', () => {
  it.each([
    ['C:/', 'C:/'],
    ['c:\\', 'C:/'],
    ['D:/nested/..', 'D:/'],
    ['D:\\nested\\..\\', 'D:/'],
    ['C:/nested/../file.ts', 'C:/file.ts'],
    ['/', '/'],
    ['/C:', '/C:'],
    ['/repo/project/src/index.ts', '/repo/project/src/index.ts'],
    ['/repo/.hidden/..file.ts', '/repo/.hidden/..file.ts'],
    ['/repo/./src/../index.ts', '/repo/index.ts'],
    ['/repo//src/index.ts', '/repo/src/index.ts'],
    ['/repo/src/', '/repo/src'],
    ['/.', '/'],
    ['/..', '/'],
    ['/repo/.', '/repo'],
    ['/repo/..', '/'],
  ])('preserves the physical absolute path of %s', (input, expected) => {
    expect(normalizeAbsolutePath(input)).toBe(expected);
  });
});

describe('isInsideNodeModules', () => {
  it('matches exact node_modules path segments without matching similarly named folders', () => {
    expect(isInsideNodeModules('/repo/node_modules/pkg/index.d.ts')).toBe(true);
    expect(isInsideNodeModules('/repo/node_modules')).toBe(true);
    expect(isInsideNodeModules('/repo/my_node_modules/pkg/index.d.ts')).toBe(
      false,
    );
    expect(isInsideNodeModules('/repo/node_modules_backup/index.ts')).toBe(
      false,
    );
  });
});

describe('normalizeAbsolutePathIdentity', () => {
  it('normalizes Windows separators and trailing separators', () => {
    expect(normalizeAbsolutePathIdentity('C:\\repo\\fixture-project\\')).toBe(
      'C:/repo/fixture-project',
    );
    expect(normalizeAbsolutePathIdentity('C:/repo/fixture-project')).toBe(
      'C:/repo/fixture-project',
    );
    expect(normalizeAbsolutePathIdentity('C:\\')).toBe('C:/');
  });

  it('normalizes UNC separators without changing path casing', () => {
    expect(normalizeAbsolutePathIdentity('\\\\server\\share\\Repo\\')).toBe(
      '//server/share/Repo',
    );
  });
});

describe('isPathInsideDirectory', () => {
  it('accepts the directory itself and nested files', () => {
    expect(isPathInsideDirectory('/repo/project', '/repo/project')).toBe(true);
    expect(
      isPathInsideDirectory('/repo/project/src/index.ts', '/repo/project'),
    ).toBe(true);
  });

  it('rejects sibling paths with matching prefixes', () => {
    expect(
      isPathInsideDirectory('/repo/project-other/file.ts', '/repo/project'),
    ).toBe(false);
  });

  it('handles filesystem roots without double-slash prefix checks', () => {
    expect(isPathInsideDirectory('/repo/project/file.ts', '/')).toBe(true);
    expect(isPathInsideDirectory('C:/repo/project/file.ts', 'C:/')).toBe(true);
  });

  it('does not reject valid child names that start with dots', () => {
    expect(
      isPathInsideDirectory('/repo/project/..build/file.ts', '/repo/project'),
    ).toBe(true);
  });

  it('rejects paths outside the directory and Windows drive boundaries', () => {
    expect(
      isPathInsideDirectory('/repo/project/../other/file.ts', '/repo/project'),
    ).toBe(false);
    expect(
      isPathInsideDirectory('D:/repo/project/file.ts', 'C:/repo/project'),
    ).toBe(false);
  });

  it('handles UNC shares segment-by-segment without filesystem access', () => {
    expect(
      isPathInsideDirectory(
        '//server/share/repo/packages/app',
        '//server/share/repo',
      ),
    ).toBe(true);
    expect(
      isPathInsideDirectory(
        '//server/share-other/repo/packages/app',
        '//server/share/repo',
      ),
    ).toBe(false);
  });
});
