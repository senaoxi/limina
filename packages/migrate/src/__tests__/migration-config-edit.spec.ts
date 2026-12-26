import type { LiminaConfig } from 'limina';
import { expect, it } from 'vitest';
import { addStaticConfigExclusions } from '../migration/config-edit';

const additions = ['packages/app/tsconfig.json'];

it.each([
  'export default { /* keep root comment */ };',
  'import { defineConfig as define } from "limina"; export default define({ /* keep root comment */ });',
  'const config = { /* keep root comment */ }; export default config;',
  'const rules = []; const config = {regions: {checkers:{auto:{exclude:rules}}}}; export default config;',
])(
  'preserves module syntax while inserting one exact exclusion into %s',
  (original) => {
    const edited = addStaticConfigExclusions(
      'limina.config.mts',
      original,
      additions,
    );
    expect(edited).toContain('"packages/app/tsconfig.json"');
    expect(edited.slice(0, edited.indexOf('\n'))).toBe(
      original.slice(0, edited.indexOf('\n')),
    );
    const originalSuffix = original.slice(original.lastIndexOf('}'));
    expect(edited.endsWith(originalSuffix)).toBe(true);
  },
);

it.each([
  'export default { regions: { checkers: { auto: {} } }, pipelines: { types: ["checker:build"] }, concurrency: { tasks: 1 } };',
  'const boundary = { checkers: { tsc: { include: ["tsconfig.json"] } } }; export default { regions: boundary };',
  'export default { regions: { scope: { extendNestedPackageScopes: true } } };',
  String.raw`export default { regions: { checkers: { '\x61uto': { exclude: ['tools/**'] } } } };`,
  'export default { regions: { checkers: { auto: { useTsgo: true, exclude: ["scratch/**", "!scratch/keep/tsconfig.json",] } } } };',
])(
  'retains existing settings when excluding automatic Checker entries: %s',
  async (original) => {
    const edited = addStaticConfigExclusions(
      'limina.config.mts',
      original,
      additions,
    );
    const before = (
      await import(`data:text/javascript,${encodeURIComponent(original)}`)
    ).default as LiminaConfig;
    const after = (
      await import(`data:text/javascript,${encodeURIComponent(edited)}`)
    ).default as LiminaConfig;
    expect(after).toEqual({
      ...before,
      regions: {
        ...before.regions,
        checkers: {
          ...before.regions?.checkers,
          auto: {
            ...before.regions?.checkers?.auto,
            exclude: [
              ...(before.regions?.checkers?.auto?.exclude ?? []),
              ...additions,
            ],
          },
        },
      },
    });
  },
);

it.each([
  'export default () => ({});',
  'export default Promise.resolve({});',
  'export default {regions:{checkers:{auto:{exclude:[process.env.rule]}}}};',
  'export default {regions:{checkers:{auto:{exclude:[...rules]}}}};',
  'const base = {}; export default {...base};',
  'const config = {}; (config.regions ??= {}).scope = {}; export default config;',
])(
  'preserves unsupported module rather than serializing its evaluated value: %s',
  (original) => {
    expect(() =>
      addStaticConfigExclusions('limina.config.mts', original, additions),
    ).toThrow('Cannot persist exact tsconfig exclusions');
  },
);
