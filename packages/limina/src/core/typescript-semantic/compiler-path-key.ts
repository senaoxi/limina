import ts from 'typescript';
import { NATIVE_PROGRAM_ADAPTER } from './native-program-api';

import {
  compilerPathPolicy,
  type CompilerPathPolicy,
  type PathHost,
} from '#utils/compiler-path-policy';
export { compilerPathPolicy } from '#utils/compiler-path-policy';

const cachedNative: {
  caseSensitive: boolean | undefined;
  contract: string | undefined;
  directory: string | undefined;
  policy: CompilerPathPolicy | undefined;
} = {
  caseSensitive: undefined,
  contract: undefined,
  directory: undefined,
  policy: undefined,
};

function getNativePolicyEntry(): {
  readonly contract: string;
  readonly policy: CompilerPathPolicy;
} {
  const directory = ts.sys.getCurrentDirectory();
  const isCaseSensitive = ts.sys.useCaseSensitiveFileNames;
  if (
    cachedNative.policy !== undefined &&
    cachedNative.contract !== undefined &&
    cachedNative.directory === directory &&
    cachedNative.caseSensitive === isCaseSensitive
  ) {
    return {
      contract: cachedNative.contract,
      policy: cachedNative.policy,
    };
  }
  const policy = compilerPathPolicy(ts, ts.createCompilerHost({}));
  const contract = JSON.stringify([NATIVE_PROGRAM_ADAPTER, policy.identity]);
  cachedNative.directory = directory;
  cachedNative.caseSensitive = isCaseSensitive;
  cachedNative.policy = policy;
  cachedNative.contract = contract;
  return { contract, policy };
}

/**
Native Programs use createCompilerHost's current directory and case policy.
*/
export function nativeCompilerPathPolicy(): CompilerPathPolicy {
  return getNativePolicyEntry().policy;
}

export function nativeHostContract(
  compiler: typeof ts = ts,
  host?: PathHost,
): string {
  if (compiler === ts && host === undefined) {
    return getNativePolicyEntry().contract;
  }
  return JSON.stringify([
    NATIVE_PROGRAM_ADAPTER,
    compilerPathPolicy(compiler, host ?? compiler.createCompilerHost({}))
      .identity,
  ]);
}
