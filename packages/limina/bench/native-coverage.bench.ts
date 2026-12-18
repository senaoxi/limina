import assert from 'node:assert/strict';
import ts from 'typescript';
import { afterAll, bench } from 'vitest';
import { deriveCompilerCoverage } from '../src/core/typescript-semantic/compiler-coverage';
import { compilerPathPolicy } from '../src/core/typescript-semantic/compiler-path-key';
import type {
  NativeFileIdentity,
  SourceConfigCoverageIndex,
} from '../src/domain/analysis/native-coverage';
import {
  decideNativeFrontier,
  type NativeFrontierDecision,
} from '../src/domain/analysis/native-evidence';
import { freezeNativeData } from '../src/domain/analysis/native-evidence-freeze';

const inputVersion = 'workspace-v1';
function file(lexicalPath: string): NativeFileIdentity {
  return {
    lexicalPath,
    physical: {
      state: 'verified',
      canonicalId: lexicalPath,
      evidenceId: `identity:${lexicalPath}`,
      inputVersion,
    },
  };
}

const configurations = Array.from({ length: 96 }, (_, slot) => {
  const directory = `/workspace/packages/pkg-${slot}`;
  return {
    configId: `${directory}/tsconfig.json`,
    inputVersion,
    state: 'enumerated' as const,
    evidenceId: `membership-${slot}`,
    complete: true,
    members: [
      file(`${directory}/src/index.ts`),
      file(`${directory}/src/types.d.ts`),
      file(`/workspace/shared/pair-${Math.floor(slot / 2)}.ts`),
    ],
  };
});
const index = freezeNativeData({
  configurations,
  inputVersion,
  universe: {
    id: 'workspace',
    revision: '1',
    inputVersion,
    selectionEvidenceId: 'entries',
    scopeFingerprint: 'packages',
    sourceConfigIds: configurations.map((config) => config.configId),
    discovery: 'closed',
  },
} satisfies SourceConfigCoverageIndex);
const { key } = compilerPathPolicy(ts, {
  getCurrentDirectory: () => '/workspace',
  getCanonicalFileName: (path) => path,
});
const external = freezeNativeData(
  file('/workspace/node_modules/shared/index.d.ts'),
);
assert.equal(deriveCompilerCoverage(index, external, key).state, 'uncovered');
const requests = index.configurations.flatMap(({ configId, members }, slot) => {
  const next =
    index.configurations[(slot + 1) % configurations.length]!.members;
  return [
    { configId, target: members[0]!, root: true, kind: 'implementation' },
    { configId, target: next[0]!, root: false, kind: 'implementation' },
    { configId, target: next[2]!, root: false, kind: 'implementation' },
    { configId, target: next[1]!, root: false, kind: 'declaration' },
    { configId, target: external, root: false, kind: 'declaration' },
  ] as const;
});

const result: { decisions?: NativeFrontierDecision[] } = {};
bench(
  'resolve compiler coverage and traversal boundaries for 480 inputs',
  () => {
    result.decisions = requests.map(({ configId, target, root, kind }) =>
      decideNativeFrontier({
        consumerConfigId: configId,
        coverage: deriveCompilerCoverage(index, target, key),
        root,
        kind,
      }),
    );
  },
);

afterAll(() => {
  assert.deepStrictEqual(
    result.decisions,
    configurations.flatMap(() => [
      { action: 'expand', basis: 'root' },
      { action: 'stop', reason: 'foreign-implementation' },
      { action: 'stop', reason: 'ambiguous-implementation' },
      { action: 'stop', reason: 'declaration-context-boundary' },
      { action: 'expand', basis: 'consumer-declaration' },
    ]),
  );
});
