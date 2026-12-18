import { expect, it } from 'vitest';
import {
  affectedConsumers,
  affectedProjects,
  type FactSignature,
  indexConsumers,
} from '../governance/impact';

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
const implementations = new Set(['a', 'b', 'c', 'd']);
const index = indexConsumers(projects, rows, implementations);

it('defers bounded imports while retaining direct reads of external and declaration inputs', () => {
  expect(affectedProjects(index, ['external'])).toEqual(new Set(['c']));
  expect(affectedProjects(index, ['c'])).toEqual(new Set(['c']));
  const declarations = indexConsumers(projects, rows, new Set());
  expect(affectedProjects(declarations, ['c'])).toEqual(new Set(['b', 'c']));
  const withResource = new Map<string, FactSignature>(rows);
  withResource.set('b', { digest: '2', targets: ['c'], resources: ['c'] });
  const resources = indexConsumers(projects, withResource, implementations);
  expect(affectedProjects(resources, ['c'])).toEqual(new Set(['b', 'c']));
  expect(affectedProjects(index, ['d'])).toEqual(new Set(['d']));
  expect(affectedProjects(index, ['c', 'missing'])).toBeUndefined();
  const deleted = new Map(rows);
  deleted.delete('a');
  expect(
    affectedProjects(indexConsumers(projects, deleted, implementations), ['b']),
  ).toEqual(new Set(['b']));
});

it('stops at the first unchanged subscription, including a changed external declaration', () => {
  const first = affectedProjects(index, ['external'])!;
  const collected = new Map<string, FactSignature>([['c', rows.get('c')!]]);
  expect(affectedConsumers(index, first, rows, collected)).toEqual(new Set());

  collected.set('c', { digest: 'new', targets: ['a', 'external'] });
  const second = affectedConsumers(index, first, rows, collected);
  expect(second).toEqual(new Set(['b']));
  collected.set('b', rows.get('b')!);
  expect(affectedConsumers(index, second, rows, collected)).toEqual(new Set());
});

it('propagates resolution changes without re-entering cycles or using uncollected rows', () => {
  const first = affectedProjects(index, ['c', 'b'])!;
  const collected = new Map<string, FactSignature>([
    ['b', { digest: '2', targets: ['d'] }],
  ]);
  expect(() => affectedConsumers(index, first, rows, collected)).toThrow(
    'Incomplete governance fact collection',
  );
  collected.set('c', { digest: 'changed', targets: ['a', 'external'] });
  const last = affectedConsumers(index, first, rows, collected);
  expect(last).toEqual(new Set(['a']));
  collected.set('a', { digest: 'changed', targets: ['b'] });
  expect(affectedConsumers(index, last, rows, collected)).toEqual(new Set());
});
