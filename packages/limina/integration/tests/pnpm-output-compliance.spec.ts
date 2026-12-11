import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  assertCompliantBuildOutputs,
  cleanBuildOutputs,
  type OutputBaseline,
  PNPM_BUILD_TARGET,
  resolveBaselinePath,
  verifyBuildOutputs,
} from '../../bench/pnpm/baseline';
import { runLimina } from '../helpers/run-limina';

const liveFixture = process.env.LIMINA_PNPM_FIXTURE;

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

describe('limina-managed project output compliance', () => {
  it('validates emitted outputs against a fixed origin baseline and rejects drift', () => {
    const work = mkdtempSync(
      path.join(tmpdir(), 'limina-pnpm-compliance-unit-'),
    );
    try {
      const libraryDirectory = path.join(work, 'packages/core/lib');
      mkdirSync(libraryDirectory, { recursive: true });
      const jsContent = 'export const version = "11.1.2";\n';
      const dtsContent = 'export declare const version = "11.1.2";\n';
      writeFileSync(path.join(libraryDirectory, 'index.js'), jsContent);
      writeFileSync(path.join(libraryDirectory, 'index.d.ts'), dtsContent);

      const baseline: OutputBaseline = {
        description: 'Synthetic origin baseline',
        packages: {
          'packages/core': {
            fileCount: 2,
            files: {
              'index.d.ts': {
                bytes: Buffer.byteLength(dtsContent),
                sha256: sha256(dtsContent),
              },
              'index.js': {
                bytes: Buffer.byteLength(jsContent),
                sha256: sha256(jsContent),
              },
            },
            libDir: 'packages/core/lib',
            scope: 'pnpm',
          },
        },
        schemaVersion: 1,
        source: {
          buildTarget: PNPM_BUILD_TARGET,
          originCommit: '8a80235c7b087bbbfdad98594bbf02fc00eddb57',
          originRef: 'v11.1.2',
          tsgoVersion: '7.0.0-dev.20260421.2',
        },
        summary: {
          pnpmScopeBytes:
            Buffer.byteLength(jsContent) + Buffer.byteLength(dtsContent),
          pnpmScopeFiles: 2,
          pnpmScopePackages: 1,
          standalonePackages: 0,
          totalBytes:
            Buffer.byteLength(jsContent) + Buffer.byteLength(dtsContent),
          totalFiles: 2,
          totalPackages: 1,
        },
      };

      const baselinePath = resolveBaselinePath(work);
      mkdirSync(path.dirname(baselinePath), { recursive: true });
      writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);

      const passReport = verifyBuildOutputs({
        fixtureRoot: work,
        scope: 'pnpm',
      });
      expect(passReport.ok).toBe(true);
      expect(passReport.counts.exactOriginMatches).toBe(2);
      expect(() => assertCompliantBuildOutputs(passReport)).not.toThrow();

      writeFileSync(
        path.join(libraryDirectory, 'index.js'),
        'export const version = "tampered";\n',
      );
      const failReport = verifyBuildOutputs({
        fixtureRoot: work,
        scope: 'pnpm',
      });
      expect(failReport.ok).toBe(false);
      expect(failReport.counts.mismatchedFiles).toBe(1);
      expect(() => assertCompliantBuildOutputs(failReport)).toThrow(
        /compliance failed/u,
      );
    } finally {
      rmSync(work, { force: true, recursive: true });
    }
  });

  it.skipIf(!liveFixture)(
    'matches pnpm-origin fixed compiler outputs for LIMINA_PNPM_FIXTURE',
    async () => {
      const fixtureRoot = path.resolve(liveFixture!);
      if (process.env.LIMINA_PNPM_SKIP_BUILD !== '1') {
        cleanBuildOutputs({
          cleanBuildInfo: true,
          fixtureRoot,
          scope: 'pnpm',
        });
        const result = await runLimina({
          args: ['build', PNPM_BUILD_TARGET],
          cwd: fixtureRoot,
          fixtureName: 'pnpm-output-compliance',
          timeout: 900_000,
        });
        expect(result.timedOut).toBe(false);
        expect(result.code).toBe(0);
      }

      const report = verifyBuildOutputs({ fixtureRoot, scope: 'pnpm' });
      assertCompliantBuildOutputs(report);
      expect(report.ok).toBe(true);
      expect(report.counts.checkedPackages).toBeGreaterThanOrEqual(180);
      expect(report.counts.expectedFiles).toBeGreaterThanOrEqual(2200);
      expect(report.counts.missingDirs).toBe(0);
      expect(report.counts.missingFiles).toBe(0);
      expect(report.counts.extraFiles).toBe(0);
      expect(report.counts.mismatchedFiles).toBe(0);
    },
    960_000,
  );
});
