import { createImportAnalysisContext } from '#core/import-graph/context';
import { expect, it, onTestFinished } from 'vitest';
import { prepareCheckerOwnership } from '../core/build-graph/checker-ownership-resolution';
import { prepareCheckerGraph } from '../core/build-graph/prepare-checkers';
import { getBuildGraphWorkspace } from '../core/build-graph/workspace-input';
import { WorkspaceRegionPathIndex } from '../core/workspace/validated-context';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

async function createOutputFixture(
  liminaOptions: unknown,
  solutionOptions?: unknown,
) {
  const leaf = (name: string, options?: unknown) =>
    JSON.stringify({
      compilerOptions: { noLib: true, types: [] },
      files: [`${name}.ts`],
      liminaOptions: options,
    });
  const fixture = await createSemanticRepairFixture({
    'package.json': '{"name":"output-discovery","private":true}',
    'limina.config.mjs': 'export default {}',
    'tsconfig.json': JSON.stringify({
      files: [],
      references: [
        { path: './nested/tsconfig.json' },
        { path: './tsconfig.other.json' },
        { path: './tsconfig.check.json' },
      ],
    }),
    'nested/tsconfig.json': JSON.stringify({
      files: [],
      liminaOptions: solutionOptions,
      references: [{ path: '../tsconfig.main.json' }],
    }),
    'tsconfig.main.json': leaf('main', { outputs: {} }),
    'tsconfig.other.json': leaf('other', liminaOptions),
    'tsconfig.check.json': leaf('check'),
    'main.ts': 'export const main = 1;',
    'other.ts': 'export const other = 2;',
    'check.ts': 'export const check = 3;',
    'bundle/tsconfig.json': '{"files":["generated.ts"]}',
    'bundle/generated.ts': 'export const generated = 4;',
  });
  onTestFinished(fixture.cleanup);
  const config = withFixtureGovernanceRoot({
    rootDir: fixture.root,
    configPath: fixture.path('limina.config.mjs'),
  });
  const workspace = await getBuildGraphWorkspace({ config });
  const activatedRegions = new WorkspaceRegionPathIndex(workspace);
  const importAnalysisContext = createImportAnalysisContext({
    projectRootDir: fixture.root,
  });
  onTestFinished(() => importAnalysisContext.dispose?.());
  const options = {
    activatedRegions,
    config,
    importAnalysisContext,
    workspaceSourceConfigPaths: workspace.sourceConfigPaths,
  };
  return { fixture, options };
}

it('keeps the output boundary and source owner when deferring a leaf output error', async () => {
  const { fixture, options } = await createOutputFixture({
    outputs: { outDir: 'bundle', declarationMap: 'true' },
  });
  const buildOutputDiagnostics = new Map<string, readonly string[]>();
  const ownership = await prepareCheckerOwnership({
    ...options,
    buildOutputDiagnostics,
  });
  const other = fixture.path('tsconfig.other.json');
  const generated = fixture.path('bundle/tsconfig.json');
  expect(options.activatedRegions.classifyPath(generated).output?.rootDir).toBe(
    fixture.path('bundle'),
  );
  expect(options.activatedRegions.isSourceConfigPath(generated)).toBe(false);
  expect(ownership.ownershipPlan.typeConfigs.get(other)?.finalOwner).toBe(
    'tsc',
  );
  const [selection] = ownership.selections;
  const result = prepareCheckerGraph({
    activatedRegions: options.activatedRegions,
    buildOutputDiagnostics,
    config: options.config,
    frozenProjectsByConfigPath: ownership.frozenProjectsByConfigPath,
    ownershipPlan: ownership.ownershipPlan,
    selection: selection!,
  });
  expect(buildOutputDiagnostics.get(other)).toEqual([
    expect.stringContaining('liminaOptions.outputs.declarationMap'),
  ]);
  const outputs = new Map(
    result.primaryProjects.map((project) => [
      project.configPath,
      project.outputOptions,
    ]),
  );
  expect(outputs.get(other)).toBeNull();
  expect(outputs.get(fixture.path('tsconfig.main.json'))?.outDir).toBe(
    fixture.path('dist'),
  );
  expect(outputs.get(fixture.path('tsconfig.check.json'))).toBeNull();
  expect(buildOutputDiagnostics.has(fixture.path('tsconfig.check.json'))).toBe(
    false,
  );
  await expect(prepareCheckerOwnership(options)).rejects.toThrow(
    'liminaOptions.outputs.declarationMap',
  );
});

it('keeps a misplaced output declaration traceable through a nested solution', async () => {
  const { fixture, options } = await createOutputFixture(undefined, {
    outputs: { outDir: 'bundle' },
  });
  const buildOutputDiagnostics = new Map<string, readonly string[]>();
  const ownership = await prepareCheckerOwnership({
    ...options,
    buildOutputDiagnostics,
  });
  const solution = fixture.path('tsconfig.json');
  const nested = fixture.path('nested/tsconfig.json');
  const main = fixture.path('tsconfig.main.json');
  expect(buildOutputDiagnostics.get(nested)).toEqual([
    expect.stringContaining('only allowed on ordinary source leaf configs'),
  ]);
  expect(buildOutputDiagnostics.has(solution)).toBe(false);
  expect(buildOutputDiagnostics.has(main)).toBe(false);
  const { solutions } = ownership.ownershipPlan;
  expect(solutions.get(solution)?.directReferencePaths).toContain(nested);
  expect(solutions.get(solution)?.sourceConfigPaths).toContain(main);
  expect(solutions.get(nested)?.directReferencePaths).toEqual([main]);
});

it('keeps non-output metadata errors blocking during target discovery', async () => {
  const { options } = await createOutputFixture(false);
  await expect(
    prepareCheckerOwnership({ ...options, buildOutputDiagnostics: new Map() }),
  ).rejects.toThrow('liminaOptions must be an object');
});
