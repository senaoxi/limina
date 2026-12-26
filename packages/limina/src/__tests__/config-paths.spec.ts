import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { parseTypeScriptCommandLine } from '../checker/project-base';
import { emptyMetrics } from '../core/analysis-cache/cache-metrics';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import { InvocationConfigReads } from '../core/analysis-cache/invocation-config-reads';
import {
  isBuildGraphConfigPath,
  isDtsConfigPath,
  isLiminaArtifactPath,
  isOrdinaryTypecheckConfigPath,
} from '../core/tsconfig/actions';
import {
  readJsonConfigFile,
  TsconfigInputError,
} from '../core/tsconfig/config-paths';
import { ResidentAnalysis } from '../utils/resident-analysis';
import { withRawSourceConfigCache } from '../utils/source-config-text';
import { createFixturePathResolver } from './helpers/path';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

const nestedWorkspaceRoot =
  '/workspace/.limina/integration/limina-integration-fixture/repo';

describe('workspace-relative Limina artifact paths', () => {
  it('does not treat an ancestor .limina directory as the workspace artifact namespace', () => {
    const sourceConfigPath = `${nestedWorkspaceRoot}/tsconfig.json`;
    const userDtsConfigPath = `${nestedWorkspaceRoot}/packages/app/tsconfig.dts.json`;
    const userBuildConfigPath = `${nestedWorkspaceRoot}/packages/app/tsconfig.build.json`;

    expect(isLiminaArtifactPath(sourceConfigPath, nestedWorkspaceRoot)).toBe(
      false,
    );
    expect(isOrdinaryTypecheckConfigPath(sourceConfigPath)).toBe(true);
    expect(isOrdinaryTypecheckConfigPath(userDtsConfigPath)).toBe(true);
    expect(isOrdinaryTypecheckConfigPath(userBuildConfigPath)).toBe(true);
    expect(isDtsConfigPath(userDtsConfigPath, nestedWorkspaceRoot)).toBe(false);
    expect(
      isBuildGraphConfigPath(userBuildConfigPath, nestedWorkspaceRoot),
    ).toBe(false);
  });

  it('recognizes generated dts and build configs only inside the workspace artifact namespace', () => {
    const generatedDtsPath = `${nestedWorkspaceRoot}/.limina/tsconfig/checkers/tsc/projects/packages/app/tsconfig.dts.dts.json`;
    const generatedBuildPath = `${nestedWorkspaceRoot}/.limina/tsconfig/checkers/tsc/tsconfig.build.json`;

    expect(isLiminaArtifactPath(generatedDtsPath, nestedWorkspaceRoot)).toBe(
      true,
    );
    expect(isDtsConfigPath(generatedDtsPath, nestedWorkspaceRoot)).toBe(true);
    expect(isBuildGraphConfigPath(generatedDtsPath, nestedWorkspaceRoot)).toBe(
      false,
    );
    expect(
      isBuildGraphConfigPath(generatedBuildPath, nestedWorkspaceRoot),
    ).toBe(true);
    expect(isDtsConfigPath(generatedBuildPath, nestedWorkspaceRoot)).toBe(
      false,
    );
  });

  it('accepts multi-segment tsconfig names and rejects empty segments', () => {
    expect(
      isOrdinaryTypecheckConfigPath(
        `${nestedWorkspaceRoot}/packages/app/tsconfig.base.json`,
      ),
    ).toBe(true);
    expect(
      isOrdinaryTypecheckConfigPath(
        `${nestedWorkspaceRoot}/packages/app/tsconfig.check.json`,
      ),
    ).toBe(true);
    expect(
      isOrdinaryTypecheckConfigPath(
        `${nestedWorkspaceRoot}/packages/app/tsconfig.app.node.json`,
      ),
    ).toBe(true);
    expect(
      isOrdinaryTypecheckConfigPath(
        `${nestedWorkspaceRoot}/packages/app/tsconfig..json`,
      ),
    ).toBe(false);
    expect(
      isOrdinaryTypecheckConfigPath(
        `${nestedWorkspaceRoot}/packages/app/tsconfig...json`,
      ),
    ).toBe(false);
  });
});

describe('observed raw source config', () => {
  it('watches physical fallback inputs without invalidating a staged config on installation', async () => {
    const fixture = await createSemanticRepairFixture({
      'tsconfig.json': '{"files":["source.ts"]}',
    });
    const observed = new Set<string>();
    const cache = new ResidentAnalysis((file) => observed.add(file));
    const source = fixture.path('tsconfig.json');
    const output = fixture.path('generated.json');
    const overlay = new Map([[output, '{"extends":"./tsconfig.json"}']]);
    const read = (file: string) =>
      readJsonConfigFile(fixture.root, file, overlay);
    try {
      await cache.run(() =>
        withRawSourceConfigCache(async () => {
          expect(read(output)).toEqual({ extends: './tsconfig.json' });
          expect(read(source)).toEqual({ files: ['source.ts'] });
        }),
      );
      const before = cache.generation;
      writeFileSync(output, overlay.get(output)!);
      cache.invalidate(output);
      expect(cache.generation).toBe(before);
      expect(observed).toEqual(new Set([source]));
      writeFileSync(source, '{"files":["changed.ts"]}');
      cache.invalidate(source);
      expect(cache.generation).toBeGreaterThan(before);
      overlay.clear();
      await cache.run(() =>
        withRawSourceConfigCache(async () => {
          expect(read(source)).toEqual({ files: ['changed.ts'] });
          expect(read(output)).toEqual({ extends: './tsconfig.json' });
        }),
      );
      expect(observed.has(output)).toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('isolates raw results while later read rounds observe changed files and overlays', async () => {
    const original = '{"include":["src/*.ts"],}';
    const fixture = await createSemanticRepairFixture({
      'tsconfig.json': original,
    });
    const file = fixture.path('tsconfig.json');
    const reads = new InvocationConfigReads(emptyMetrics());
    const raw = (overlay?: ReadonlyMap<string, string>) =>
      readJsonConfigFile(fixture.root, file, overlay);
    try {
      await withRawSourceConfigCache(async () => {
        const first = raw();
        if (Array.isArray(first.include)) first.include.push('other.ts');
        const inputs = new EpochInputs();
        expect(reads.run(() => inputs.run(raw))).toEqual({
          include: ['src/*.ts'],
        });
        writeFileSync(file, '{"include":["lib/*.ts"],}');
        await expect(inputs.assertStable()).rejects.toThrow(file);
        expect(reads.run(raw)).toEqual({ include: ['lib/*.ts'] });
        const overlay = new Map([[file, original]]);
        expect(raw(overlay)).toEqual({ include: ['src/*.ts'] });
        overlay.set(file, '{"include":');
        expect(() => raw(overlay)).toThrow(TsconfigInputError);
        overlay.delete(file);
        expect(raw(overlay)).toEqual({ include: ['lib/*.ts'] });
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it('uses one original JSONC input for independent raw and compiler projections', async () => {
    const temporaryDirectory = mkdtempSync(path.join(tmpdir(), 'limina-raw-'));
    const rootDirectory = realpathSync.native(temporaryDirectory);
    const fixturePath = createFixturePathResolver(rootDirectory);
    const configPath = fixturePath('tsconfig.json');
    const reads = new InvocationConfigReads(emptyMetrics());
    const inputs = new EpochInputs();
    try {
      writeFileSync(
        fixturePath('base.json'),
        '{"include":["*.ts"],"compilerOptions":{"strict":true}}',
      );
      writeFileSync(fixturePath('index.ts'), 'export {}');
      writeFileSync(configPath, '{\n// leaf only\n"extends":"./base.json",\n}');
      const raw = () => readJsonConfigFile(rootDirectory, configPath);
      const parse = () =>
        parseTypeScriptCommandLine({
          parseOptions: { configPath, projectRootDir: rootDirectory },
        });
      reads.run(() =>
        inputs.run(() => {
          const first = raw();
          expect(first).toEqual({ extends: './base.json' });
          first.include = ['untrusted.ts'];
          writeFileSync(configPath, '{"include":["missing.ts"]}');
          const result = parse();
          expect(result.parsed.options.strict).toBe(true);
          expect(result.parsed.options.configFile).toMatchObject({
            fileName: configPath,
          });
          expect(result.parsed.fileNames).toEqual([fixturePath('index.ts')]);
          expect(raw()).toEqual({ extends: './base.json' });
        }),
      );
      await expect(inputs.assertStable()).rejects.toThrow(configPath);
      expect(() => reads.run(() => inputs.run(parse))).toThrow(
        AnalysisInputDriftError,
      );
      expect(reads.run(raw)).toEqual({ include: ['missing.ts'] });
    } finally {
      rmSync(rootDirectory, { recursive: true, force: true });
    }
  });

  it('binds the overlay view and retains TypeScript JSONC syntax diagnostics', async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), 'limina-overlay-'),
    );
    const rootDirectory = realpathSync.native(temporaryDirectory);
    const fixturePath = createFixturePathResolver(rootDirectory);
    const configPath = fixturePath('tsconfig.json');
    const reads = new InvocationConfigReads(emptyMetrics());
    const inputs = new EpochInputs();
    const virtualFiles = new Map([
      [configPath, '{"compilerOptions":{"target":"ES2022"},}'],
    ]);
    try {
      writeFileSync(configPath, '{"compilerOptions":{"target":"ES2020"}}');
      const raw = () =>
        readJsonConfigFile(rootDirectory, configPath, virtualFiles);
      reads.run(() =>
        inputs.run(() => {
          expect(raw()).toEqual({ compilerOptions: { target: 'ES2022' } });
          expect(
            parseTypeScriptCommandLine({
              parseOptions: {
                allowNoInputDiagnostics: true,
                configPath,
                projectRootDir: rootDirectory,
                virtualFiles,
              },
            }).parsed.options.target,
          ).toBe(ts.ScriptTarget.ES2022);
        }),
      );
      virtualFiles.set(configPath, '{"compilerOptions":');
      await expect(inputs.assertStable()).rejects.toThrow(configPath);
      expect(() => reads.run(raw)).toThrow(TsconfigInputError);
    } finally {
      rmSync(rootDirectory, { recursive: true, force: true });
    }
  });
});
