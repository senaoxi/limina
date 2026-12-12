import type { ResolvedLiminaConfig } from '#config/runner';
import { collectWorkspacePackages } from '#core/workspace/actions';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createTemporaryDirectory,
  writeFiles,
  writeText,
} from './helpers/fixture-files';
import { withFixtureGovernanceRoot } from './helpers/governance-root';

async function createFixture(files: Record<string, string>): Promise<{
  cleanup: () => Promise<void>;
  config: ResolvedLiminaConfig;
  rootDir: string;
}> {
  const rootDirectory = await createTemporaryDirectory(
    'limina-workspace-integration-',
  );

  await writeText(path.join(rootDirectory, 'package.json'), '{}');
  await writeFiles(rootDirectory, files);

  return {
    cleanup: () => rm(rootDirectory, { force: true, recursive: true }),
    config: withFixtureGovernanceRoot({
      configPath: path.join(rootDirectory, 'limina.config.mjs'),
      rootDir: rootDirectory,
    }),
    rootDir: rootDirectory,
  };
}

describe('collectWorkspacePackages pnpm integration', () => {
  it('does not apply pnpm CLI failIfNoMatch semantics during enumeration', async () => {
    const fixture = await createFixture({
      'pnpm-workspace.yaml': [
        'packages:',
        '  - packages/*',
        'failIfNoMatch: true',
        '',
      ].join('\n'),
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
    });

    try {
      await expect(
        collectWorkspacePackages(fixture.config),
      ).resolves.toHaveLength(1);
    } finally {
      await fixture.cleanup();
    }
  });
});
