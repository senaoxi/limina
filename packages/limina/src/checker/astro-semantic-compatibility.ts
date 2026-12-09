import semver from 'semver';
import {
  externalCheckerDependencyContracts,
  isSupportedDependencyVersion,
  liminaRuntimeDependencyContracts,
} from '../dependency-contract';
import type {
  AstroSemanticAdapter,
  AstroSemanticAdapterFamily,
  AstroSemanticVersionTuple,
} from './astro-semantic-types';

const ASTRO_RANGE = '>=7.0.0 <8.0.0';
const CHECK_CONTRACT = externalCheckerDependencyContracts['@astrojs/check'];
const TYPESCRIPT_CONTRACT = liminaRuntimeDependencyContracts.typescript;

function resolveTransformFamily(
  tuple: AstroSemanticVersionTuple,
): AstroSemanticAdapterFamily | null {
  if (tuple.compiler !== undefined && tuple.astro2tsx === undefined) {
    return 'astro-7-check-0.9';
  }
  return tuple.astro2tsx !== undefined && tuple.compiler === undefined
    ? 'astro-7-check-0.9-astro2tsx'
    : null;
}

function isMatchesVersionRanges(tuple: AstroSemanticVersionTuple): boolean {
  return [
    semver.satisfies(tuple.astro, ASTRO_RANGE),
    isSupportedDependencyVersion({
      contract: CHECK_CONTRACT,
      version: tuple.check,
    }),
    isSupportedDependencyVersion({
      contract: TYPESCRIPT_CONTRACT,
      version: tuple.typeScript,
    }),
    isSupportedDependencyVersion({
      contract: TYPESCRIPT_CONTRACT,
      version: tuple.leafTypeScript,
    }),
    tuple.kitTypeScript === undefined ||
      isSupportedDependencyVersion({
        contract: TYPESCRIPT_CONTRACT,
        version: tuple.kitTypeScript,
      }),
  ].every(Boolean);
}

export function formatAstroSemanticVersionTuple(
  tuple: AstroSemanticVersionTuple,
): string {
  return [
    `astro ${tuple.astro}`,
    `@astrojs/check ${tuple.check}`,
    `@astrojs/language-server ${tuple.languageServer}`,
    ...(tuple.compiler === undefined
      ? []
      : [`@astrojs/compiler ${tuple.compiler}`]),
    ...(tuple.astro2tsx === undefined
      ? []
      : [`@astrojs/astro2tsx ${tuple.astro2tsx}`]),
    `@volar/language-core ${tuple.languageCore}`,
    `@volar/kit ${tuple.volarKit}`,
    `@volar/typescript ${tuple.volarTypeScript}`,
    `TypeScript ${tuple.typeScript}`,
    `leaf TypeScript ${tuple.leafTypeScript}`,
    ...(tuple.kitTypeScript === undefined
      ? []
      : [`Volar Kit TypeScript ${tuple.kitTypeScript}`]),
  ].join(', ');
}

export function resolveAstroSemanticAdapter(
  tuple: AstroSemanticVersionTuple,
): AstroSemanticAdapter {
  const family = isMatchesVersionRanges(tuple)
    ? resolveTransformFamily(tuple)
    : null;
  if (family !== null) return { family, kind: 'supported' };
  return {
    kind: 'unsupported',
    reason: `Unsupported Astro semantic toolchain: ${formatAstroSemanticVersionTuple(tuple)}.`,
  };
}

export function isSupportedAstroSemanticVersionTuple(
  tuple: AstroSemanticVersionTuple,
): boolean {
  return resolveAstroSemanticAdapter(tuple).kind === 'supported';
}
