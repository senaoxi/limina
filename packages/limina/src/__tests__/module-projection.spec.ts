import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { validateModuleProjection } from '../core/build-graph/module-projection';
import type { ModuleProjectionInput } from '../core/build-graph/native-module-requests';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

function moduleRequest(options: {
  file: string;
  specifier: string;
  target: string | null;
  external?: boolean;
  mode?: ts.ResolutionMode;
}): ModuleProjectionInput {
  return {
    channel: 'module',
    file: options.file,
    specifier: options.specifier,
    target: options.target,
    external: options.external ?? false,
    resolutionMode: options.mode === undefined ? null : String(options.mode),
    compilerVersion: ts.version,
    compilerImplementation: 'installed',
    toolchain: 'typescript',
    requiresJsonMembership: false,
  };
}

describe('validateModuleProjection scoped resolution cache', () => {
  it('reuses package lookups across probes while keeping package.json and symlink invalidation live', async () => {
    const f = await createSemanticRepairFixture({
      'package.json': '{"name":"consumer","private":true,"type":"module"}',
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          types: [],
          noLib: true,
        },
        include: ['src/**/*.ts'],
      }),
      'src/a.ts': "import { dep } from 'shared-pkg'; export const a = dep;",
      'src/b.ts': "import { dep } from 'shared-pkg'; export const b = dep;",
      'src/c.ts': "import { dep } from 'shared-pkg'; export const c = dep;",
      'real-v1/package.json': JSON.stringify({
        name: 'shared-pkg',
        type: 'module',
        exports: { '.': './index.d.ts' },
      }),
      'real-v1/index.d.ts': 'export declare const dep: number;',
      'real-v2/package.json': JSON.stringify({
        name: 'shared-pkg',
        type: 'module',
        exports: { '.': './index.d.ts' },
      }),
      'real-v2/index.d.ts': 'export declare const dep: string;',
    });
    const readFileSpy = vi.spyOn(ts.sys, 'readFile');
    try {
      await mkdir(f.path('node_modules'), { recursive: true });
      await symlink(
        f.path('real-v1'),
        f.path('node_modules/shared-pkg'),
        'junction',
      );
      const parsed = f.parse();
      const target = f.path('real-v1/index.d.ts');
      const requests = ['src/a.ts', 'src/b.ts', 'src/c.ts'].map((file) =>
        moduleRequest({
          file: f.path(file),
          specifier: 'shared-pkg',
          target,
          external: true,
          mode: ts.ModuleKind.ESNext,
        }),
      );

      readFileSpy.mockClear();
      const validated = validateModuleProjection({
        sourceConfig: f.path('tsconfig.json'),
        generatedConfig: f.path('tsconfig.json'),
        parsed,
        files: new Map(),
        requests,
      });
      expect(validated).toBeDefined();
      const packageReads = readFileSpy.mock.calls.filter(
        ([filePath]) =>
          filePath.endsWith('shared-pkg/package.json') ||
          filePath.endsWith('real-v1/package.json'),
      );
      expect(packageReads).toHaveLength(1);

      await expect(validated!.reads.assertStable()).resolves.toBeUndefined();

      // Rebinding the symlink must invalidate the captured reads (I09).
      await rm(f.path('node_modules/shared-pkg'));
      await symlink(
        f.path('real-v2'),
        f.path('node_modules/shared-pkg'),
        'junction',
      );
      await expect(validated!.reads.assertStable()).rejects.toThrow(
        'Analysis input changed during analysis',
      );

      // Re-validate against v2 and verify editing package.json invalidates reads.
      const v2Requests = ['src/a.ts', 'src/b.ts'].map((file) =>
        moduleRequest({
          file: f.path(file),
          specifier: 'shared-pkg',
          target: f.path('real-v2/index.d.ts'),
          external: true,
          mode: ts.ModuleKind.ESNext,
        }),
      );
      const v2Validated = validateModuleProjection({
        sourceConfig: f.path('tsconfig.json'),
        generatedConfig: f.path('tsconfig.json'),
        parsed,
        files: new Map(),
        requests: v2Requests,
      });
      await writeFile(
        f.path('real-v2/package.json'),
        JSON.stringify({
          name: 'shared-pkg',
          type: 'module',
          exports: { '.': './other.d.ts' },
        }),
      );
      await expect(v2Validated!.reads.assertStable()).rejects.toThrow(
        'Analysis input changed during analysis',
      );
    } finally {
      readFileSpy.mockRestore();
      await f.cleanup();
    }
  });

  it('preserves distinct-case staged overlay files without case-folding collisions', async () => {
    const f = await createSemanticRepairFixture({
      'package.json': '{"name":"case-overlay","private":true,"type":"module"}',
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          types: [],
          noLib: true,
        },
        files: ['src/X/a.ts', 'src/x/b.ts'],
      }),
      'src/X/a.ts': "import '#entry'; export {};",
      'src/x/b.ts': "import '#entry'; export {};",
    });
    try {
      const stagedFiles = new Map<string, string>([
        [
          f.path('src/X/package.json'),
          JSON.stringify({
            type: 'module',
            imports: { '#entry': './upper.d.ts' },
          }),
        ],
        [f.path('src/X/upper.d.ts'), 'export const upper = 1;'],
        [
          f.path('src/x/package.json'),
          JSON.stringify({
            type: 'module',
            imports: { '#entry': './lower.d.ts' },
          }),
        ],
        [f.path('src/x/lower.d.ts'), 'export const lower = 2;'],
      ]);
      const validated = validateModuleProjection({
        sourceConfig: f.path('tsconfig.json'),
        generatedConfig: f.path('tsconfig.json'),
        parsed: f.parse(),
        files: stagedFiles,
        requests: [
          moduleRequest({
            file: f.path('src/X/a.ts'),
            specifier: '#entry',
            target: f.path('src/X/upper.d.ts'),
            mode: ts.ModuleKind.ESNext,
          }),
          moduleRequest({
            file: f.path('src/x/b.ts'),
            specifier: '#entry',
            target: f.path('src/x/lower.d.ts'),
            mode: ts.ModuleKind.ESNext,
          }),
        ],
      });
      expect(validated).toBeDefined();
      expect(validated!.stagedFiles).toEqual(
        expect.arrayContaining([
          f.path('src/X/package.json'),
          f.path('src/x/package.json'),
        ]),
      );
    } finally {
      await f.cleanup();
    }
  });
});
