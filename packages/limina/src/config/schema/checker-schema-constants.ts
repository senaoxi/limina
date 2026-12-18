export const unsupportedCheckerNameReason =
  'regions.checkers keys must be one of: auto, tsc, tsgo, vue-tsc, svelte-check, astro.';
export const legacyAutoCheckerConfigReason =
  'regions.checkers.mode was removed; migrate to regions.checkers.auto: { exclude, useTsgo }.';

export const checkerConfigKeys: Set<string> = new Set(['exclude', 'include']);
export const autoCheckerKeys: Set<string> = new Set(['exclude', 'useTsgo']);
export const checkerNames: Set<string> = new Set([
  'tsc',
  'tsgo',
  'vue-tsc',
  'svelte-check',
  'astro',
]);
