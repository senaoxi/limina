import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createFixture } from '../../bench/vue-incremental/fixture';
import { runVueIncrementalCases } from '../../bench/vue-incremental/unprofiled';
import { liminaBinPath } from '../helpers/run-limina';

it('reuses the warm Vue graph and checks fresh declarations and references after each edit', async () => {
  const output = mkdtempSync(path.join(tmpdir(), 'limina-vue-incremental-'));
  const work = path.join(output, 'workspace');
  try {
    mkdirSync(work);
    createFixture(work, path.resolve(import.meta.dirname, '../../../..'));
    const [graph, warmGraph, ...checks] = await runVueIncrementalCases({
      cli: liminaBinPath,
      dryRun: false,
      output,
      work,
    });

    const references = { app: ['shared'], shared: ['core'], core: [] };
    expect(graph).toMatchObject({
      caseId: 'graph-prepare-cold',
      verification: {
        cacheRevision: expect.any(String),
        generatedGraphDigest: expect.any(String),
        references,
      },
    });
    expect(warmGraph.caseId).toBe('graph-prepare-warm');
    expect(warmGraph.verification).toEqual(graph.verification);

    const unchanged = { references, declarationExports: [] };
    expect(checks).toMatchObject([
      { caseId: 'cold', verification: unchanged },
      { caseId: 'warm', verification: unchanged },
      {
        caseId: 'same-edge',
        verification: {
          references,
          declarationExports: [
            'export { value as directShared } from "@bench/shared";',
          ],
        },
      },
      {
        caseId: 'edited',
        verification: {
          references: { ...references, app: ['core', 'shared'] },
          declarationExports: [
            'export { value as directCore } from "@bench/core";',
          ],
        },
      },
    ]);
    const reports = checks.map(({ verification }) => verification);
    for (const report of reports) {
      expect(report).toMatchObject({
        cacheRevision: expect.any(String),
        openIssues: 0,
        profiled: false,
        result: 'passed',
        startedAt: expect.any(String),
        status: 'completed',
      });
      expect(report.passedTasks).toBeGreaterThan(0);
    }
    expect(new Set(reports.map((report) => report.startedAt)).size).toBe(4);
    const [cold, warm, sameEdge, edited] = reports;
    expect(warm.cacheRevision).toBe(cold.cacheRevision);
    expect(sameEdge.cacheRevision).not.toBe(cold.cacheRevision);
    expect(edited.cacheRevision).not.toBe(cold.cacheRevision);
  } finally {
    rmSync(output, { force: true, recursive: true });
  }
});
