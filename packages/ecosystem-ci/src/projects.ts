import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { managerCommand } from './manager.ts';
import { PNPM_BUILD_TARGET } from './pnpm.ts';

interface Edit {
  readonly kind: 'leaf' | 'producer';
  readonly description: string;
  readonly file: string;
  readonly marker: string;
}

function leafEdit(file: string): Edit {
  return {
    kind: 'leaf',
    description: 'incremental leaf edit',
    file,
    marker: '\n// limina-benchmark-leaf-edit\n',
  };
}

export type Task =
  | { readonly kind: 'graph' }
  | {
      readonly kind: 'check';
      readonly mode?: 'tsc' | 'tsgo';
      readonly pipeline?: string;
      readonly edits: readonly Edit[];
      readonly snapshot?: {
        readonly allowWarnings?: boolean;
        readonly requireAnalysisCache?: boolean;
      };
    }
  | {
      readonly kind: 'build';
      readonly target: string;
    };

export interface Scenario {
  readonly caseId: string;
  readonly label: string;
  readonly phase: 'cold' | 'warm' | Edit;
  readonly task: Task;
}

function casesFor(task: Task): readonly Scenario[] {
  const mode = task.kind === 'check' ? task.mode : undefined;
  const command = task.kind === 'graph' ? 'graph prepare' : task.kind;
  const prefix = mode ?? command.replace(' ', '-');
  const phases = [
    'cold',
    'warm',
    ...(task.kind === 'check' ? task.edits : []),
  ] as const;
  return phases.map((phase) => {
    const suffix = typeof phase === 'string' ? phase : `edit-${phase.kind}`;
    const description = typeof phase === 'string' ? phase : phase.description;
    return {
      caseId: `${prefix}-${suffix}`,
      label: `${command} (${mode ? `${mode}, ` : ''}${description})`,
      phase,
      task,
    };
  });
}

const graphCases = casesFor({ kind: 'graph' });

export const xyflowProducer = 'packages/system/src/utils/attribution.ts';
const xyflowChecks = casesFor({
  kind: 'check',
  edits: [
    {
      kind: 'leaf',
      description: 'incremental svelte leaf edit',
      file: 'packages/svelte/src/lib/components/Attribution/Attribution.svelte',
      marker: '\n<!-- limina-benchmark-leaf-edit -->\n',
    },
    {
      kind: 'producer',
      description: 'incremental producer fan-out edit',
      file: xyflowProducer,
      marker: '\n// limina-benchmark-producer-edit\n',
    },
  ],
});

const astroChecks = casesFor({
  kind: 'check',
  pipeline: 'astro-pilot',
  edits: [leafEdit('examples/blog/src/consts.ts')],
  snapshot: { allowWarnings: true, requireAnalysisCache: false },
});

const edits = [leafEdit('src/tsc/tsc.ts')];
const tsc = casesFor({ kind: 'check', mode: 'tsc', edits });
const tsgo = casesFor({ kind: 'check', mode: 'tsgo', edits });

const pnpmChecks = [
  ...graphCases,
  ...casesFor({ kind: 'check', edits: [leafEdit('pnpm/src/formatError.ts')] }),
];
const build = casesFor({
  kind: 'build',
  target: PNPM_BUILD_TARGET,
});
export const projects = {
  pnpm: {
    checkout: 'pnpm',
    ref: '1bdbc03faa45defe907b24d80421c8656af98807',
    suites: {
      all: [...pnpmChecks, ...build],
      build,
      check: pnpmChecks,
      graph: graphCases,
    },
  },
  astro: {
    checkout: 'astro',
    ref: '6b8117f57c5455f01d53770d59119e3147998044',
    suites: { all: astroChecks, check: astroChecks },
  },
  xyflow: {
    checkout: 'xyflow',
    ref: '3b0939ec87123f5599a46ad8ff1e2bef045e1675',
    suites: {
      all: [...graphCases, ...xyflowChecks],
      check: xyflowChecks,
      graph: graphCases,
    },
  },
  typescript: {
    checkout: 'TypeScript',
    ref: '1812b86fccd4d37af7777abfabea1106b4cdaf76',
    suites: {
      all: [...graphCases, ...tsc, ...tsgo],
      graph: graphCases,
      tsc,
      tsgo,
    },
  },
} as const;

export type Project = keyof typeof projects;
export function parseProject(value: string | undefined): Project {
  assert.ok(
    value && Object.hasOwn(projects, value),
    `Expected one of ${Object.keys(projects).join(', ')}`,
  );
  return value as Project;
}

export function argumentsFor(task: Task): readonly string[] {
  if (task.kind === 'graph') return ['graph', 'prepare'];
  if (task.kind === 'build') return ['build', task.target];
  if (task.mode === 'tsgo') return ['check', '--mode', 'tsgo'];
  return task.pipeline ? ['check', task.pipeline] : ['check'];
}

export function installedCommand(
  root: string,
  task: Task,
): readonly [string, ...string[]] {
  if (task.kind === 'graph')
    return [path.join(root, 'node_modules/.bin/limina'), ...argumentsFor(task)];
  const script =
    task.kind === 'check' && task.mode === 'tsgo' ? 'check:tsgo' : task.kind;
  const { packageManager, scripts } = JSON.parse(
    readFileSync(path.join(root, 'package.json'), 'utf8'),
  );
  const expected = ['limina', ...argumentsFor(task)].join(' ');
  assert.equal(
    scripts?.[script],
    expected,
    `Unexpected downstream script: ${script}`,
  );
  return managerCommand(packageManager, ['run', script]);
}
