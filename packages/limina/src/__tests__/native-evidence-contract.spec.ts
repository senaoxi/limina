import ts from 'typescript';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  bindEvidenceEntry,
  EvidenceReader,
} from '../core/build-graph/evidence-reader';
import {
  jsonMembershipInputs,
  validateJsonInputMembership,
} from '../core/build-graph/json-input-membership';
import { retainNativeAnalysis } from '../core/build-graph/native-analysis-evidence';
import {
  nativeQueries,
  queryNativeEvidence,
} from '../core/build-graph/native-analysis-payload';
import type { DependencyAnalysisResult } from '../core/build-graph/types';
import { compilerFileKey } from '../core/typescript-semantic/compiler-coverage';
import { observeCompilerMembership } from '../core/typescript-semantic/compiler-membership';
import {
  compilerPathPolicy,
  nativeCompilerPathPolicy,
  nativeHostContract,
} from '../core/typescript-semantic/compiler-path-key';
import { independentModuleInputAbsence } from '../core/typescript-semantic/native-module-impact';
import {
  captureNativeEvidenceOrigin,
  lockNativeEvidenceContext,
  type NativeEvidenceContext,
  qualifyNativeEvidence,
} from '../domain/analysis/native-context';
import {
  deriveNativeCoverage,
  type NativeCoverage,
  type NativeFileIdentity,
  type SourceConfigCoverageIndex,
  type SourceConfigEnumeration,
} from '../domain/analysis/native-coverage';
import {
  decideNativeFrontier,
  type NativeCompletenessPartition,
  type NativeEvidenceSnapshot,
} from '../domain/analysis/native-evidence';
import {
  freezeNativeData,
  freezeNativeEvidence,
} from '../domain/analysis/native-evidence-freeze';
import {
  type DeclarationAvailability,
  type NativeCompilationObligation,
  summarizeCompilationObligation,
} from '../domain/analysis/native-obligation';

// These identifiers are opaque domain values, not filesystem fixtures. Actual
// filesystem/compiler identity proof belongs to the independent P0 experiment.
function file(
  lexicalPath = 'source',
  canonicalId = 'physical-source',
): NativeFileIdentity {
  return {
    lexicalPath,
    physical: {
      state: 'verified',
      canonicalId,
      evidenceId: 'stat+realpath',
      inputVersion: 'v1',
    },
  };
}

function staleFile(
  lexicalPath = 'source',
  canonicalId = 'physical-source',
  evidenceId = 'old',
): NativeFileIdentity {
  return {
    lexicalPath,
    physical: {
      state: 'verified',
      canonicalId,
      evidenceId,
      inputVersion: 'v0',
    },
  };
}

function unverifiedFile(
  lexicalPath = 'source',
  reason = 'identity unavailable',
): NativeFileIdentity {
  return { lexicalPath, physical: { state: 'unavailable', reason } };
}

function config(
  configId: string,
  members = [file()],
): Extract<SourceConfigEnumeration, { state: 'enumerated' }> {
  return {
    configId,
    members,
    state: 'enumerated',
    inputVersion: 'v1',
    complete: true,
    evidenceId: `members:${configId}`,
  };
}

function failedConfig(
  configId = 'B',
  impact: Extract<SourceConfigEnumeration, { state: 'failed' }>['impact'] = {
    kind: 'unbounded',
  },
): Extract<SourceConfigEnumeration, { state: 'failed' }> {
  return {
    configId,
    inputVersion: 'v1',
    state: 'failed',
    failureId: 'parse-failure',
    impact,
  };
}

function index(
  configurations: readonly SourceConfigEnumeration[],
  universeOverrides: Partial<SourceConfigCoverageIndex['universe']> = {},
): SourceConfigCoverageIndex {
  return {
    inputVersion: 'v1',
    universe: {
      id: 'activated-source-configs',
      revision: 'u1',
      inputVersion: 'v1',
      selectionEvidenceId: 'entries+solution-closure',
      scopeFingerprint: 'scope1',
      sourceConfigIds: ['A', 'B'],
      discovery: 'closed',
      ...universeOverrides,
    },
    configurations,
  };
}

function observeCoverage(
  configurations: readonly SourceConfigEnumeration[],
  target = file(),
  universeOverrides: Partial<SourceConfigCoverageIndex['universe']> = {},
) {
  return deriveNativeCoverage(
    index(configurations, universeOverrides),
    target,
    compilerFileKey,
  );
}

function caseFileKey(
  isCaseSensitive: boolean,
  currentDirectory = '/workspace',
) {
  return compilerPathPolicy(ts, {
    getCurrentDirectory: () => currentDirectory,
    getCanonicalFileName: (name) =>
      isCaseSensitive ? name : name.toLowerCase(),
  }).key;
}

function memberConfigIds(coverage: NativeCoverage) {
  return coverage.members.map((member) => member.configId);
}

function frontier(
  coverage: NativeCoverage,
  options: {
    root?: boolean;
    kind?: 'declaration' | 'implementation';
    consumerConfigId?: string;
  } = {},
) {
  return decideNativeFrontier({
    root: options.root ?? true,
    kind: options.kind ?? 'declaration',
    consumerConfigId: options.consumerConfigId ?? 'A',
    coverage,
  });
}

interface CoverageCase {
  title: string;
  configs: readonly SourceConfigEnumeration[];
  target?: NativeFileIdentity;
  universe?: Partial<SourceConfigCoverageIndex['universe']>;
  state?: NativeCoverage['state'];
  completeness?: NativeCoverage['completeness'];
  members?: NativeCoverage['members'];
  memberIds?: string[];
  gaps?: string[];
  containsGap?: string;
}

describe.each(['mutable', 'published'] as const)(
  'source config coverage proof (%s)',
  (representation) => {
    const observe = (
      coverage: SourceConfigCoverageIndex,
      target: NativeFileIdentity,
      key = compilerFileKey,
    ) =>
      deriveNativeCoverage(
        representation === 'published' ? freezeNativeData(coverage) : coverage,
        target,
        key,
      );
    const observeConfigs = (
      configs: readonly SourceConfigEnumeration[],
      target = file(),
      universe: Partial<SourceConfigCoverageIndex['universe']> = {},
    ) => observe(index(configs, universe), target);

    it('does not replace the selected universe with successfully parsed configs', () => {
      const partial = observeConfigs([config('A')]);
      expect(partial.state).toBe('unavailable');
      expect(memberConfigIds(partial)).toEqual(['A']);
      expect(partial.gaps).toContain('config-unavailable:B');
      expect(observeConfigs([config('A'), config('B', [])]).state).toBe(
        'unique',
      );
    });

    it.each([true, false])(
      'checks normalized same-key bindings with case sensitivity %s',
      (isCaseSensitive) => {
        const key = caseFileKey(isCaseSensitive);
        const target = file('/workspace/types/api.d.ts');
        const spelling = isCaseSensitive
          ? '/workspace/types/./api.d.ts'
          : '/WORKSPACE/TYPES/./API.D.TS';
        const current = index([
          config('A', [file(spelling)]),
          config('B', [target]),
        ]);
        expect(observe(current, target, key).state).toBe('ambiguous');
        const conflict = index([
          config('A', [file(spelling, 'retargeted')]),
          config('B', [target]),
        ]);
        const coverage = observe(conflict, target, key);
        expect(coverage.state).toBe('unavailable');
        expect(coverage.gaps).toContain('lexical-identity-conflict');
        expect(frontier(coverage, { consumerConfigId: 'B' }).action).toBe(
          'stop',
        );
      },
    );

    it('keeps a fully uncovered target distinct from its owned physical alias', () => {
      const coverage = observeConfigs([
        config('A', [file('alias')]),
        config('B', []),
      ]);
      expect(coverage.state).toBe('uncovered');
      expect(coverage.members).toEqual([]);
      expect(
        frontier(coverage, { root: false, consumerConfigId: 'B' }),
      ).toEqual({ action: 'expand', basis: 'consumer-declaration' });
    });

    it.each([
      [[], [], 'uncovered'],
      [[file()], [], 'unique'],
      [[file()], [file()], 'ambiguous'],
    ] as const)(
      'distinguishes complete zero/one/many membership (%s, %s)',
      (a, b, state) => {
        expect(
          observeConfigs([config('A', [...a]), config('B', [...b])]).state,
        ).toBe(state);
      },
    );

    it.each<CoverageCase>([
      {
        title:
          'proves ambiguity with two positive members even before discovery closes',
        configs: [config('A'), config('B')],
        universe: { discovery: 'open' },
        state: 'ambiguous',
        completeness: 'incomplete',
      },
      {
        title:
          'does not merge different compiler keys sharing physical identity',
        configs: [config('A'), config('B', [file('symlink')])],
        state: 'unique',
        memberIds: ['A'],
      },
      {
        title:
          'does not borrow scope from an extends/generated config outside the universe',
        configs: [
          config('A', []),
          config('B', []),
          config('extends'),
          config('generated'),
        ],
        state: 'uncovered',
        members: [],
      },
      {
        title:
          'cannot prove unique when an alias identity has not been verified',
        configs: [
          config('A'),
          config('B', [unverifiedFile('other', 'stat failed')]),
        ],
        state: 'unavailable',
        containsGap: 'member-identity-unavailable',
      },
      {
        title:
          'rejects conflicting physical identities at the same lexical path',
        configs: [config('A'), config('B', [])],
        target: file('source', 'retargeted-physical-file'),
        state: 'unavailable',
        members: [],
        containsGap: 'lexical-identity-conflict',
      },
      {
        title: 'does not count a stale canonical alias as positive coverage',
        configs: [config('A', [staleFile('alias')]), config('B', [])],
        state: 'unavailable',
        members: [],
      },
      {
        title:
          'does not promote one current member and one stale lexical hit to ambiguity',
        configs: [
          config('A'),
          config('B', [staleFile('source', 'physical-source', 'old-identity')]),
        ],
        state: 'unavailable',
        memberIds: ['A'],
      },
      {
        title:
          'keeps gap order and only counts current records for selected ids',
        configs: [
          config('A'),
          { ...config('B'), inputVersion: 'v0' },
          config('outside'),
          { ...config('B'), complete: false },
          config('A'),
        ],
        universe: {
          sourceConfigIds: ['B', 'A', 'B', 'missing'],
          discovery: 'open',
        },
        state: 'unavailable',
        memberIds: ['B'],
        gaps: [
          'discovery-open',
          'duplicate-universe-member',
          'member-enumeration-open',
          'config-unavailable:A',
          'config-unavailable:missing',
        ],
      },
      {
        title: 'does not use a closed universe from an earlier input version',
        configs: [config('A'), config('B', [])],
        universe: { inputVersion: 'v0' },
        state: 'unavailable',
        members: [],
      },
      {
        title:
          'uses the compiler match regardless of preceding physical aliases',
        configs: [config('A', [file('alias'), file()]), config('B', [])],
        members: [
          {
            configId: 'A',
            membershipEvidenceId: 'members:A',
            match: 'lexical',
          },
        ],
      },
      {
        title:
          'retains stale same-key conflicts without borrowing a current alias',
        configs: [
          config('A', [staleFile('source', 'old-target'), file('alias')]),
          config('B', []),
        ],
        state: 'unavailable',
        members: [],
        gaps: ['member-identity-unavailable', 'lexical-identity-conflict'],
      },
    ])('$title', (row) => {
      const result = observeConfigs(row.configs, row.target, row.universe);
      if (row.state !== undefined) expect(result.state).toBe(row.state);
      if (row.completeness !== undefined)
        expect(result.completeness).toBe(row.completeness);
      if (row.members !== undefined)
        expect(result.members).toEqual(row.members);
      if (row.memberIds !== undefined)
        expect(memberConfigIds(result)).toEqual(row.memberIds);
      if (row.gaps !== undefined) expect(result.gaps).toEqual(row.gaps);
      if (row.containsGap !== undefined)
        expect(result.gaps).toContain(row.containsGap);
    });

    it('rejects stale target, member, config and discovery proofs independently', () => {
      const baseline = index([config('A'), config('B', [])]);
      const stale = staleFile();
      expect(observe(baseline, stale).state).toBe('unavailable');
      expect(
        observeConfigs([config('A', [stale]), config('B', [])]).state,
      ).toBe('unavailable');
      expect(
        observeConfigs([
          { ...config('A'), inputVersion: 'v0' },
          config('B', []),
        ]).members,
      ).toEqual([]);
      expect(
        observeConfigs([config('A'), config('B', [])], file(), {
          discovery: 'open',
        }).state,
      ).toBe('unavailable');
    });

    it.each([
      'stale-member',
      'stale-target',
      'unverified-member',
      'unverified-target',
    ])(
      'does not count %s lexical matches as confirmed membership',
      (condition) => {
        const invalid = condition.startsWith('stale')
          ? staleFile('source', 'physical-source', 'old-identity')
          : unverifiedFile();
        const member = condition.endsWith('member') ? invalid : file();
        const target = condition.endsWith('target') ? invalid : file();
        const result = observeConfigs(
          [config('A', [member]), config('B', [member])],
          target,
        );
        expect(result.members).toEqual([]);
        expect(result.state).toBe('unavailable');
      },
    );

    it('limits parse failures only through target-specific proven exclusions', () => {
      expect(observeConfigs([config('A'), failedConfig()]).state).toBe(
        'unavailable',
      );
      const excluded = failedConfig('B', {
        kind: 'proven-exclusion',
        evidenceId: 'validated-boundary',
        excludedCanonicalIds: ['physical-source'],
      });
      expect(observeConfigs([config('A'), excluded]).state).toBe('unique');
      expect(
        observeConfigs(
          [config('A'), excluded],
          file('elsewhere', 'other-identity'),
        ).state,
      ).toBe('unavailable');
    });

    it('does not use duplicate entries or incomplete enumeration to prove unique', () => {
      expect(
        observeConfigs([config('A'), config('A'), config('B', [])]).state,
      ).toBe('unavailable');
      expect(
        observeConfigs([config('A'), { ...config('B', []), complete: false }])
          .state,
      ).toBe('unavailable');
    });
  },
);

it('does not retain caller-owned memberships behind a shallow frozen index', () => {
  const members = [file()];
  const configs = [config('A', members), config('B', [])];
  const coverage = Object.freeze(index(configs));
  const before = deriveNativeCoverage(coverage, file(), compilerFileKey);
  expect(before.state).toBe('unique');
  members[0] = file('elsewhere', 'different-file');
  expect(deriveNativeCoverage(coverage, file(), compilerFileKey).state).toBe(
    'uncovered',
  );
  configs[1] = config('A');
  const duplicate = deriveNativeCoverage(coverage, file(), compilerFileKey);
  expect(duplicate.state).toBe('unavailable');
  expect(duplicate.gaps).toEqual([
    'config-unavailable:A',
    'config-unavailable:B',
  ]);
  expect(before.state).toBe('unique');
});

it('keeps compiler key policies independent for one published coverage index', () => {
  const target = file('/workspace/source.ts');
  const other = file('/workspace/SOURCE.ts', 'other-identity');
  const current = freezeNativeData(
    index([config('A', [target]), config('B', [other])]),
  );
  const exact = caseFileKey(true);
  const folded = caseFileKey(false);
  expect(deriveNativeCoverage(current, target, exact).state).toBe('unique');
  const conflict = deriveNativeCoverage(current, target, folded);
  expect(conflict.state).toBe('unavailable');
  expect(conflict.gaps).toEqual(['lexical-identity-conflict']);
  expect(deriveNativeCoverage(current, target, exact).state).toBe('unique');
});

describe('coverage-driven frontier contract', () => {
  const coveredDeclaration = { action: 'expand', basis: 'covered-declaration' };

  it('expands local declaration roots with unique or shared coverage', () => {
    for (const configs of [
      [config('A'), config('B', [])],
      [config('A'), config('B')],
    ])
      expect(frontier(observeCoverage(configs))).toEqual(coveredDeclaration);
  });

  it('allows local declaration input analysis before discovery closes', () => {
    const coverage = observeCoverage([config('A'), config('B')], file(), {
      discovery: 'open',
    });
    expect(coverage.state).toBe('ambiguous');
    expect(coverage.completeness).toBe('incomplete');
    expect(frontier(coverage)).toEqual(coveredDeclaration);
  });

  it('expands local declaration inputs despite unrelated coverage gaps', () => {
    const coverages = [
      observeCoverage([config('A')]),
      observeCoverage([config('A'), failedConfig()]),
      observeCoverage([config('A'), config('B', [])], file(), {
        discovery: 'open',
      }),
    ];
    for (const coverage of coverages) {
      expect(coverage.state).toBe('unavailable');
      expect(memberConfigIds(coverage)).toEqual(['A']);
      expect(frontier(coverage)).toEqual(coveredDeclaration);
    }
  });

  it.each([
    [[], [], 'uncovered'],
    [[file()], [], 'same-owner-non-root'],
    [[], [file()], 'foreign-implementation'],
    [[file()], [file()], 'ambiguous-implementation'],
  ] as const)(
    'stops a non-root implementation without manufacturing an edge (%s, %s)',
    (a, b, reason) => {
      const coverage = observeCoverage([
        config('A', [...a]),
        config('B', [...b]),
      ]);
      expect(
        frontier(coverage, { root: false, kind: 'implementation' }),
      ).toEqual({ action: 'stop', reason });
    },
  );

  it('retains uncovered declarations in the consumer and preserves root expansion', () => {
    const coverage = observeCoverage(
      [config('A', []), config('B', [])],
      file('lib.d.ts'),
    );
    expect(frontier(coverage, { root: false })).toEqual({
      action: 'expand',
      basis: 'consumer-declaration',
    });
    expect(frontier(coverage, { kind: 'implementation' })).toEqual({
      action: 'expand',
      basis: 'root',
    });
  });
});

function obligation() {
  return {
    requestIds: ['request-A'],
    id: 'obligation',
    consumerContextId: 'locked-A',
    consumerConfigId: 'A',
    targetConfigId: 'B',
    rawReferenceFingerprint: 'refs1',
    existence: {
      state: 'present' as const,
      proof: {
        kind: 'compiler-observation' as const,
        contextId: 'locked-A',
        evidenceId: 'compiler-include-and-emit',
        ruleOrObservation: 'composite-unit-boundary',
      },
    },
    structure: {
      state: 'satisfied' as const,
      contextId: 'locked-A',
      evidenceId: 'reference-redirect',
      rawReferenceFingerprint: 'refs1',
      mapping: {
        consumerConfigId: 'A',
        targetConfigId: 'B',
        redirectEvidenceIds: ['B-to-declaration'],
      },
    },
    artifact: { state: 'missing' as const, evidenceId: 'output-absent' },
  } satisfies NativeCompilationObligation;
}

describe('three independent compilation obligation axes', () => {
  const summarize = (overrides: Partial<NativeCompilationObligation> = {}) =>
    summarizeCompilationObligation({ ...obligation(), ...overrides });

  it.each([
    'available',
    'missing',
    'stale',
    'unknown',
    'not-applicable',
  ] as const)(
    'does not confuse satisfied structure with %s artifacts',
    (state) => {
      const artifacts: Record<typeof state, DeclarationAvailability> = {
        available: {
          state: 'available',
          evidenceId: 'validated-output',
          producerInputFingerprint: 'b1',
          outputFingerprint: 'd1',
          validatedMappingId: 'mapping1',
        },
        missing: { state: 'missing', evidenceId: 'missing' },
        stale: { state: 'stale', evidenceId: 'input-drift' },
        unknown: { state: 'unknown', reason: 'existence alone' },
        'not-applicable': { state: 'not-applicable', reason: 'no-declaration' },
      };
      expect(summarize({ artifact: artifacts[state] })).toBe(
        'already-satisfied',
      );
    },
  );

  it('requires independent existence proof even when owner and reference mapping are known', () => {
    const current = obligation();
    expect(
      summarize({
        existence: {
          state: 'unknown',
          gapIds: ['owner-is-not-compiler-proof'],
        },
      }),
    ).toBe('unknown');
    expect(
      summarize({ structure: { ...current.structure, state: 'unsatisfied' } }),
    ).toBe('required');
    expect(
      summarize({ existence: { ...current.existence, state: 'absent' } }),
    ).toBe('not-required');
  });

  it('does not borrow mapping/proof from a different target, context or raw references', () => {
    const current = obligation();
    for (const change of [
      { contextId: 'pending-A' },
      { rawReferenceFingerprint: 'old-refs' },
      { mapping: { ...current.structure.mapping, targetConfigId: 'C' } },
    ])
      expect(
        summarize({ structure: { ...current.structure, ...change } }),
      ).toBe('unknown');
    expect(
      summarize({
        existence: {
          ...current.existence,
          proof: { ...current.existence.proof, contextId: 'pending-A' },
        },
      }),
    ).toBe('unknown');
  });

  it('binds audited rules to their request while preserving independent compiler observation identities', () => {
    const current = obligation();
    expect(summarize()).toBe('already-satisfied');
    for (const evidenceId of ['request-A', 'request-B']) {
      const proof = {
        ...current.existence.proof,
        kind: 'audited-rule' as const,
        evidenceId,
      };
      expect(summarize({ existence: { state: 'present', proof } })).toBe(
        evidenceId === 'request-A' ? 'already-satisfied' : 'unknown',
      );
      expect(summarize({ existence: { state: 'absent', proof } })).toBe(
        evidenceId === 'request-A' ? 'not-required' : 'unknown',
      );
    }
  });
});

function pending(): NativeEvidenceContext {
  return {
    id: 'pending-A',
    epoch: 'epoch1',
    collectionId: 'collection1',
    inputs: {
      typescriptVersion: '6.0.3',
      typescriptImplementation: 'ts-sha',
      toolchain: 'toolchain1',
      hostContract: 'bounded-v1',
      config: 'A',
      roots: 'roots1',
      options: 'options1',
      rawReferences: 'refs1',
      coverage: 'u1',
      sourceVersion: 'source1',
      compilationScope: 'source-options',
    },
    authority: { phase: 'pending', baseline: 'typescript' },
  };
}

function origin(
  context = pending(),
  source:
    | 'typescript-observation'
    | 'framework-candidate' = 'typescript-observation',
) {
  const provenance = {
    'typescript-observation': {
      source: 'typescript-observation',
      family: 'typescript',
    },
    'framework-candidate': { source: 'framework-candidate', family: 'vue' },
  } as const;
  return captureNativeEvidenceOrigin({ context, ...provenance[source] });
}

const selection = {
  state: 'selected' as const,
  context: pending(),
  family: 'typescript' as const,
  evidenceIds: ['native-baseline'],
  nextContextId: 'locked-A',
  nextCollectionId: 'collection2',
};

function requireLocked(
  current = pending(),
  overrides: Partial<
    Extract<
      Parameters<typeof lockNativeEvidenceContext>[1],
      { state: 'selected' }
    >
  > = {},
) {
  const result = lockNativeEvidenceContext(current, {
    ...selection,
    ...overrides,
  });
  if (
    result.state !== 'collect-fresh' ||
    result.context.authority.phase !== 'locked'
  )
    throw new Error('fixture');
  return result.context as NativeEvidenceContext & {
    authority: Extract<NativeEvidenceContext['authority'], { phase: 'locked' }>;
  };
}

describe('pending/locked consumption eligibility', () => {
  it('leaves ambiguous or unavailable selection pending without reselecting', () => {
    const current = pending();
    for (const state of ['ambiguous', 'unavailable'] as const) {
      expect(
        lockNativeEvidenceContext(current, {
          state,
          candidateFamilies: ['typescript', 'vue'],
          evidenceIds: ['competing-candidates'],
        }),
      ).toEqual({ state: 'conflict', reason: 'selection-undetermined' });
    }
    expect(
      lockNativeEvidenceContext(current, { ...selection, evidenceIds: [] }),
    ).toEqual({ state: 'conflict', reason: 'selection-undetermined' });
    expect(current.authority.phase).toBe('pending');
    expect(
      lockNativeEvidenceContext({ ...current, epoch: 'epoch2' }, selection),
    ).toEqual({ state: 'conflict', reason: 'stale-selection' });
  });

  it('rejects replaced locked selection evidence even when context IDs are unchanged', () => {
    const locked = requireLocked();
    const observed = origin(locked);
    const changed = {
      ...locked,
      authority: {
        ...locked.authority,
        selectionEvidenceIds: ['different-selection'],
      },
    };
    expect(qualifyNativeEvidence(observed, changed, 'locked-fact')).toEqual({
      eligible: false,
      reason: 'stale-context',
    });
    expect(qualifyNativeEvidence(observed, locked, 'locked-fact')).toEqual({
      eligible: true,
    });
  });

  it('permits Native baseline observation and ownership selection without initializing a final checker', () => {
    const current = pending();
    const observed = origin();
    expect(
      qualifyNativeEvidence(observed, current, 'pending-observation'),
    ).toEqual({ eligible: true });
    expect(
      qualifyNativeEvidence(observed, current, 'ownership-selection'),
    ).toEqual({ eligible: true });
    expect(
      qualifyNativeEvidence(observed, current, 'locked-fact').eligible,
    ).toBe(false);
  });

  it('keeps framework candidates confined to selection', () => {
    const current = pending();
    const candidate = origin(current, 'framework-candidate');
    expect(
      qualifyNativeEvidence(candidate, current, 'ownership-selection').eligible,
    ).toBe(true);
    expect(
      qualifyNativeEvidence(candidate, current, 'pending-observation').eligible,
    ).toBe(false);
    expect(
      qualifyNativeEvidence(candidate, current, 'locked-fact').eligible,
    ).toBe(false);
  });

  it('requires a fresh collection after locking, including a TypeScript-to-TypeScript lock', () => {
    const old = origin();
    const locked = requireLocked();
    expect(qualifyNativeEvidence(old, locked, 'locked-fact')).toEqual({
      eligible: false,
      reason: 'stale-context',
    });
    expect(
      qualifyNativeEvidence(origin(locked), locked, 'locked-fact'),
    ).toEqual({ eligible: true });
    expect(() =>
      Object.assign(old.context.authority, { phase: 'locked' }),
    ).toThrow(TypeError);
  });

  it.each([
    'roots',
    'options',
    'rawReferences',
    'coverage',
    'sourceVersion',
    'toolchain',
    'typescriptVersion',
    'typescriptImplementation',
    'hostContract',
    'config',
  ] as const)(
    'revokes an observation when %s changes even if the caller reuses the context ID',
    (key) => {
      const current = pending();
      const updated = {
        ...current,
        inputs: { ...current.inputs, [key]: 'changed' },
      };
      expect(
        qualifyNativeEvidence(origin(current), updated, 'ownership-selection')
          .eligible,
      ).toBe(false);
    },
  );

  it('revokes epoch/phase/collection changes and reports lock conflicts instead of looping', () => {
    const current = pending();
    for (const change of [
      { epoch: 'epoch2' },
      { collectionId: 'collection2' },
      { id: 'another-context' },
    ]) {
      expect(
        qualifyNativeEvidence(
          origin(current),
          { ...current, ...change },
          'ownership-selection',
        ).eligible,
      ).toBe(false);
    }
    expect(
      lockNativeEvidenceContext(current, {
        ...selection,
        nextCollectionId: 'collection1',
      }),
    ).toEqual({ state: 'conflict', reason: 'identity-reused' });
    const locked = requireLocked(current);
    expect(
      lockNativeEvidenceContext(locked, { ...selection, family: 'vue' }),
    ).toEqual({ state: 'conflict', reason: 'already-locked' });
    expect(
      qualifyNativeEvidence(
        origin(current),
        { ...current, authority: locked.authority },
        'locked-fact',
      ).eligible,
    ).toBe(false);
  });

  it('does not let a native observation impersonate locked framework semantics', () => {
    const locked = requireLocked(pending(), { family: 'vue' });
    expect(
      qualifyNativeEvidence(origin(locked), locked, 'locked-fact').eligible,
    ).toBe(false);
    const framework = captureNativeEvidenceOrigin({
      context: locked,
      source: 'framework-semantic',
      family: 'vue',
    });
    expect(
      qualifyNativeEvidence(framework, locked, 'locked-fact').eligible,
    ).toBe(true);
  });
});

function snapshot(): NativeEvidenceSnapshot {
  return {
    version: 5,
    run: 'completed',
    contexts: [pending()],
    coverageIndexes: [],
    coverage: [],
    requests: [],
    traversal: [],
    resolutions: [],
    relations: [],
    obligations: [],
    completeness: [],
    failures: [],
  };
}

function createRegisteredEvidence() {
  const reader = new EvidenceReader();
  const data = freezeNativeEvidence(snapshot());
  const page = reader.register('work', data);
  const analysis: DependencyAnalysisResult = {
    complete: true,
    facts: [],
    diagnostics: [],
  };
  retainNativeAnalysis(analysis, data);
  return { reader, data, page, entry: analysis.nativeEvidence![0]! };
}

function freezeWith(extra: Record<string, unknown>) {
  return freezeNativeEvidence({
    ...snapshot(),
    ...extra,
  } as NativeEvidenceSnapshot);
}

describe('immutable, non-executable native evidence publication', () => {
  it('limits synchronous reads to the reserved page and semantic purpose', async () => {
    const { reader, data, page, entry } = createRegisteredEvidence();
    bindEvidenceEntry(entry, data);
    let later: ReturnType<typeof queryNativeEvidence> | undefined;
    const ids = new Set(data.requests.map((request) => request.id));
    if (!['legacy', 'shadow'].includes(process.env.LIMINA_WORKFLOW ?? '')) {
      const empty = await reader.reserveAndVerifyPages({
        pages: [],
        purpose: 'execution',
      });
      try {
        expect(() => nativeQueries.hasObservedPartition(entry)).toThrow(
          /scope/,
        );
      } finally {
        empty.release();
      }
      expect(() => nativeQueries.inactiveRequests(entry, ids)).toThrow(/scope/);
      expect(() => queryNativeEvidence(entry)).toThrow(/scope/);
      expect(() => nativeQueries.inactiveRequests({ ...entry }, ids)).toThrow(
        /Unbound/,
      );
    }
    expect(
      await reader.verify({ pages: [page], purpose: 'candidate' }, () => {
        const selected = nativeQueries.inactiveRequests(entry, ids);
        expect(selected).toEqual([...ids]);
        expect(Object.isFrozen(selected)).toBe(true);
        expect(() => queryNativeEvidence(entry).hasObservedPartition()).toThrow(
          /scope/,
        );
        later = queryNativeEvidence(entry);
        return true;
      }),
    ).toBe(true);
    expect(() => later!.inactiveRequests(ids)).toThrow(/scope/);
    await expect(
      reader.verify({ pages: [], purpose: 'candidate' }, () => {
        queryNativeEvidence(entry).inactiveRequests(ids);
        return true;
      }),
    ).rejects.toThrow(/scope/);
  });

  it('revokes borrowed queries on failure and cancellation and rejects copied or foreign pages', async () => {
    const { reader, page, entry } = createRegisteredEvidence();
    const request = { purpose: 'candidate', pages: [page] } as const;
    await expect(
      new EvidenceReader().reserveAndVerifyPages(request),
    ).rejects.toThrow(/unbound/);
    await expect(
      reader.reserveAndVerifyPages({ ...request, pages: [{ ...page }] }),
    ).rejects.toThrow(/unbound/);
    const lease = await reader.reserveAndVerifyPages(request);
    let query: (() => boolean) | undefined;
    expect(() =>
      reader.withSyncEvidence(lease, (view) => {
        query = () => view.matches(page, entry);
        expect(() => reader.withSyncEvidence(lease, () => true)).toThrow(
          /nested/,
        );
        throw new Error('consumer interrupted');
      }),
    ).toThrow('consumer interrupted');
    expect(query!).toThrow(/Expired/);
    const controller = new AbortController();
    const cancelled = await reader.reserveAndVerifyPages({
      ...request,
      signal: controller.signal,
    });
    controller.abort();
    const next = await reader.reserveAndVerifyPages(request);
    cancelled.release();
    expect(() => reader.withSyncEvidence(cancelled, () => true)).toThrow(
      /Invalid/,
    );
    expect(reader.withSyncEvidence(next, () => true)).toBe(true);
    const first = reader.verify(request, () => {
      throw new Error('invalid projection');
    });
    const second = reader.verify(request, () => true);
    await expect(first).rejects.toThrow('invalid projection');
    await expect(second).resolves.toBe(true);
  });

  it('requires gaps to identify a failure and excludes input drift from normal stops', () => {
    type Stop = Extract<NativeCompletenessPartition, { state: 'proven-stop' }>;
    type Gap = Extract<NativeCompletenessPartition, { state: 'gap' }>;
    expectTypeOf<Gap['failureId']>().toEqualTypeOf<string>();
    expectTypeOf<
      Extract<Stop['stopReason'], 'input-drift' | 'unsupported-observation'>
    >().toEqualTypeOf<never>();
  });

  it('copies and deeply freezes input rather than freezing the producer or leaking aliases', () => {
    const producer = snapshot();
    const published = freezeNativeEvidence(producer);
    Object.assign(producer.contexts[0]!.inputs, { roots: 'changed' });
    expect(published.contexts[0]!.inputs.roots).toBe('roots1');
    expect(() =>
      Object.assign(published.contexts[0]!.inputs, { roots: 'changed' }),
    ).toThrow(TypeError);
    expect(() => {
      (published.contexts as NativeEvidenceContext[]).push(pending());
    }).toThrow(TypeError);
  });

  it('copies repeated sibling aliases without treating them as cycles', () => {
    const member = { state: 'ready' };
    const published = freezeNativeData({ first: member, second: member });
    expect(published.first).toEqual({ state: 'ready' });
    expect(published.second).toEqual(published.first);
    expect(published.first).not.toBe(published.second);
    member.state = 'changed';
    expect(published.first.state).toBe('ready');
    expect(() => Object.assign(published.second, { state: 'changed' })).toThrow(
      TypeError,
    );
  });

  it.each([new Map(), new Set(), () => {}, NaN])(
    'rejects non-DTO values (%s)',
    (value) => {
      expect(() => freezeWith({ value })).toThrow(TypeError);
    },
  );

  it('rejects cycles and accessors without invoking a compiler handle', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => freezeWith({ cyclic })).toThrow('Cyclic');
    let isInvoked = false;
    const handle = {
      get program() {
        isInvoked = true;
        return {};
      },
    };
    expect(() => freezeWith({ handle })).toThrow('accessors');
    expect(isInvoked).toBe(false);
    const array: unknown[] = [];
    Object.defineProperty(array, 0, {
      enumerable: true,
      get() {
        isInvoked = true;
        return {};
      },
    });
    expect(() => freezeWith({ array })).toThrow('accessors');
    expect(isInvoked).toBe(false);
  });
});

describe('compiler host case policy for roots and JSON membership', () => {
  it.each([false, true])(
    'matches consumer roots, compiler membership and JSON inputs by host case sensitivity (caseSensitive=%s)',
    (isCaseSensitive) => {
      const fileKey = caseFileKey(isCaseSensitive, '/repo');
      const expectJsonMembership = (
        inputs: Iterable<string>,
        members: readonly string[],
        shouldThrow: boolean,
      ) => {
        const validate = () =>
          validateJsonInputMembership(
            inputs,
            members,
            '/repo/tsconfig.json',
            fileKey,
          );
        if (shouldThrow)
          expect(validate).toThrow(
            'Generated JSON input is outside source membership',
          );
        else expect(validate).not.toThrow();
      };

      const absence = independentModuleInputAbsence({
        role: 'import',
        options: {},
        target: '/repo/src/foo.ts',
        roots: ['/repo/src/Foo.ts'],
        fileKey,
      });
      expect(absence).toEqual(
        isCaseSensitive
          ? undefined
          : {
              state: 'absent',
              rule: 'consumer-root-has-no-cross-unit-obligation',
            },
      );
      const membership = observeCompilerMembership(
        {
          getRootFileNames: () => ['/repo/src/Foo.ts'],
          getResolvedProjectReferences: () => {},
          getSourceFile: () => {},
        } as unknown as ts.Program,
        '/repo/src/foo.ts',
        fileKey,
      );
      expect(membership).toBe(isCaseSensitive ? 'not-covered' : 'covered');
      expectJsonMembership(
        ['/repo/src/data.json'],
        ['/repo/src/Data.json'],
        isCaseSensitive,
      );

      const context = pending();
      const requestId = 'req-json-upper';
      const jsonSnapshot: NativeEvidenceSnapshot = {
        ...snapshot(),
        requests: [
          {
            id: requestId,
            consumerContextId: context.id,
            channel: 'path-directive',
            specifier: './Data.JSON',
            resolutionMode: null,
            sourceFile: file('/repo/src/index.ts'),
            predecessorId: null,
            entry: {
              kind: 'source',
              file: file('/repo/src/index.ts'),
              position: 0,
            },
            origin: origin(context),
          },
        ],
        resolutions: [
          {
            requestId,
            state: 'resolved',
            target: file('/repo/src/Data.JSON'),
            externalLibrary: false,
            compilerLoad: 'not-observed',
            evidenceIds: [],
            rawRedirectEvidenceIds: [],
          },
        ],
        obligations: [
          {
            id: 'obl-json-upper',
            requestIds: [requestId],
            consumerContextId: context.id,
            consumerConfigId: '/repo/tsconfig.json',
            rawReferenceFingerprint: context.inputs.rawReferences,
            targetConfigId: null,
            existence: { state: 'unknown', gapIds: ['json-unproved'] },
            structure: { state: 'unknown', reason: 'unproved' },
            artifact: { state: 'unknown', reason: 'unproved' },
          },
        ],
      };
      const jsonInputs = jsonMembershipInputs(jsonSnapshot, context.id);
      expect(jsonInputs.size).toBe(1);
      expect(jsonInputs.get(requestId)).toBe('/repo/src/Data.JSON');
      expectJsonMembership(
        jsonInputs.values(),
        ['/repo/src/data.json'],
        isCaseSensitive,
      );
      expectJsonMembership(jsonInputs.values(), ['/repo/src/Data.JSON'], false);
    },
  );
});

describe('compiler path policy and host contract caching', () => {
  it('matches ts.toPath across normalized, hidden, relative, and case-folded inputs', () => {
    const toPath = (
      ts as typeof ts & {
        toPath(
          file: string,
          cwd: string,
          canonicalize: (value: string) => string,
        ): string;
      }
    ).toPath;
    for (const isCaseSensitive of [true, false]) {
      const canonicalize = isCaseSensitive
        ? (value: string) => value
        : (value: string) => value.toLowerCase();
      const policy = compilerPathPolicy(ts, {
        getCurrentDirectory: () => '/workspace',
        getCanonicalFileName: canonicalize,
      });
      for (const sample of [
        '/',
        '/workspace/src/Index.ts',
        '/workspace/.limina/tsconfig.json',
        '/workspace/a/..hidden/file.ts',
        '/workspace/a//b/./c/../file.ts',
        '/workspace/trailing/',
        'relative/File.ts',
      ]) {
        expect(policy.key(sample)).toBe(
          toPath(sample, '/workspace', canonicalize),
        );
      }
    }
    expect(nativeHostContract()).toBe(
      nativeHostContract(ts, ts.createCompilerHost({})),
    );
    expect(nativeCompilerPathPolicy().identity).toBe(
      compilerPathPolicy(ts, ts.createCompilerHost({})).identity,
    );
  });
});
