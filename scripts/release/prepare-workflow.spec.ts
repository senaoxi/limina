import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { parse } from 'yaml';

interface Step {
  if?: string;
  run?: string;
  uses?: string;
  with?: Record<string, string | number>;
  env?: Record<string, string>;
}

const workflow = parse(
  readFileSync(
    new URL('../../.github/workflows/prepare-release.yml', import.meta.url),
    'utf8',
  ),
) as {
  on: {
    workflow_dispatch: {
      inputs: {
        type: { options: string[]; default: string };
        version: { required: boolean };
      };
    };
  };
  permissions: Record<string, string>;
  jobs: { prepare: { if: string; steps: Step[] } };
};
const { prepare } = workflow.jobs;
const bash = { skip: process.platform === 'win32' };

it('restricts release preparation to manual dispatch on the owning main branch', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  const { inputs } = workflow.on.workflow_dispatch;
  assert.equal(inputs.type.default, 'next');
  assert.deepEqual(inputs.type.options, [
    'next',
    'patch',
    'minor',
    'major',
    'prerelease',
  ]);
  assert.equal(inputs.version.required, false);
  assert.equal(
    prepare.if,
    "github.repository == 'senaoxi/limina' && github.ref == 'refs/heads/main'",
  );
  assert.deepEqual(workflow.permissions, {
    contents: 'write',
    'pull-requests': 'write',
  });
  const checkout = prepare.steps.find((step) =>
    step.uses?.startsWith('actions/checkout@'),
  );
  assert.equal(
    checkout?.with?.['fetch-depth'],
    0,
    'the changelog needs all release tags and history',
  );
  const setup = prepare.steps.findIndex(
    (step) => step.uses === './.github/actions/setup-env',
  );
  const build = prepare.steps.findIndex(
    (step) => step.run === 'pnpm run build:tools',
  );
  const release = prepare.steps.findIndex(
    (step) => step.env?.VERSION === '${{ inputs.version }}',
  );
  assert.ok(setup !== -1 && setup < build && build < release);
  assert.equal(prepare.steps[release]!.env?.TYPE, '${{ inputs.type }}');
  assert.ok(
    prepare.steps.some((step) => step.env?.GH_TOKEN === '${{ github.token }}'),
  );
  for (const step of prepare.steps)
    assert.doesNotMatch(step.run ?? '', /\$\{\{\s*inputs\./u);
});

for (const scenario of [
  'increment',
  'explicit',
  'dirty',
  'additional',
  'staged',
  'missing',
  'mismatch',
]) {
  it(`release PR preparation with ${scenario} input`, bash, (context) => {
    const temporary = mkdtempSync(path.join(tmpdir(), 'limina prepare '));
    const root = realpathSync.native(temporary);
    context.after(() => rmSync(root, { recursive: true, force: true }));
    const cwd = path.join(root, 'checkout');
    const environment = {
      ...process.env,
      PATH: `${root}${path.delimiter}${process.env.PATH}`,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GITHUB_REPOSITORY: 'senaoxi/limina',
      GITHUB_RUN_ID: '42',
      GITHUB_RUN_ATTEMPT: '2',
      TYPE: workflow.on.workflow_dispatch.inputs.type.default,
      VERSION: scenario === 'explicit' ? '2.0.0-beta.1' : '',
      SCENARIO: scenario,
      CAPTURE: root,
    };
    const git = (...gitArguments: string[]) =>
      execFileSync('git', gitArguments, {
        cwd,
        env: environment,
        encoding: 'utf8',
        stdio: 'pipe',
      }).trim();
    mkdirSync(cwd);
    git('init', '-b', 'main');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    const files = [
      'packages/limina/CHANGELOG.md',
      'packages/limina/package.json',
      'packages/migrate/package.json',
    ];
    for (const file of [...files, 'pnpm-lock.yaml']) {
      mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      writeFileSync(path.join(cwd, file), '{}\n');
    }
    git('add', '.');
    git('commit', '-m', 'fixture');
    git('init', '--bare', '../origin.git');
    git('remote', 'add', 'origin', '../origin.git');
    git('push', 'origin', 'main');
    const main = git('rev-parse', 'main');
    if (scenario === 'dirty')
      writeFileSync(path.join(cwd, 'pnpm-lock.yaml'), 'local change');
    writeFileSync(
      path.join(root, 'pnpm'),
      `#!/bin/bash
set -eu
printf '%s\\n' "$@" > "$CAPTURE/cli"
version=1.0.1
if [[ "$3" == --version ]]; then version="$4"; fi
printf '{"version":"%s"}\\n' "$version" > packages/limina/package.json
cp packages/limina/package.json packages/migrate/package.json
if [[ "$SCENARIO" != missing ]]; then echo "$version" > packages/limina/CHANGELOG.md; fi
case "$SCENARIO" in
  explicit) echo changed > pnpm-lock.yaml ;;
  additional) echo unexpected > extra ;;
  staged) echo unexpected > extra; git add extra ;;
  mismatch) echo '{"version":"1.2.0"}' > packages/migrate/package.json ;;
esac
`,
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(root, 'gh'),
      `#!/bin/bash
printf '%s\\n' "$@" > "$CAPTURE/gh-args"
cat > "$CAPTURE/body"
`,
      { mode: 0o755 },
    );
    const run = (step: Step) => {
      assert.ok(step.run);
      return spawnSync('bash', ['-e', '-c', step.run], {
        cwd,
        env: environment,
        encoding: 'utf8',
      });
    };
    const prepared = run(prepare.steps.find((step) => step.env?.VERSION)!);
    const result =
      prepared.status === 0
        ? run(prepare.steps.find((step) => step.env?.GH_TOKEN)!)
        : prepared;
    const read = (name: string) =>
      readFileSync(path.join(root, name), 'utf8').trim().split('\n');
    assert.equal(
      git('ls-remote', 'origin', 'main'),
      `${main}\trefs/heads/main`,
    );
    if (scenario !== 'increment' && scenario !== 'explicit') {
      assert.equal(result.status, 1, result.stderr);
      assert.equal(existsSync(path.join(root, 'cli')), scenario !== 'dirty');
      assert.equal(existsSync(path.join(root, 'gh-args')), false);
      assert.equal(
        git('ls-remote', '--refs', 'origin'),
        `${main}\trefs/heads/main`,
      );
      return;
    }
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(read('cli'), [
      'release',
      'limina',
      ...(environment.VERSION
        ? ['--version', environment.VERSION]
        : ['--type', 'next']),
      '--yes',
      '--skip-tests',
    ]);
    const version = environment.VERSION || '1.0.1';
    const branch = `release/limina-v${version}-42-2`;
    const title = `release: limina@${version}, migrate@${version}`;
    const commit = git('rev-parse', 'HEAD');
    assert.equal(
      git('ls-remote', 'origin', branch),
      `${commit}\trefs/heads/${branch}`,
    );
    assert.equal(git('log', '-1', '--format=%B'), title);
    assert.equal(git('log', '-1', '--format=%an'), 'github-actions[bot]');
    assert.deepEqual(
      git('diff', '--name-only', main, commit).split('\n'),
      environment.VERSION ? [...files, 'pnpm-lock.yaml'] : files,
    );
    const prArguments = read('gh-args');
    assert.deepEqual(prArguments.slice(0, 2), ['pr', 'create']);
    assert.equal(
      prArguments[prArguments.indexOf('--repo') + 1],
      'senaoxi/limina',
    );
    assert.equal(prArguments[prArguments.indexOf('--head') + 1], branch);
    assert.equal(prArguments[prArguments.indexOf('--base') + 1], 'main');
    assert.equal(prArguments[prArguments.indexOf('--title') + 1], title);
    assert.equal(prArguments[prArguments.indexOf('--body-file') + 1], '-');
    const body = read('body').join('\n');
    assert.ok(
      body.includes(
        `https://github.com/senaoxi/limina/blob/${commit}/packages/limina/CHANGELOG.md`,
      ),
    );
    assert.match(body, /squash and merge/iu);
    assert.ok(body.includes(title));
    assert.match(body, /approve.*Actions/iu);
  });
}

it(
  'accepts generated release pairs and keeps ordinary titles under semantic review',
  bash,
  () => {
    const metadata = parse(
      readFileSync(
        new URL('../../.github/workflows/pr-metadata.yml', import.meta.url),
        'utf8',
      ),
    ) as {
      jobs: { title: { steps: Step[] } };
    };
    const { steps } = metadata.jobs.title;
    const release = steps.find(
      (step) => step.env?.TITLE === '${{ github.event.pull_request.title }}',
    );
    const semantic = steps.find((step) =>
      step.uses?.startsWith('amannn/action-semantic-pull-request@'),
    );
    assert.ok(release?.run);
    assert.equal(
      release.if,
      "startsWith(github.event.pull_request.title, 'release:')",
    );
    assert.equal(semantic?.if, `\${{ !${release.if} }}`);
    for (const [title, status] of [
      ['release: limina@1.0.0, migrate@1.0.0', 0],
      ['release: limina@2.0.0-beta.1, migrate@2.0.0-beta.1', 0],
      ['release: limina@1.0.0, migrate@1.0.1', 1],
      ['release: limina@01.0.0, migrate@01.0.0', 1],
      ['release: limina@1.0.0-beta.01, migrate@1.0.0-beta.01', 1],
      ['release: limina@1.0.0', 1],
      ['release: prepare the next version', 1],
    ] as const) {
      const result: ReturnType<typeof spawnSync> = spawnSync(
        'bash',
        ['-e', '-c', release.run],
        {
          env: { ...process.env, TITLE: title },
        },
      );
      assert.equal(result.status, status, title);
    }
  },
);
