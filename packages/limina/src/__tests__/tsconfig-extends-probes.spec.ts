import { writeFile } from 'node:fs/promises';
import { expect, it, onTestFinished } from 'vitest';
import { collectUserTsconfigGraph } from '../core/tsconfig/user-graph';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

it('tracks missing extends candidates through nested lists and retires them when the exact file wins', async () => {
  const fixture = await createSemanticRepairFixture({
    'package.json': '{"name":"extends-probes","private":true}',
    'limina.config.mjs': 'export default {};',
    'tsconfig.json': '{"extends":["./config/via.json","./exact"]}',
    'config/via.json': '{"extends":["./selection","./future.base"]}',
    'config/selection.json': '{}',
    exact: '{}',
  });
  onTestFinished(fixture.cleanup);
  const config = withFixtureGovernanceRoot({
    configPath: fixture.path('limina.config.mjs'),
    rootDir: fixture.root,
  });
  const read = () =>
    collectUserTsconfigGraph({
      config,
      entryConfigPaths: [fixture.path('tsconfig.json')],
      isInActivatedRegion: () => true,
    }).nodes[0]!;
  const selection = fixture.path('config/selection');
  const absent = [
    fixture.path('config/future.base'),
    fixture.path('config/future.base.json'),
  ];
  const before = read();
  expect(before.extendedSourceFiles).toContain(
    fixture.path('config/selection.json'),
  );
  expect(before.unresolvedExtends).toEqual([...absent, selection]);
  await writeFile(selection, '{}');
  const after = read();
  expect(after.extendedSourceFiles).toContain(selection);
  expect(after.extendedSourceFiles).not.toContain(
    fixture.path('config/selection.json'),
  );
  expect(after.unresolvedExtends).toEqual(absent);
});
