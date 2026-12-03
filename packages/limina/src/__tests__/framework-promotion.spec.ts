import { describe, expect, it } from 'vitest';
import type { CheckerOwner } from '../core/build-graph/checker-ownership-types';
import { computeFrameworkPromotion } from '../core/build-graph/framework-promotion';

type Request = Parameters<typeof computeFrameworkPromotion>[1][number];

function request(
  from: string,
  to: string,
  requestId: string,
  originalSeq: number,
  eligibility: Request['eligibility'] = 'qualified',
): Request {
  return {
    from,
    to,
    key: {
      contextId: from,
      workId: from,
      requestId,
      originalSeq,
      provenance: 'test-observation',
    },
    eligibility,
  };
}

describe('framework promotion proposal', () => {
  it('reaches a fixed point through a pending cycle and stops at locked owners', () => {
    const owners = new Map<string, CheckerOwner>([
      ['a', { kind: 'pending' }],
      ['b', { kind: 'pending' }],
      ['c', { kind: 'pending' }],
      ['d', { kind: 'pending' }],
      ['astro', { kind: 'resolved', checker: 'astro' }],
      ['svelte', { kind: 'resolved', checker: 'svelte-check' }],
      ['tsc', { kind: 'resolved', checker: 'tsc' }],
    ]);
    const result = computeFrameworkPromotion(owners, [
      request('a', 'b', 'a-to-b', 0),
      request('b', 'a', 'b-to-a', 0),
      request('b', 'astro', 'b-to-astro', 1),
      request('astro', 'svelte', 'astro-to-svelte', 0),
      request('c', 'tsc', 'c-to-tsc', 0),
      request('tsc', 'astro', 'tsc-to-astro', 0),
      request('svelte', 'd', 'svelte-to-d', 0),
    ]);
    expect(result.decisions).toEqual([
      { configPath: 'a', state: 'promoted', checker: 'astro' },
      { configPath: 'b', state: 'promoted', checker: 'astro' },
      { configPath: 'c', state: 'pending' },
      { configPath: 'd', state: 'pending' },
    ]);
  });

  it('picks shortest witnesses with stable config and request tie-breakers', () => {
    const owners = new Map<string, CheckerOwner>([
      ['entry', { kind: 'pending' }],
      ['b', { kind: 'pending' }],
      ['a', { kind: 'pending' }],
      ['astro', { kind: 'resolved', checker: 'astro' }],
      ['vue', { kind: 'resolved', checker: 'vue-tsc' }],
    ]);
    const first = request('entry', 'a', 'import', 1);
    const last = request('a', 'astro', 'end', 0);
    const direct = request('entry', 'vue', 'vue-direct', 4);
    const requests = [
      request('entry', 'b', 'go-to-b', 0),
      request('entry', 'a', 'require', 2),
      request('b', 'astro', 'other-end', 0),
      request('a', 'vue', 'vue-via-a', 1),
      first,
      last,
      direct,
    ];
    const result = computeFrameworkPromotion(owners, requests);
    expect(
      result.decisions.find((decision) => decision.configPath === 'entry'),
    ).toEqual({
      configPath: 'entry',
      state: 'conflict',
      witnesses: [
        { checker: 'astro', path: [first, last] },
        { checker: 'vue-tsc', path: [direct] },
      ],
    });
    const reverseOwners = new Map([...owners].toReversed());
    const reverseResult = computeFrameworkPromotion(
      reverseOwners,
      requests.toReversed(),
    );
    expect(reverseResult).toEqual(result);
  });

  it('keeps unproved requests independent from a qualified edge to the same provider', () => {
    const owners = new Map<string, CheckerOwner>([
      ['root', { kind: 'pending' }],
      ['astro', { kind: 'resolved', checker: 'astro' }],
      ['svelte', { kind: 'resolved', checker: 'svelte-check' }],
      ['vue', { kind: 'resolved', checker: 'vue-tsc' }],
    ]);
    const astro = request('root', 'astro', 'proved-absent', 0, 'not-required');
    const svelte = request('root', 'svelte', 'svelte-miss', 1, 'unavailable');
    const vue = request('root', 'vue', 'vue-miss', 2, 'unavailable');
    const implementation = request('root', 'vue', 'native-ts', 3);
    expect(
      computeFrameworkPromotion(owners, [astro, svelte, vue, implementation]),
    ).toEqual({
      decisions: [
        { configPath: 'root', state: 'promoted', checker: 'vue-tsc' },
      ],
      unavailable: [svelte, vue],
    });
  });
});
