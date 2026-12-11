import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { createNativeCandidateReferenceMap } from '../core/declaration-governance/native-reference-map';
import { readFixtureSourceCoverage } from './helpers/native-coverage';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

describe('native candidate reference map', () => {
  const isCaseInsensitive = !ts.sys.useCaseSensitiveFileNames;

  it.each([
    { file: 'data.JSON', registered: true, output: null },
    {
      file: 'implementation.TS',
      registered: isCaseInsensitive,
      output: isCaseInsensitive ? 'dist/implementation.d.ts' : null,
    },
    { file: 'types.D.TS', registered: isCaseInsensitive, output: null },
  ])(
    'maps the uppercase suffix in $file',
    async ({ file, registered, output }) => {
      const compilerOptions = {
        composite: true,
        module: 'NodeNext',
        resolveJsonModule: true,
        outDir: 'dist',
      };
      const fixture = await createSemanticRepairFixture({
        'tsconfig.json': JSON.stringify({
          compilerOptions,
          files: ['main.ts'],
          references: [{ path: './provider' }],
        }),
        'main.ts': 'export {};',
        'provider/tsconfig.json': JSON.stringify({
          compilerOptions,
          files: ['data.JSON', 'implementation.ts', 'types.d.ts'],
        }),
        'provider/data.JSON': '{"value": 1}',
        'provider/implementation.ts': 'export const value = 1;',
        'provider/types.d.ts': 'export type Value = number;',
      });
      try {
        const consumer = fixture.path('tsconfig.json');
        const provider = fixture.path('provider/tsconfig.json');
        const parsed = fixture.parse();
        const providerParsed = fixture.parse('provider/tsconfig.json');
        expect([...parsed.errors, ...providerParsed.errors]).toEqual([]);
        const configPaths = [consumer, provider];
        const referenceMap = createNativeCandidateReferenceMap({
          sourceConfig: consumer,
          generatedConfig: consumer,
          checker: 'tsc',
          parsed,
          files: new Map(),
          coverage: readFixtureSourceCoverage(configPaths),
          roots: [...parsed.fileNames, ...providerParsed.fileNames],
          configs: configPaths,
          declarations: [],
          referenceProjects: [
            {
              generatedConfig: provider,
              checker: 'tsc',
              parsed: providerParsed,
            },
          ],
          requiresDelegationProof: false,
        });
        const requestedFile = fixture.path('provider', file);
        expect(referenceMap?.lookup(requestedFile)).toEqual({
          file: requestedFile,
          referenceConfig: registered ? provider : null,
          declarationOutput:
            output === null ? null : fixture.path('provider', output),
          qualified: true,
        });
      } finally {
        await fixture.cleanup();
      }
    },
  );
});
