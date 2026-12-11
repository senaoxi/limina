import { rename, writeFile } from 'node:fs/promises';
import { afterEach, expect, it } from 'vitest';
import { nativeCompilerPathPolicy } from '../core/typescript-semantic/compiler-path-key';
import { observeNativeFileIdentity } from '../core/typescript-semantic/native-file-identity';
import { NativeProgramFrontier } from '../core/typescript-semantic/native-program-frontier';
import { freezeNativeData } from '../domain/analysis/native-evidence-freeze';
import { withAnalysisReads } from '../utils/analysis-input';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function setup(file: string) {
  const contents = 'export {};';
  const fixture = await createSemanticRepairFixture({
    [file]: contents,
    'replacement.d.ts': contents,
  });
  cleanups.push(fixture.cleanup);
  const target = fixture.path(file);
  const owner = fixture.path('tsconfig.json');
  const consumer = fixture.path('tsconfig.consumer.json');
  const inputVersion = 'source-inputs';
  const index = {
    inputVersion,
    universe: {
      id: 'workspace',
      revision: inputVersion,
      inputVersion,
      selectionEvidenceId: 'workspace-selection',
      scopeFingerprint: 'workspace-scope',
      sourceConfigIds: [owner],
      discovery: 'closed' as const,
    },
    configurations: [
      {
        configId: owner,
        inputVersion,
        state: 'enumerated' as const,
        evidenceId: 'workspace-enumeration',
        members: [observeNativeFileIdentity(target, inputVersion)],
        complete: true,
      },
    ],
  };
  return { consumer, fixture, index, owner, target };
}

it('shares a verified Coverage proof while each consumer observes its own binding and frontier', async () => {
  const { consumer, index, owner, target } = await setup('entry.ts');
  const coverage = freezeNativeData(index);
  function inspect(frontier: NativeProgramFrontier) {
    const bindings: string[] = [];
    const attempt = withAnalysisReads(
      ({ descriptor }) => {
        if (descriptor?.kind === 'file-binding') bindings.push(descriptor.path);
      },
      () => {
        const result = frontier.inspect(target);
        frontier.identities.assertStable();
        return result;
      },
    );
    expect(bindings).toEqual([target, target]);
    return attempt;
  }

  const root = inspect(new NativeProgramFrontier(owner, [target], coverage));
  const foreign = inspect(new NativeProgramFrontier(consumer, [], coverage));
  expect(root.file).toBe(foreign.file);
  expect(root.coverage).toBe(foreign.coverage);
  expect(root.decision).toEqual({ action: 'expand', basis: 'root' });
  expect(foreign.decision).toEqual({
    action: 'stop',
    reason: 'foreign-implementation',
  });
});

it('rechecks declaration metadata and a replaced physical binding for each consumer', async () => {
  const { consumer, fixture, index, owner, target } = await setup('entry.d.ts');
  const coverage = freezeNativeData(index);
  const first = new NativeProgramFrontier(owner, [target], coverage);
  const prior = first.inspect(target);

  await writeFile(target, 'export declare const updated: boolean;');
  const second = new NativeProgramFrontier(consumer, [], coverage);
  expect(second.inspect(target).coverage).toBe(prior.coverage);
  expect(() => second.identities.assertStable()).not.toThrow();
  expect(() => first.identities.assertStable()).toThrow(
    'Native declaration input drift',
  );

  await rename(fixture.path('replacement.d.ts'), target);
  const current = new NativeProgramFrontier(consumer, [], coverage).inspect(
    target,
  );
  expect(current.file).not.toBe(prior.file);
  expect(current.coverage.gaps).toContain('lexical-identity-conflict');
});

it('keeps caller-owned indexes and custom path policies outside published proof reuse', async () => {
  const { consumer, index, owner, target } = await setup('entry.ts');
  const published = freezeNativeData(index);
  const stock = new NativeProgramFrontier(owner, [], published).inspect(target);
  const stockKey = nativeCompilerPathPolicy().key;
  const customKey = (file: string) => stockKey(file);
  const firstCustom = new NativeProgramFrontier(
    owner,
    [],
    published,
    undefined,
    customKey,
  ).inspect(target);
  const secondCustom = new NativeProgramFrontier(
    consumer,
    [],
    published,
    undefined,
    customKey,
  ).inspect(target);
  expect(firstCustom.coverage).toEqual(stock.coverage);
  expect(firstCustom.coverage).not.toBe(stock.coverage);
  expect(firstCustom.coverage).not.toBe(secondCustom.coverage);

  const callerOwned = Object.freeze(index);
  const before = new NativeProgramFrontier(owner, [], callerOwned).inspect(
    target,
  );
  index.configurations[0]!.members.length = 0;
  const after = new NativeProgramFrontier(consumer, [], callerOwned).inspect(
    target,
  );
  expect(before.coverage.state).toBe('unique');
  expect(after.coverage.state).toBe('uncovered');
});
