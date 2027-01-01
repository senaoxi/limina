import { readdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertDistributionArtifacts,
  type ConsumerFixture,
  createConsumerFixture,
  packLiminaDistribution,
  runCommand,
  runPnpm,
} from './helpers';

describe('packed Native compiler compatibility', () => {
  it.each([
    '5.4.2',
    '5.5.2',
    '5.6.2',
    '5.7.2',
    '5.8.2',
    '5.9.2',
    '5.9.3',
    '6.0.2',
    '6.0.3',
  ])(
    'collects across processes and builds with TypeScript %s',
    async (version) => {
      const packed = await packLiminaDistribution();
      let fixture: ConsumerFixture | undefined;
      try {
        fixture = await createConsumerFixture({
          manifest: assertDistributionArtifacts(),
          tarballPath: packed.tarballPath,
          typeScriptVersion: version,
        });
        const requireFromFixture = createRequire(
          path.join(fixture.fixtureDir, 'package.json'),
        );
        const requireFromLimina = createRequire(
          requireFromFixture.resolve('limina/package.json'),
        );
        expect(requireFromLimina('typescript').version).toBe(version);
        await writeReferenceFixture(fixture.fixtureDir);
        const invocation = [
          'exec',
          'limina',
          '--config',
          './limina.config.mjs',
        ];
        for (const command of [
          ['graph', 'check'],
          ['graph', 'check'],
          ['checker', 'build'],
        ]) {
          const result = await runPnpm([...invocation, ...command], {
            cwd: fixture.fixtureDir,
          });
          expect(result.exitCode).toBe(0);
        }
        if (version === '5.9.3' || version === '6.0.3')
          await assertResidentReuse(fixture.fixtureDir);
        await writeFile(
          path.join(fixture.fixtureDir, 'app/src/peer.ts'),
          'export const value: string = 1;\n',
        );
        const invalid = await runPnpm([...invocation, 'checker', 'build'], {
          cwd: fixture.fixtureDir,
          reject: false,
        });
        expect(invalid.exitCode).not.toBe(0);
        expect(invalid.stdout + invalid.stderr).toContain('TS2322');
        await writeDeclarationContextFixture(fixture.fixtureDir);
        const declaration = await runPnpm([...invocation, 'checker', 'build'], {
          cwd: fixture.fixtureDir,
          reject: false,
        });
        if (version === '5.9.2') {
          expect(declaration.exitCode).not.toBe(0);
          expect(declaration.stdout + declaration.stderr).toContain(
            'cannot qualify declaration input mapping',
          );
        } else {
          expect(
            declaration.exitCode,
            declaration.stdout + declaration.stderr,
          ).toBe(0);
        }
      } finally {
        await fixture?.cleanup();
        await packed.cleanup();
      }
    },
  );
});

async function assertResidentReuse(cwd: string): Promise<void> {
  const binary = path.join(cwd, 'node_modules/limina/bin/limina.js');
  const options = {
    cwd,
    env: {
      LIMINA_DAEMON: 'true',
      LIMINA_DAEMON_PREWARM: 'false',
      NODE_OPTIONS: '',
    },
  };
  const profile = async (name: string, ...command: string[]) => {
    const output = path.join(cwd, '..', name);
    await runCommand(
      process.execPath,
      [binary, ...command, '--profile-output', output],
      options,
    );
    const entries = await readdir(output);
    const files = entries.filter((file) => file.endsWith('.json'));
    expect(files).toHaveLength(1);
    const { metrics } = JSON.parse(
      await readFile(path.join(output, files[0]!), 'utf8'),
    ) as { metrics: { key: string; value: number }[] };
    return (key: string) =>
      metrics
        .filter((row) => row.key === key)
        .reduce((total, row) => total + row.value, 0);
  };
  try {
    const first = await profile('cold', 'graph', 'prepare');
    expect(first('graph.locked-projects.prepared')).toBe(2);
    // Reusing the complete snapshot bypasses individual project preparation.
    const second = await profile('repeat', 'graph', 'prepare');
    expect(second('daemon.prepare.reused')).toBe(1);
    expect(second('graph.locked-projects.pending')).toBe(0);
    expect(second('graph.locked-projects.prepared')).toBe(0);
    const readEdges = async () => {
      const manifest = JSON.parse(
        await readFile(path.join(cwd, '.limina/manifest.json'), 'utf8'),
      ) as { dependencyEdges: { importedSpecifier: string }[] };
      return manifest.dependencyEdges.map((edge) => edge.importedSpecifier);
    };
    expect(await readEdges()).toContain('./peer.js');
    const source = path.join(cwd, 'app/src/index.ts');
    const previous = await readFile(source);
    await writeFile(source, 'export const value = 2;\n');
    const changed = await profile('changed', 'graph', 'prepare');
    expect(changed('graph.locked-projects.prepared')).toBe(1);
    expect(changed('daemon.locked-projects.reused')).toBe(1);
    expect(await readEdges()).not.toContain('./peer.js');
    await profile('source', 'source', 'check');
    await writeFile(source, previous);
    // Restoring the import changes one subscriber but neither project's owners.
    const restored = await profile('restored', 'source', 'check');
    expect(restored('governance.source.import-authority.hit')).toBe(1);
    expect(restored('governance.source.project-ownership.hit')).toBe(2);
  } finally {
    await runCommand(process.execPath, [binary, 'daemon', 'stop'], options);
  }
}

async function writeDeclarationContextFixture(root: string): Promise<void> {
  await writeFile(
    path.join(root, 'app/src/peer.ts'),
    'export const value = 1;\n',
  );
  await writeFile(
    path.join(root, 'app/src/index.ts'),
    'export {value} from "./bridge";\n',
  );
  await writeFile(
    path.join(root, 'app/src/bridge.d.ts'),
    'export {value} from "@context";\n',
  );
  const options = {
    module: 'ESNext',
    moduleResolution: 'bundler',
    target: 'ES2022',
    types: [],
  };
  await writeFile(
    path.join(root, 'app/tsconfig.lib.json'),
    JSON.stringify({
      compilerOptions: { ...options, paths: { '@context': ['./missing.ts'] } },
      files: ['src/index.ts'],
    }),
  );
  await writeFile(
    path.join(root, 'app/tsconfig.bridge.json'),
    JSON.stringify({
      compilerOptions: { ...options, paths: { '@context': ['./src/peer.ts'] } },
      files: ['src/bridge.d.ts'],
    }),
  );
  await writeFile(
    path.join(root, 'app/tsconfig.json'),
    JSON.stringify({
      files: [],
      references: [
        './tsconfig.lib.json',
        './tsconfig.peer.json',
        './tsconfig.bridge.json',
      ].map((path) => ({ path })),
    }),
  );
}

async function writeReferenceFixture(root: string): Promise<void> {
  const options = {
    module: 'ESNext',
    moduleResolution: 'bundler',
    target: 'ES2022',
    strict: true,
    types: [],
  };
  await writeFile(
    path.join(root, 'app/src/index.ts'),
    '/// <reference lib="es2022" />\nexport {value} from "./peer.js";\n',
  );
  await writeFile(
    path.join(root, 'app/src/peer.ts'),
    'export const value = 1;\n',
  );
  await writeFile(
    path.join(root, 'app/tsconfig.lib.json'),
    JSON.stringify({
      compilerOptions: options,
      files: ['src/index.ts'],
    }),
  );
  await writeFile(
    path.join(root, 'app/tsconfig.json'),
    JSON.stringify({
      files: [],
      references: [
        { path: './tsconfig.lib.json' },
        { path: './tsconfig.peer.json' },
      ],
    }),
  );
  await writeFile(
    path.join(root, 'app/tsconfig.peer.json'),
    JSON.stringify({
      compilerOptions: { ...options, composite: true, outDir: '.tsbuild/peer' },
      files: ['src/peer.ts'],
    }),
  );
}
