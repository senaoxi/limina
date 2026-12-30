import type { ResolvedLiminaConfig } from '#config/runner';
import { collectRawWorkspacePackages } from '#core/workspace/actions';
import { resolveGovernanceRoot } from '#utils/workspace-root';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getPackageOwnerIdentity } from '../core/workspace/owner-identity';
import { collectValidatedWorkspaceContext } from '../core/workspace/validated-context';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import {
  collectKnipSourceIssues,
  collectUnusedSourceFileIssues,
  parseKnipJsonReport,
  resolveKnipCliPath,
} from '../source-check/knip';
import {
  resolveKnipPackageCacheDirectory,
  withKnipPackageCache,
} from '../source-check/knip/cache-location';
import { createKnipConfigForSourceAnalysis } from '../source-check/knip/config';
import { createTemporaryDirectory } from './helpers/fixture-files';
import { createFixturePathResolver } from './helpers/path';

describe('parseKnipJsonReport', () => {
  it('accepts Knip JSON reports with leading stdout noise', () => {
    const report = parseKnipJsonReport(
      [
        '@example/env: loaded',
        '{"issues":[{"file":"package.json","dependencies":[{"name":"@example/internal"}],"devDependencies":[],"optionalPeerDependencies":[]}]}',
      ].join('\n'),
    );

    expect(report.issues).toHaveLength(1);
    expect(report.issues[0]?.file).toBe('package.json');
  });

  it.each([
    '',
    '{"issues":[{"file":"src/a.ts","files":[{}]}]}',
    '{"issues":[{"file":"src/a.ts","files":[]}]}',
    '{"issues":[{"file":"src/a.ts","dependencies":"bad"}]}',
    '{"issues":[null]}',
    '{"files":["unused.ts"],"issues":[]}',
    '{"report":{"issues":[]}}',
    '{"issues":[]}\n{"issues":[]}',
    '{"issues":[]}truncated',
    '{"issues":[{"issues":[]}',
  ])('rejects malformed, partial or duplicate reports (%s)', (source) => {
    expect(() => parseKnipJsonReport(source)).toThrow(
      'Failed to parse Knip JSON report',
    );
  });

  it('rejects output that does not contain a Knip JSON report', () => {
    const expectedParseError = expect.objectContaining({
      message: expect.stringContaining('Failed to parse Knip JSON report.'),
      cause: expect.any(SyntaxError),
    });
    expect(() => parseKnipJsonReport('not json')).toThrow(expectedParseError);
  });
});

describe('collectUnusedSourceFileIssues', () => {
  it('maps JSON reporter files issues to absolute file paths', () => {
    const report = parseKnipJsonReport(
      '{"issues":[{"file":"packages/app/src/dead.ts","files":[{"name":"packages/app/src/dead.ts"}]}]}',
    );

    expect(
      collectUnusedSourceFileIssues({
        report,
        rootDir: '/repo',
      }),
    ).toEqual([
      {
        externalCode: 'files',
        filePath: '/repo/packages/app/src/dead.ts',
      },
    ]);
  });

  it('maps files issues when stdout contains leading noise', () => {
    const report = parseKnipJsonReport(
      [
        'loaded env from .env',
        '{"issues":[{"file":"packages/app/src/dead.ts","files":[{"name":"packages/app/src/dead.ts"}]}]}',
      ].join('\n'),
    );

    expect(
      collectUnusedSourceFileIssues({
        report,
        rootDir: '/repo',
      }),
    ).toEqual([
      {
        externalCode: 'files',
        filePath: '/repo/packages/app/src/dead.ts',
      },
    ]);
  });
});

describe('resolveKnipCliPath', () => {
  it('reports Knip as a missing peer dependency when resolution fails', () => {
    expect(() =>
      resolveKnipCliPath(() => {
        throw new Error('Cannot find package "knip"');
      }),
    ).toThrow(/Missing Limina runtime dependency:[\s\S]*package: knip/u);
  });

  it('reports a resolved but missing Knip CLI path as a missing peer dependency', () => {
    const entryPath = path.join(
      tmpdir(),
      'limina-knip-missing',
      'node_modules/knip/dist/index.js',
    );

    expect(() => resolveKnipCliPath(() => entryPath)).toThrow(
      /Missing Limina runtime dependency:[\s\S]*package: knip/u,
    );
  });
});

async function createKnipFixture(files: Record<string, string> = {}) {
  const rootDirectory = await createTemporaryDirectory('limina-knip-');
  const fixturePath = createFixturePathResolver(rootDirectory);
  const fixtureEntries1 = Object.entries({
    'package.json': '{}',
    ...files,
  });
  for (const [file, text] of fixtureEntries1) {
    await mkdir(path.dirname(fixturePath(file)), { recursive: true });
    await writeFile(fixturePath(file), text);
  }
  const configPath = fixturePath('limina.config.mjs');
  const config: ResolvedLiminaConfig = {
    configPath,
    rootDir: fixturePath(),
    governanceRoot: resolveGovernanceRoot(configPath),
  };
  const workspacePackages = await collectRawWorkspacePackages(config);
  const workspaceContext = await collectValidatedWorkspaceContext({
    config,
    rawPackages: workspacePackages,
  });
  return {
    config,
    workspacePackages,
    workspaceContext,
    path: fixturePath,
    cleanup: () => rm(rootDirectory, { recursive: true, force: true }),
  };
}

describe('collectKnipSourceIssues', () => {
  it('does not fall back to an unrestricted scan for absent or duplicate groups', async () => {
    const fixture = await createKnipFixture();
    let calls = 0;
    const knipRunner = async () => {
      calls++;
      return '{"issues":[]}';
    };
    const group = { workspaceNames: ['.'] };
    try {
      for (const analysisGroups of [
        [],
        [group, group],
        [{ workspaceNames: [] }],
      ]) {
        await expect(
          collectKnipSourceIssues({
            ...fixture,
            analysisGroups,
            ignoredKeys: new Set(),
            includeFiles: false,
            ownerProjects: [],
            knipRunner,
          }),
        ).rejects.toThrow('Missing or ambiguous Knip analysis group');
      }
      expect(calls).toBe(0);
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps a root manifest changed during Knip analysis intact', async () => {
    const fixture = await createKnipFixture();
    const userManifest = '{"name":"user-root"}\n';
    try {
      await collectKnipSourceIssues({
        ...fixture,
        ignoredKeys: new Set(),
        includeFiles: false,
        ownerProjects: [],
        knipRunner: async (invocation) => {
          expect(invocation.rootDir).toBe(fixture.path());
          await writeFile(fixture.path('package.json'), userManifest);
          return '{"issues":[]}';
        },
      });
      expect(await readFile(fixture.path('package.json'), 'utf8')).toBe(
        userManifest,
      );
      expect(fixture.config.governanceRoot.manifest).toEqual({});
    } finally {
      await fixture.cleanup();
    }
  });

  it('runs real Knip for a nameless single-package root', async () => {
    const fixture = await createKnipFixture({
      'src/index.ts': 'export const value = 1;',
      'src/unused.ts': 'export const unused = true;',
    });
    try {
      const issues = await collectKnipSourceIssues({
        ...fixture,
        analysisGroups: [{ workspaceNames: ['.'] }],
        ignoredKeys: new Set(),
        includeFiles: true,
        ownerProjects: [
          {
            directory: fixture.path(),
            entryFiles: ['src/index.ts'],
            ignoreFiles: [],
            projectFiles: ['src/index.ts', 'src/unused.ts'],
          },
        ],
      });
      expect(issues).toEqual({
        unusedSourceFiles: [
          { externalCode: 'files', filePath: fixture.path('src/unused.ts') },
        ],
        unusedWorkspaceDependencies: [],
      });
      expect(await readFile(fixture.path('package.json'), 'utf8')).toBe('{}');
    } finally {
      await fixture.cleanup();
    }
  });

  it('ignores .gitignore patterns when running real Knip analysis', async () => {
    const fixture = await createKnipFixture({
      '.gitignore': 'src/generated-unused.ts\n',
      'src/generated-unused.ts': 'export const unused = true;\n',
      'src/index.ts': 'export const value = 1;\n',
    });
    try {
      const issues = await collectKnipSourceIssues({
        ...fixture,
        analysisGroups: [{ workspaceNames: ['.'] }],
        ignoredKeys: new Set(),
        includeFiles: true,
        ownerProjects: [
          {
            directory: fixture.path(),
            entryFiles: ['src/index.ts'],
            ignoreFiles: [],
            projectFiles: ['src/index.ts', 'src/generated-unused.ts'],
          },
        ],
      });
      expect(issues).toEqual({
        unusedSourceFiles: [
          {
            externalCode: 'files',
            filePath: fixture.path('src/generated-unused.ts'),
          },
        ],
        unusedWorkspaceDependencies: [],
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps Knip project membership exact across siblings and special names', async () => {
    const unused = [
      'src/a.ts',
      'src/b.test.ts',
      'src/c.mts',
      'src/a,extra.ts',
      'src/01..03.ts',
      'src/.hidden.ts',
      'src/嵌套/a.ts',
      'src/嵌套/b.ts',
    ];
    const selected = [...unused, 'src/entry.ts', 'src/ignored.ts'];
    const fixture = await createKnipFixture(
      Object.fromEntries(
        [...selected, 'src/extra.ts', 'src/02.ts', 'src/嵌套/other.ts'].map(
          (file) => [file, 'export const value = 1;'],
        ),
      ),
    );
    try {
      const issues = await collectKnipSourceIssues({
        ...fixture,
        ignoredKeys: new Set(),
        includeFiles: true,
        ownerProjects: [
          {
            directory: fixture.path(),
            entryFiles: ['src/entry.ts'],
            ignoreFiles: ['src/ignored.ts'],
            projectFiles: selected,
          },
        ],
      });
      expect(
        new Set(issues.unusedSourceFiles.map((issue) => issue.filePath)),
      ).toEqual(new Set(unused.map((file) => fixture.path(file))));
    } finally {
      await fixture.cleanup();
    }
  });

  it('isolates concurrent configs, cleans up after failure and never manufactures application entries', async () => {
    const fixture = await createKnipFixture({
      'src/app.ts': 'export const app = 1;',
    });
    await mkdir(fixture.path('.tsbuild'));
    const configs: string[] = [];
    const { promise: ready, resolve: release } = Promise.withResolvers<void>();
    const run = (isFail: boolean) =>
      collectKnipSourceIssues({
        ...fixture,
        ignoredKeys: new Set(),
        includeFiles: false,
        ownerProjects: [
          {
            directory: fixture.path(),
            entryFiles: [],
            ignoreFiles: [],
            projectFiles: [],
          },
        ],
        knipRunner: async (invocation) => {
          configs.push(invocation.configPath);
          if (configs.length === 2) release();
          await ready;
          const config = JSON.parse(
            await readFile(invocation.configPath, 'utf8'),
          );
          expect(config.workspaces['.'].entry).toBeUndefined();
          if (isFail) throw new Error('controlled Knip failure');
          return '{"issues":[]}';
        },
      });
    try {
      const results = await Promise.allSettled([run(false), run(true)]);
      expect(
        results
          .map((result) => result.status)
          .sort((left, right) => Number(left > right) - Number(left < right)),
      ).toEqual(['fulfilled', 'rejected']);
      expect(new Set(configs).size).toBe(2);
      expect(results[1]).toMatchObject({
        status: 'rejected',
        reason: new Error('controlled Knip failure'),
      });
      expect(await readdir(fixture.path('.tsbuild'))).toEqual([]);
      for (const configPath of configs)
        await expect(readFile(configPath)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      expect(await readFile(fixture.path('package.json'), 'utf8')).toBe('{}');
    } finally {
      await fixture.cleanup();
    }
  });

  it('writes and clears isolated Knip cache under .limina without touching node_modules/.cache', async () => {
    const fixture = await createKnipFixture({
      'src/index.ts': 'export const value = 1;\n',
      'src/unused.ts': 'export const unused = true;\n',
    });
    const namespace = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: fixture.path(),
    });
    const cache = {
      configPath: fixture.config.configPath,
      namespace,
      packageDirectory: fixture.path(),
    };
    const cacheDirectory = resolveKnipPackageCacheDirectory(cache);
    const runWithCache = (policy: 'refresh' | 'reuse') =>
      withKnipPackageCache({ ...cache, policy }, async (cacheLocation) => {
        expect(existsSync(cacheDirectory)).toBe(false);
        expect(cacheLocation).toBeDefined();
        return collectKnipSourceIssues({
          ...fixture,
          analysisGroups: [{ workspaceNames: ['.'] }],
          cacheLocation,
          ignoredKeys: new Set(),
          includeFiles: true,
          ownerProjects: [
            {
              directory: fixture.path(),
              entryFiles: ['src/index.ts'],
              ignoreFiles: [],
              projectFiles: ['src/index.ts', 'src/unused.ts'],
            },
          ],
        });
      });
    try {
      const first = await runWithCache('refresh');
      expect(first.unusedSourceFiles).toEqual([
        { externalCode: 'files', filePath: fixture.path('src/unused.ts') },
      ]);
      expect(existsSync(fixture.path('node_modules', '.cache'))).toBe(false);
      const cacheFiles = await readdir(cacheDirectory);
      expect(cacheFiles.length).toBeGreaterThan(0);

      const sentinel = path.join(cacheDirectory, 'sentinel.txt');
      await writeFile(sentinel, 'keep');
      const second = await runWithCache('reuse');
      expect(second).toEqual(first);
      expect(existsSync(sentinel)).toBe(true);

      const third = await runWithCache('refresh');
      expect(third).toEqual(first);
      expect(existsSync(sentinel)).toBe(false);
      expect((await readdir(cacheDirectory)).length).toBeGreaterThan(0);
    } finally {
      await fixture.cleanup();
    }
  });

  it('groups ignored dependency keys per package owner deterministically', async () => {
    const fixture = await createKnipFixture({
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'packages/alpha/package.json': '{"name":"@fixture/alpha"}',
      'packages/beta/package.json': '{"name":"@fixture/beta"}',
    });
    try {
      const alphaOwner = getPackageOwnerIdentity(
        fixture.workspaceContext,
        fixture.path('packages/alpha'),
      );
      const betaOwner = getPackageOwnerIdentity(
        fixture.workspaceContext,
        fixture.path('packages/beta'),
      );
      const ignoredKeys = new Set([
        `${alphaOwner}\0zeta`,
        `${alphaOwner}\0alpha\0extra`,
        `${betaOwner}\0only-beta`,
        'unmatched-owner\0ignored',
        'malformed-without-separator',
      ]);
      const knipConfig = createKnipConfigForSourceAnalysis({
        ignoredKeys,
        ownerProjects: [],
        rootDir: fixture.path(),
        workspaceContext: fixture.workspaceContext,
        workspacePackages: fixture.workspacePackages,
      });

      expect(
        knipConfig.workspaces?.['packages/alpha']?.ignoreDependencies,
      ).toEqual(['alpha', 'zeta']);
      expect(
        knipConfig.workspaces?.['packages/beta']?.ignoreDependencies,
      ).toEqual(['only-beta']);
      expect(knipConfig.workspaces?.['.']?.ignoreDependencies).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });
});
