export type Lane = 'check' | 'graph' | 'source' | 'proof';

export interface Scenario {
  readonly id: string;
  readonly edits: Readonly<Record<string, string | null>>;
  // Delivered together with edits, without an intervening CLI invocation.
  readonly intermediate?: Readonly<Record<string, string | null>>;
  readonly lane?: Lane;
  readonly force?: boolean;
}

export interface Workload {
  readonly checker?: 'vue-tsc';
  readonly initial: Readonly<Record<string, string>>;
  readonly links: Readonly<Record<string, string>>;
  readonly steps: readonly Scenario[];
}

function json(value: object): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function step(id: string, edits: Scenario['edits'] = {}): Scenario {
  return { id, edits };
}

function manifest(name: string) {
  return {
    name: `@lab/${name}`,
    private: true,
    type: 'module',
    version: '1.0.0',
    exports: { '.': './src/index.ts' },
  };
}

function childConfig(parent: string | string[]): string {
  return json({ extends: parent, compilerOptions: { isolatedModules: true } });
}

const config = 'limina.config.mjs';
const policy = 'shared/policy.mjs';
const base = 'shared/base.json';
const child = 'shared/child.json';
const injected = 'shared/injected.json';
const consumer = 'packages/a/src/index.ts';
const consumerConfig = 'packages/a/tsconfig.json';
const provider = 'packages/b/src/index.ts';
const other = 'packages/c/src/index.ts';
const consumerManifest = 'packages/a/package.json';
const providerManifest = 'packages/b/package.json';
const otherConfig = 'packages/c/tsconfig.json';
const baseOptions = {
  target: 'ES2022',
  module: 'NodeNext',
  moduleResolution: 'NodeNext',
  strict: true,
  types: [],
  lib: ['ES5'],
  skipLibCheck: true,
};
const sharedProject = {
  extends: '../../shared/child.json',
  include: ['src/**/*.ts'],
};
const project = {
  extends: '../../shared/base.json',
  include: ['src/**/*.ts'],
};
const rootManifest = {
  name: 'audit-root',
  private: true,
  type: 'module',
  packageManager: 'pnpm@12.10.1',
  devDependencies: { typescript: '6.0.3', limina: '0.6.0' },
};
const initial = {
  'package.json': json(rootManifest),
  [config]: 'export default {};\n',
  'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
  [base]: json({ compilerOptions: baseOptions }),
  [child]: childConfig('./base.json'),
  [consumerManifest]: json({
    ...manifest('a'),
    dependencies: { '@lab/b': 'workspace:*' },
  }),
  [consumerConfig]: json(sharedProject),
  [consumer]:
    "import { value } from '@lab/b';\nexport const result = value + 1;\n",
  [providerManifest]: json(manifest('b')),
  'packages/b/tsconfig.json': json(sharedProject),
  [provider]: 'export const value = 1;\n',
  'packages/c/package.json': json(manifest('c')),
  [otherConfig]: json(project),
  [other]: 'export const value = 1;\n',
};
const links = { 'packages/a/node_modules/@lab/b': 'packages/b' };

const warmup = [step('baseline'), step('hot')];
const body = { [other]: 'export const value = 2;\n' };
const dependencyBody = { [provider]: 'export const value = 2;\n' };
const badImport = initial[consumer].replace('@lab/b', '@lab/b/missing');
const second = 'packages/c/src/second.ts';
const third = 'packages/c/src/third.ts';
const addedSource = 'export const other = 2;\n';
const sourceAdded = { [second]: addedSource };
const importFailureAndRepair = [
  step('bad-import', { [consumer]: badImport }),
  step('import-repaired', { [consumer]: initial[consumer] }),
];
const sourceSteps = [
  ...warmup,
  step('body', body),
  step('dependency-body', dependencyBody),
  ...importFailureAndRepair,
  step('source-added', sourceAdded),
  step('source-renamed', { [second]: null, [third]: addedSource }),
  step('source-deleted', { [third]: null }),
];

const strictPolicy =
  'export default {source:{forbidCrossPackageRelativeImports:true},proof:{requireAncestorEntry:true}};\n';
const relaxedPolicy =
  'export default {source:{forbidCrossPackageRelativeImports:false},proof:{requireAncestorEntry:false}};\n';
const nestedManifest = 'packages/c/src/package.json';
const injectedBase = json({ extends: './base.json' });
const main: Workload = {
  initial,
  links,
  steps: [
    ...sourceSteps,
    step('own-config-excludes', {
      [otherConfig]: json({ ...project, include: ['missing/**/*.ts'] }),
    }),
    step('own-config-removed', { [otherConfig]: null }),
    step('own-config-added', { [otherConfig]: initial[otherConfig] }),
    step('base-option', {
      [base]: json({ compilerOptions: { ...baseOptions, strict: false } }),
    }),
    step('extend-missing', { [child]: childConfig('./injected.json') }),
    step('extend-created', { [injected]: injectedBase }),
    step('extend-list', {
      [child]: childConfig(['./base.json', './injected.json']),
    }),
    step('extend-cycle', { [injected]: json({ extends: './child.json' }) }),
    step('extend-redirect', {
      [injected]: json({
        extends: './base.json',
        compilerOptions: { noImplicitAny: true },
      }),
    }),
    step('extend-deleted', { [injected]: null }),
    step('extend-repaired', { [child]: initial[child], [base]: initial[base] }),
    step('manifest-export', {
      [providerManifest]: json({
        ...manifest('b'),
        exports: { '.': './src/missing.ts' },
      }),
    }),
    step('manifest-repaired', {
      [providerManifest]: initial[providerManifest],
    }),
    step('manifest-removed', { [providerManifest]: null }),
    step('manifest-added', { [providerManifest]: initial[providerManifest] }),
    step('nested-package', {
      [nestedManifest]: json({ name: 'nested', type: 'module', private: true }),
    }),
    step('nested-removed', { [nestedManifest]: null }),
    step('relative-cross', {
      [consumer]: initial[consumer].replace('@lab/b', '../../b/src/index.js'),
    }),
    step('policy-on', { [config]: strictPolicy }),
    step('policy-via-import', {
      [config]: "export {default} from './shared/policy.mjs';\n",
      [policy]: relaxedPolicy,
    }),
    step('policy-import-edit', { [policy]: strictPolicy }),
    step('policy-syntax-error', { [config]: 'export default { invalid : ;\n' }),
    step('policy-restored', {
      [config]: initial[config],
      [policy]: null,
      [consumer]: initial[consumer],
    }),
    step('policy-deleted', { [config]: null }),
    step('policy-added', { [config]: initial[config] }),
    step('mixed-add', {
      'packages/d/package.json': json(manifest('d')),
      'packages/d/tsconfig.json': initial[otherConfig],
      'packages/d/src/index.ts': 'export const d = 1;\n',
      [other]: null,
      'packages/c/src/new.ts': 'export const z=0;\n',
      [child]: childConfig('./injected.json'),
      [injected]: injectedBase,
      [config]: relaxedPolicy,
    }),
    step('mixed-failed', {
      [consumer]: badImport,
      [providerManifest]: json({
        ...manifest('b'),
        exports: { '.': './src/fail.ts' },
      }),
      [otherConfig]: null,
      'packages/d/src/index.ts': null,
      'packages/d/src/alt.ts': 'export const y=1;\n',
      [injected]: null,
      [config]: strictPolicy,
    }),
    step('mixed-repair', {
      [consumer]: initial[consumer],
      [providerManifest]: initial[providerManifest],
      [otherConfig]: initial[otherConfig],
      'packages/d/src/alt.ts': null,
      'packages/d/tsconfig.json': null,
      'packages/d/package.json': null,
      [child]: initial[child],
      [other]: initial[other],
      'packages/c/src/new.ts': null,
      [config]: initial[config],
    }),
    step('recovery-hot'),
  ],
};

const switches: Workload = {
  initial,
  links,
  steps: [
    { id: 'graph-baseline', lane: 'graph', edits: {} },
    { id: 'graph-body', lane: 'graph', edits: body },
    { id: 'source-after-graph', lane: 'source', edits: {} },
    { id: 'proof-after-source', lane: 'proof', edits: {} },
    { id: 'graph-dependency-body', lane: 'graph', edits: dependencyBody },
    { id: 'graph-hot', lane: 'graph', edits: {} },
    { id: 'check-after-graph', lane: 'check', edits: {} },
    { id: 'check-force', lane: 'check', edits: {}, force: true },
    { id: 'check-hot', lane: 'check', edits: {} },
    { id: 'source-after-check', lane: 'source', edits: {} },
    { id: 'source-added', lane: 'source', edits: sourceAdded },
    { id: 'proof-after-add', lane: 'proof', edits: {} },
  ],
};

const reexport = "export {value} from '@lab/c';\n";
const chain: Workload = {
  initial: {
    ...initial,
    [providerManifest]: json({
      ...manifest('b'),
      dependencies: { '@lab/c': 'workspace:*' },
    }),
    'packages/c/package.json': json({
      ...manifest('c'),
      dependencies: { '@lab/a': 'workspace:*' },
    }),
    [provider]: reexport,
  },
  links: {
    ...links,
    'packages/b/node_modules/@lab/c': 'packages/c',
    'packages/c/node_modules/@lab/a': 'packages/a',
  },
  steps: [
    ...warmup,
    step('leaf-body', body),
    step('cut-edge', { [provider]: 'export const value: number = 1;\n' }),
    step('unlinked-change', { [other]: 'export const value = 3;\n' }),
    step('restore-edge', { [provider]: reexport }),
    step('cycle', {
      [other]: "export {result as value} from '@lab/a';\n",
      [consumer]: "export {value as result} from '@lab/b';\n",
    }),
    step('repair', {
      [other]: 'export const value = 4;\n',
      [consumer]: initial[consumer],
    }),
  ],
};

const changedBody = initial[consumer].replace('+ 1', '+ 2');
const helper = 'packages/a/src/helper.ts';
const alternate = 'packages/b/src/alternate.ts';
const imports: Workload = {
  initial,
  links,
  steps: [
    ...warmup,
    step('importer-body', { [consumer]: changedBody }),
    step('same-query', {
      [consumer]: `// preserve query, move location\n${changedBody}`,
    }),
    step('unrelated-root', { [helper]: 'export const local = 1;\n' }),
    step('bad-specifier', { [consumer]: badImport }),
    step('new-target', {
      [alternate]: 'export const value = 5;\n',
      [providerManifest]: json({
        ...manifest('b'),
        exports: { '.': './src/index.ts', './missing': './src/alternate.ts' },
      }),
    }),
    step('target-removed', { [alternate]: null }),
    step('repair', {
      [providerManifest]: initial[providerManifest],
      [consumer]: initial[consumer],
    }),
    step('other-dependency', { [provider]: 'export const value = 5;\n' }),
    step('delete-unrelated-root', { [helper]: null }),
  ],
};

const knip: Workload = {
  initial: { ...initial, [config]: 'export default {source:{knip:true}};\n' },
  links,
  steps: sourceSteps,
};

const largeRoot = 'packages/c/src/';
const largeFile = `${largeRoot}member-0.ts`;
const replacementFile = `${largeRoot}replacement.ts`;
const executionInputs: Workload = {
  initial: {
    ...initial,
    ...Object.fromEntries(
      Array.from({ length: 260 }, (_, index) => [
        `${largeRoot}member-${index}.ts`,
        `export const value = ${index};\n`,
      ]),
    ),
  },
  links,
  steps: [
    { id: 'baseline', lane: 'check', edits: {} },
    { id: 'hot', lane: 'check', edits: {} },
    {
      id: 'member-edit',
      lane: 'check',
      edits: { [largeFile]: 'export const value = 3;\n' },
    },
    {
      id: 'graph-member',
      lane: 'graph',
      edits: { [largeFile]: 'export const value = 4;\n' },
    },
    {
      id: 'source-member',
      lane: 'source',
      edits: { [largeFile]: 'export const value = 5;\n' },
    },
    {
      id: 'proof-member',
      lane: 'proof',
      edits: { [largeFile]: 'export const value = 6;\n' },
    },
    {
      id: 'member-replaced',
      lane: 'check',
      edits: {
        [largeFile]: null,
        [replacementFile]: 'export const value = 7;\n',
      },
    },
    {
      id: 'member-restored',
      lane: 'check',
      edits: {
        [replacementFile]: null,
        [largeFile]: 'export const value = 0;\n',
      },
    },
  ],
};

const feature = 'packages/b/src/feature.ts';
const changeOther = { [other]: 'export const value = 333;\n' };
const secondChange = { [other]: 'export const value = 444;\n' };
const knipSwitch: Workload = {
  initial: {
    ...knip.initial,
    [base]: json({
      compilerOptions: {
        ...baseOptions,
        module: 'ESNext',
        moduleResolution: 'bundler',
      },
    }),
    [provider]: "export { value } from './feature';\n",
    'packages/b/src/feature/index.ts': initial[provider],
  },
  links,
  steps: [
    { id: 'from-default', lane: 'check', edits: {} },
    { id: 'source-hot', lane: 'source', edits: {} },
    { id: 'source-c', lane: 'source', edits: changeOther },
    { id: 'source-repeat', lane: 'source', edits: {} },
    { id: 'default-c', lane: 'check', edits: secondChange },
    { id: 'default-repeat', lane: 'check', edits: {} },
    { id: 'graph', lane: 'graph', edits: changeOther },
    { id: 'after-graph', lane: 'source', edits: {} },
    { id: 'proof', lane: 'proof', edits: secondChange },
    { id: 'after-proof', lane: 'source', edits: {} },
    {
      id: 'shadow',
      lane: 'source',
      edits: { [feature]: 'export const value=73;\n' },
    },
    { id: 'repeat-shadow', lane: 'source', edits: {} },
    { id: 'undo-shadow', lane: 'check', edits: { [feature]: null } },
    { id: 'end', lane: 'check', edits: {} },
  ],
};

// Returning to the same subscription can reuse a complete batch. A Source
// commit between requests changes which capabilities the latest batch covers.
const subscription: Workload = {
  initial,
  links,
  steps: [
    { id: 'baseline', lane: 'check', edits: {} },
    { id: 'to-source', lane: 'source', edits: {} },
    { id: 'restore-default', lane: 'check', edits: {} },
    { id: 'narrow-again', lane: 'source', edits: {} },
    { id: 'proof-only', lane: 'proof', edits: {} },
    { id: 'restore-graph', lane: 'graph', edits: {} },
    { id: 'from-graph', lane: 'check', edits: {} },
    { id: 'before-edit', lane: 'source', edits: {} },
    { id: 'source-edit', lane: 'source', edits: changeOther },
    { id: 'expand-after-edit', lane: 'check', edits: {} },
    { id: 'narrow-after-edit', lane: 'source', edits: {} },
    { id: 'edit-on-return', lane: 'check', edits: secondChange },
    { id: 'return-hot', lane: 'check', edits: {} },
  ],
};

const vueRegion = { checkers: { 'vue-tsc': { include: [consumerConfig] } } };

// This checker reads its generated configuration from the staged view before
// the first default command creates the corresponding file on disk.
const generatedSubscription: Workload = {
  checker: 'vue-tsc',
  initial: {
    ...initial,
    [config]: `export default ${json({ regions: vueRegion })}`,
    'package.json': json({
      ...rootManifest,
      devDependencies: {
        ...rootManifest.devDependencies,
        vue: '^3.5.0',
        'vue-tsc': '^3.2.0',
      },
    }),
  },
  links,
  steps: [
    { id: 'baseline', lane: 'check', edits: {} },
    { id: 'repeat-default', lane: 'check', edits: {} },
    ...subscription.steps.slice(1, 7),
    {
      id: 'consumer-detached',
      lane: 'check',
      edits: { [consumer]: 'export const result = 1;\n' },
    },
    { id: 'after-detach', lane: 'graph', edits: {} },
    {
      id: 'consumer-restored',
      lane: 'check',
      edits: { [consumer]: initial[consumer] },
    },
    { id: 'after-restore', lane: 'graph', edits: {} },
  ],
};

// C remains independent of the Vue consumer A. Source must keep Graph's
// proof for A across both C edits and retire it as soon as A itself changes.
const runtimeSwitch: Workload = {
  ...generatedSubscription,
  initial: {
    ...generatedSubscription.initial,
    [config]: `export default ${json({ regions: vueRegion, source: { knip: true } })}`,
  },
  steps: [
    { id: 'baseline', lane: 'check', edits: {} },
    { id: 'to-source', lane: 'source', edits: {} },
    { id: 'independent', lane: 'source', edits: changeOther },
    { id: 'second-edit', lane: 'source', edits: secondChange },
    { id: 'restore-default', lane: 'check', edits: {} },
    {
      id: 'vue-edit',
      lane: 'source',
      edits: {
        [consumer]: initial[consumer].replace('value + 1', 'value + 2'),
      },
    },
    { id: 'restore-after-vue', lane: 'check', edits: {} },
    {
      id: 'undo',
      lane: 'check',
      edits: { [consumer]: initial[consumer], [other]: initial[other] },
    },
    { id: 'proof', lane: 'proof', edits: {} },
  ],
};

const via = 'packages/c/via.json';
const selection = 'packages/c/selection';
const replacement = 'packages/c/replacement.json';
const selectAncestor = json({ extends: './selection' });
const indexOnly = json({ ...project, include: ['src/index.ts'] });
const ancestors: Workload = {
  initial: {
    ...initial,
    [otherConfig]: json({ extends: './via.json' }),
    [via]: selectAncestor,
    [`${selection}.json`]: initial[otherConfig],
    [second]: addedSource,
  },
  links,
  steps: [
    ...warmup,
    step('higher-priority-added', { [selection]: indexOnly }),
    step('higher-priority-removed', { [selection]: null }),
    step('broken-winner-added', {
      [selection]: json({ extends: './missing-new-base.json' }),
    }),
    step('broken-winner-repeated'),
    step('broken-winner-removed', { [selection]: null }),
    step('ancestor-redirected', {
      [via]: json({ extends: './replacement.json' }),
    }),
    step('ancestor-created', { [replacement]: indexOnly }),
    step('ancestor-restored', { [via]: selectAncestor }),
    step('retired-ancestor-deleted', { [replacement]: null }),
  ],
};

const nestedConfig = 'packages/c/src/nested/tsconfig.json';
const nestedSource = 'packages/c/src/nested/feature.ts';
const nestedProject = json({
  extends: '../../../../shared/base.json',
  include: ['feature.ts'],
});
const ownership: Workload = {
  initial: { ...initial, [nestedSource]: addedSource },
  links,
  steps: [
    ...warmup,
    step('nested-config-added', {
      [otherConfig]: indexOnly,
      [nestedConfig]: nestedProject,
    }),
    step('nested-config-removed', { [nestedConfig]: null }),
    step('nested-config-restored', { [nestedConfig]: nestedProject }),
    step('owner-returned', {
      [otherConfig]: initial[otherConfig],
      [nestedConfig]: null,
    }),
    step('source-moved', {
      [nestedSource]: null,
      'packages/b/src/feature.ts': addedSource,
    }),
  ],
};

const manifests: Workload = {
  initial,
  links,
  steps: [
    ...warmup,
    step('provider-renamed', { [providerManifest]: json(manifest('renamed')) }),
    step('provider-restored', {
      [providerManifest]: initial[providerManifest],
    }),
    step('dependency-removed', { [consumerManifest]: json(manifest('a')) }),
    step('dependency-redirected', {
      [consumerManifest]: json({
        ...manifest('a'),
        dependencies: { '@lab/c': 'workspace:*' },
      }),
    }),
    step('dependency-restored', {
      [consumerManifest]: initial[consumerManifest],
    }),
  ],
};

// Changing the policy would reset the workspace and hide stale incremental
// state. Exercise simultaneous changes under one unchanged Limina config.
const moved = 'packages/b/src/renamed.ts';
const member = 'packages/d/package.json';
const memberConfig = 'packages/d/tsconfig.json';
const memberSource = 'packages/d/src/index.ts';
const batch: Workload = {
  initial: { ...initial, [member]: json(manifest('d')) },
  links,
  steps: [
    ...warmup,
    step('batch-expand', {
      [memberConfig]: initial[otherConfig],
      [memberSource]: addedSource,
      [provider]: null,
      [moved]: dependencyBody[provider],
      [providerManifest]: json({
        ...manifest('b'),
        exports: { '.': './src/renamed.ts' },
      }),
      [child]: childConfig('./injected.json'),
      [injected]: injectedBase,
      [other]: body[other],
      [second]: addedSource,
    }),
    step('batch-contract', {
      [memberSource]: null,
      [memberConfig]: null,
      [member]: null,
      [moved]: null,
      [provider]: initial[provider],
      [providerManifest]: initial[providerManifest],
      [injected]: null,
      [child]: initial[child],
      [other]: initial[other],
      [second]: null,
    }),
    step('recovery-hot'),
  ],
};

const newMember = {
  [member]: json(manifest('d')),
  [memberConfig]: initial[otherConfig],
  [memberSource]: addedSource,
};
const missingParent = {
  [memberConfig]: childConfig('../../shared/absent.json'),
};
const memberRemoval = {
  [memberSource]: null,
  [memberConfig]: null,
  [member]: null,
};

// Exercise the first admission before any successful D binding or policy edit.
// A rejected batch must neither hide the same error nor consume its repair.
const arrival: Workload = {
  initial,
  links,
  steps: [
    ...warmup,
    step('member-invalid-arrives', { ...newMember, ...missingParent }),
    step('member-invalid-repeated'),
    step('member-first-repair', { [memberConfig]: initial[otherConfig] }),
    step('member-departed', memberRemoval),
    step('recovery-hot'),
  ],
};

const membership: Workload = {
  initial,
  links,
  steps: [
    ...warmup,
    step('member-arrives', newMember),
    step('member-rebound', { [config]: relaxedPolicy }),
    step('member-parent-missing', missingParent),
    step('member-repaired', { [memberConfig]: initial[otherConfig] }),
    step('member-departed', memberRemoval),
    step('recovery-hot'),
  ],
};

const policySwitch: Workload = {
  initial,
  links,
  steps: [
    ...warmup,
    step('cache-off', { [config]: 'export default {cache:false};\n' }),
    step('cache-off-body', body),
    step('cache-off-repeat'),
    step('cache-on', { [config]: initial[config] }),
    step('recovery-hot'),
  ],
};

const presetManifest = 'shared/preset/package.json';
const presetMetadata = { name: '@lab/preset', version: '1.0.0' };
const preset: Workload = {
  initial: {
    ...initial,
    [otherConfig]: json({ extends: '@lab/preset' }),
    [second]: addedSource,
    [presetManifest]: json({ ...presetMetadata, tsconfig: './all.json' }),
    'shared/preset/all.json': json({
      compilerOptions: baseOptions,
      include: ['../../packages/c/src/**/*.ts'],
    }),
    'shared/preset/tsconfig.json': json({
      compilerOptions: baseOptions,
      include: ['../../packages/c/src/index.ts'],
    }),
  },
  links: { ...links, 'node_modules/@lab/preset': 'shared/preset' },
  steps: [
    ...warmup,
    step('preset-redirect', {
      [presetManifest]: json({
        ...presetMetadata,
        tsconfig: './tsconfig.json',
      }),
    }),
    step('preset-restore', {
      [presetManifest]: json({ ...presetMetadata, tsconfig: './all.json' }),
    }),
    step('preset-delete', { [presetManifest]: null }),
    step('preset-recreate', {
      [presetManifest]: json({ ...presetMetadata, tsconfig: './all.json' }),
    }),
  ],
};

const appProject = 'packages/c/tsconfig.app.json';
const libraryProject = 'packages/c/tsconfig.lib.json';
const libraryFile = 'packages/c/lib/extra.ts';
const appReference = './tsconfig.app.json';
const libraryReference = './tsconfig.lib.json';
const references = (...paths: string[]) =>
  json({ files: [], references: paths.map((path) => ({ path })) });

const solution: Workload = {
  initial,
  links,
  steps: [
    ...warmup,
    step('solution-enter', {
      [otherConfig]: references(appReference),
      [appProject]: initial[otherConfig],
    }),
    step('reference-appended', {
      [otherConfig]: references(appReference, libraryReference),
      [libraryProject]: json({ ...project, include: ['lib/**/*.ts'] }),
      [libraryFile]: 'export const lib = 3;\n',
    }),
    step('reference-pruned', { [otherConfig]: references(appReference) }),
    step('reference-missing', {
      [otherConfig]: references(appReference, './tsconfig.gone.json'),
    }),
    step('reference-replaced', {
      [otherConfig]: references(libraryReference, appReference),
    }),
    step('solution-exit', {
      [otherConfig]: initial[otherConfig],
      [appProject]: null,
      [libraryProject]: null,
      [libraryFile]: null,
    }),
    step('recovery-hot'),
  ],
};

const function_ = [
  'declare const console: { log(text: string): void };',
  'export function read(): number {',
  '  return 1;',
  '}',
  '',
].join('\n');
const logAdded = step('console-log', {
  [other]: function_.replace(
    '  return',
    "  console.log('observed');\n  return",
  ),
});
const logRemoved = step('log-removed', { [other]: function_ });
const identity: Workload = {
  initial,
  links,
  steps: [
    ...warmup,
    step('same-source', { [other]: initial[other] }),
    step('same-config', { [otherConfig]: initial[otherConfig] }),
    step('same-parent', { [base]: initial[base] }),
    step('same-package', { [providerManifest]: initial[providerManifest] }),
    step('same-policy', { [config]: initial[config] }),
    step('different-bytes', body),
    step('function-created', { [other]: function_ }),
    logAdded,
    logRemoved,
    step('recovery-hot'),
  ],
};

const runtime: Workload = {
  initial: {
    ...initial,
    [consumerConfig]: json({
      ...sharedProject,
      compilerOptions: { noUncheckedSideEffectImports: false },
    }),
    'packages/a/src/probe.ts': "import 'node:fs';\n",
    [other]: function_,
  },
  links,
  steps: [
    ...warmup,
    logAdded,
    ...importFailureAndRepair,
    logRemoved,
    step('recovery-hot'),
  ],
};

const ambient = 'packages/c/src/globals.d.ts';
const globals = 'declare const ambient: 1;\n';
const declaration: Workload = {
  initial,
  links,
  steps: [
    ...warmup,
    step('ambient-created', {
      [ambient]: globals,
      [other]: 'export const value: 1 = ambient;\n',
    }),
    step('ambient-incompatible', { [ambient]: 'declare const ambient: 2;\n' }),
    step('ambient-removed', { [ambient]: null }),
    step('ambient-recreated', { [ambient]: globals }),
    step('ambient-detached', { [other]: initial[other], [ambient]: null }),
    step('recovery-hot'),
  ],
};

// A save can pass through a missing input, a malformed policy or unresolved
// imports. A foreground check after the burst must use the final bytes.
const burst: Workload = {
  initial,
  links,
  steps: [
    ...warmup,
    { id: 'source-recreated', intermediate: { [other]: null }, edits: body },
    {
      id: 'config-recreated',
      intermediate: { [otherConfig]: null, [base]: null },
      edits: {
        [otherConfig]: initial[otherConfig],
        [base]: json({ compilerOptions: { ...baseOptions, strict: false } }),
      },
    },
    {
      id: 'burst-repaired',
      intermediate: {
        [config]: 'export default { invalid : ;\n',
        [consumer]: badImport,
        [providerManifest]: null,
        [child]: null,
        [provider]: null,
      },
      edits: {
        [config]: initial[config],
        // Ensure the importer itself has a durable change even if a watcher
        // coalesces both writes. Identity covers unchanged final bytes.
        [consumer]: changedBody,
        [providerManifest]: initial[providerManifest],
        [child]: initial[child],
        [provider]: dependencyBody[provider],
        [base]: initial[base],
      },
    },
    step('recovery-hot'),
  ],
};

const route = 'shared/route.json';
const override = 'shared/override.json';
const mapped = (name: string) =>
  json({
    compilerOptions: {
      paths: { '@lab/b': [`../packages/${name}/src/index.ts`] },
    },
  });
const layered = (...parents: string[]) =>
  json({
    extends: [child, ...parents].map((file) => `../../${file}`),
    include: ['src/**/*.ts'],
  });

// The importer stays byte-identical. Only precedence between inherited
// compiler options changes which workspace dependency it uses.
const routing: Workload = {
  initial,
  links,
  steps: [
    ...warmup,
    step('path-redirect', {
      [consumerConfig]: layered(route),
      [route]: mapped('c'),
    }),
    step('path-parent-edited', { [route]: mapped('b') }),
    step('path-overridden', {
      [consumerConfig]: layered(route, override),
      [override]: mapped('c'),
    }),
    step('path-reordered', { [consumerConfig]: layered(override, route) }),
    step('inactive-path-edited', { [override]: mapped('missing') }),
    step('path-detached', {
      [consumerConfig]: initial[consumerConfig],
      [route]: null,
      [override]: null,
    }),
    step('recovery-hot'),
  ],
};

const malformed: Workload = {
  initial,
  links,
  steps: [
    ...warmup,
    step('config-syntax', { [otherConfig]: '{"include": [["src/**"]}\n' }),
    step('config-corrected', { [otherConfig]: initial[otherConfig] }),
    step('ancestor-syntax', { [child]: '{ "extends":, }\n' }),
    step('ancestor-corrected', { [child]: initial[child] }),
    step('package-syntax', { [providerManifest]: '{"name": "@lab/b",\n' }),
    step('package-corrected', {
      [providerManifest]: initial[providerManifest],
    }),
    step('recovery-hot'),
  ],
};

// A TypeScript policy file can be both a loaded input of Limina and a
// governed source. Dropping either relationship must preserve the other.
const entry = 'limina.config.ts';
const setting = 'shared/policy.ts';
const tools = json({
  compilerOptions: {
    noEmit: true,
    types: [],
    lib: ['ESNext'],
    target: 'ES2023',
    strict: true,
    module: 'ESNext',
    moduleResolution: 'bundler',
    skipLibCheck: true,
    rootDir: '.',
    rewriteRelativeImportExtensions: true,
  },
  include: [entry, 'shared/**/*.ts'],
});
const standalone =
  "import { defineConfig } from 'limina';\nexport default defineConfig({});\n";
const readSetting = [
  "import { defineConfig } from 'limina';",
  "import setting from './shared/policy.ts';",
  'export default defineConfig({source:{forbidCrossPackageRelativeImports:setting}});',
  '',
].join('\n');
const settingSource = (isEnabled: boolean) =>
  `const setting: boolean = ${isEnabled};\nexport default setting;\n`;
const typed: Workload = {
  initial: {
    ...Object.fromEntries(
      Object.entries(initial).filter(([name]) => name !== config),
    ),
    [entry]: standalone,
    'tsconfig.json': tools,
  },
  links,
  steps: [
    ...warmup,
    step('relative-cross', {
      [consumer]: initial[consumer].replace('@lab/b', '../../b/src/index.js'),
    }),
    step('typed-enable', {
      [entry]: readSetting,
      [setting]: settingSource(false),
    }),
    step('typed-edit-loaded', { [setting]: settingSource(true) }),
    step('typed-relax', { [setting]: settingSource(false) }),
    step('typed-disconnect', { [entry]: standalone }),
    step('typed-edit-detached', { [setting]: settingSource(true) }),
    step('typed-drop-owner', { 'tsconfig.json': null }),
    step('typed-restore-owner', { 'tsconfig.json': tools }),
    step('policy-deleted', { [entry]: null }),
    step('typed-reload', { [entry]: readSetting }),
    step('typed-repair', { [entry]: standalone, [setting]: null }),
    step('recovery-hot'),
  ],
};

export const workloads: Readonly<Record<string, Workload>> = {
  routing,
  malformed,
  solution,
  identity,
  runtime,
  declaration,
  burst,
  batch,
  membership,
  arrival,
  policy: policySwitch,
  preset,
  main,
  switch: switches,
  'knip-switch': knipSwitch,
  'execution-inputs': executionInputs,
  subscription,
  'generated-subscription': generatedSubscription,
  'runtime-switch': runtimeSwitch,
  chain,
  imports,
  knip,
  extends: ancestors,
  ownership,
  manifest: manifests,
  typed,
};
