import { expect, it } from 'vitest';
import { affectedProjects, indexConsumers } from '../governance/impact';

it('propagates only along consumed edges and widens an unknown input', () => {
  const projects = ['a', 'b', 'c', 'd'].map((path) => ({
    path,
    files: [path],
  }));
  const rows = new Map([
    ['a', { digest: '1', targets: ['b'] }],
    ['b', { digest: '2', targets: ['c'] }],
    ['c', { digest: '3', targets: ['a', 'external'] }],
    ['d', { digest: '4', targets: [] }],
  ]);
  const index = indexConsumers(projects, rows);
  expect(affectedProjects(index, ['external'])).toEqual(
    new Set(['a', 'b', 'c']),
  );
  expect(affectedProjects(index, ['d'])).toEqual(new Set(['d']));
  expect(affectedProjects(index, ['missing'])).toBeUndefined();
  rows.delete('a');
  expect(affectedProjects(indexConsumers(projects, rows), ['b'])).toEqual(
    new Set(['b']),
  );
});
