import semver from 'semver';
import {
  externalCheckerDependencyContracts,
  isSupportedDependencyVersion,
  liminaRuntimeDependencyContracts,
} from '../dependency-contract';
import type {
  VueSemanticAdapter,
  VueSemanticAdapterFamily,
  VueSemanticVersionTuple,
} from './vue-semantic-types';

const VUE_TSC_CONTRACT = externalCheckerDependencyContracts['vue-tsc'];
const TYPESCRIPT_CONTRACT = liminaRuntimeDependencyContracts.typescript;

function resolveAdapterFamily(
  tuple: VueSemanticVersionTuple,
): VueSemanticAdapterFamily | null {
  if (
    !isSupportedDependencyVersion({
      contract: VUE_TSC_CONTRACT,
      version: tuple.vueTsc,
    }) ||
    !isSupportedDependencyVersion({
      contract: TYPESCRIPT_CONTRACT,
      version: tuple.typeScript,
    })
  ) {
    return null;
  }
  const major = semver.major(tuple.vueTsc);
  if (major === 2) return 'vue-tsc-2.2';
  return major === 3 ? 'vue-tsc-3.2' : null;
}

export function formatVueSemanticVersionTuple(
  tuple: VueSemanticVersionTuple,
): string {
  return `vue-tsc ${tuple.vueTsc}, @vue/language-core ${tuple.languageCore}, @volar/typescript ${tuple.volarTypeScript}, TypeScript ${tuple.typeScript}`;
}

export function resolveVueSemanticAdapter(
  tuple: VueSemanticVersionTuple,
): VueSemanticAdapter {
  const family = resolveAdapterFamily(tuple);
  if (family !== null) return { family, kind: 'supported' };
  return {
    kind: 'unsupported',
    reason: `Unsupported vue-tsc toolchain: ${formatVueSemanticVersionTuple(tuple)}.`,
  };
}

export function isSupportedVueSemanticVersionTuple(
  tuple: VueSemanticVersionTuple,
): boolean {
  return resolveVueSemanticAdapter(tuple).kind === 'supported';
}

export function isVueCacheTuple(tuple: VueSemanticVersionTuple): boolean {
  return (
    tuple.typeScript === '6.0.3' &&
    tuple.vueTsc === '3.2.4' &&
    tuple.languageCore === '3.2.4' &&
    tuple.volarTypeScript === '2.4.27'
  );
}
