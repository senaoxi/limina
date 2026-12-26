import { writeFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { readCheckIssueSnapshot } from '../../src/check-reporting/snapshot';
import { expectLiminaSuccess, runFixtureLimina } from '../helpers/assertions';
import { prepareFixture } from '../helpers/fixture';

it('keeps governance reuse details in verbose Flow and out of check totals', async () => {
  const fixture = await prepareFixture('managed-outputs');
  try {
    await writeFile(
      fixture.configPath,
      `export default {
        regions: {
          checkers: { tsc: { include: ['packages/library/tsconfig.json'] } },
          },
        source: { knip: false },
        proof: { allowlist: [{file: 'limina.config.mts', reason: 'Test harness configuration'}] },
      };`,
    );
    await writeFile(
      fixture.path('repo/packages/library/src/consumer.ts'),
      "export { managedValue } from './index';",
    );
    const check = async (...flags: string[]) => {
      const result = await runFixtureLimina(fixture, ['check', ...flags]);
      expectLiminaSuccess(result);
      const snapshot = await readCheckIssueSnapshot(fixture.cwd);
      expect(snapshot?.issues).toEqual([]);
      const totals = snapshot?.run?.tasks.map((task) => ({
        name: task.issueTask,
        passed: task.checksPassed,
        total: task.checksTotal,
        items: task.checkItems?.map((item) => item.name),
      }));
      expect(totals).toBeDefined();
      return { output: result.stdout, totals };
    };
    const cold = await check('--verbose');
    expect(cold.output).toContain('0 projects reused · 1 project checked');
    expect(cold.output).toContain(
      '0 import files reused · 1 import file checked',
    );
    expect(cold.output).toContain('Coverage checked');
    const plain = await check();
    expect(plain.output).not.toMatch(/reused|Collected facts/u);
    const hot = await check('--verbose');
    expect(hot.output).toContain('1 project reused · 0 projects checked');
    expect(hot.output).toContain(
      '1 import file reused · 0 import files checked',
    );
    expect(hot.output).toContain('Coverage reused');
    expect(hot.totals).toEqual(plain.totals);
    expect(hot.totals).toEqual(cold.totals);
  } finally {
    await fixture.cleanup();
  }
});
