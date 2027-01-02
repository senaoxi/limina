import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

interface WorkflowStep {
  id?: string;
  run?: string;
  uses?: string;
  with?: Record<string, string | number>;
  env?: Record<string, string>;
}

interface WorkflowJob {
  if: string;
  needs?: string;
  environment?: string;
  outputs?: Record<string, string>;
  permissions?: Record<string, string>;
  concurrency?: { group: string; 'cancel-in-progress': boolean };
  env?: Record<string, string>;
  steps: WorkflowStep[];
}

const workflow = parse(
  readFileSync(
    new URL('../../.github/workflows/publish-npm.yml', import.meta.url),
    'utf8',
  ),
) as {
  on: unknown;
  permissions: Record<string, string>;
  jobs: { preflight: WorkflowJob; publish: WorkflowJob };
};
const { preflight, publish } = workflow.jobs;

it('admits release pushes read-only before requesting the Release environment', () => {
  assert.deepEqual(workflow.on, { push: { branches: ['main'] } });
  assert.equal(
    preflight.if,
    "github.repository == 'senaoxi/limina' && startsWith(github.event.head_commit.message, 'release:')",
  );
  assert.deepEqual(preflight.permissions ?? workflow.permissions, {
    contents: 'read',
    actions: 'read',
    'pull-requests': 'read',
  });
  assert.equal(preflight.environment, undefined);
  const admission = preflight.steps.find(
    (step) => step.run === 'node packages/gates/src/ci/cli.ts publish',
  );
  assert.ok(admission?.id);
  assert.equal(admission.env?.GH_TOKEN, '${{ github.token }}');
  assert.equal(
    preflight.outputs?.tag,
    '${{ steps.' + admission.id + '.outputs.tag }}',
  );
  assert.equal(publish.needs, 'preflight');
  assert.equal(publish.if, "needs.preflight.outputs.tag != ''");
  assert.equal(publish.environment, 'Release');
  assert.deepEqual(publish.permissions, {
    contents: 'write',
    actions: 'read',
    'pull-requests': 'read',
    'id-token': 'write',
  });
  assert.deepEqual(publish.concurrency, {
    group: 'publish-limina',
    'cancel-in-progress': false,
  });
  assert.equal(publish.env?.RELEASE_TAG, '${{ needs.preflight.outputs.tag }}');
  for (const job of [preflight, publish]) {
    const checkout = job.steps.find((step) =>
      step.uses?.startsWith('actions/checkout@'),
    );
    assert.equal(checkout?.with?.ref, '${{ github.sha }}');
    assert.equal(checkout?.with?.['fetch-depth'], 0);
  }
});

it('builds and audits the pair with publication budgets scoped to npm', () => {
  const publisher = publish.steps.find((step) =>
    step.run?.includes('scripts/release/publish-approved.ts'),
  );
  assert.ok(publisher);
  const preparation = publish.steps.slice(0, publish.steps.indexOf(publisher));
  assert.ok(preparation.some((step) => step.run === 'pnpm run build'));
  assert.ok(
    preparation.some((step) =>
      step.run?.includes('pnpm audit --audit-level high'),
    ),
  );
  const recheck = preparation.find(
    (step) => step.run === 'node packages/gates/src/ci/cli.ts publish approved',
  );
  assert.ok(recheck?.id);
  assert.equal(recheck.env?.GH_TOKEN, '${{ github.token }}');
  const guard = preparation.find((step) => step.env?.REVALIDATED_TAG);
  assert.ok(guard && preparation.indexOf(guard) > preparation.indexOf(recheck));
  assert.equal(
    guard.env?.REVALIDATED_TAG,
    '${{ steps.' + recheck.id + '.outputs.tag }}',
  );
  const budgets = {
    LIMINA_RELEASE_METADATA_TIMEOUT_MS: '1800000',
    LIMINA_RELEASE_REGISTRY_QUERY_TIMEOUT_MS: '30000',
  };
  for (const [name, milliseconds] of Object.entries(budgets)) {
    assert.equal(
      publisher.env?.[name],
      '${{ vars.' + name + " || '" + milliseconds + "' }}",
    );
    assert.equal(publish.env?.[name], undefined);
    for (const step of publish.steps)
      if (step !== publisher) assert.equal(step.env?.[name], undefined);
  }
});

const deploymentWorkflow = parse(
  readFileSync(
    new URL('../../.github/workflows/deploy-docs.yml', import.meta.url),
    'utf8',
  ),
) as { jobs: { deploy: WorkflowJob } };
it('bootstraps private tools before checking a cold deploy-docs.yml checkout', () => {
  const steps = deploymentWorkflow.jobs.deploy.steps;
  const tagCheck = steps.findIndex((step) =>
    step.run?.includes('pnpm run release:check-tag'),
  );
  const bootstrap = steps.findIndex((step) =>
    step.run?.includes('pnpm run build:tools'),
  );
  assert.ok(tagCheck !== -1, 'deployment must check the release tag');
  assert.ok(
    bootstrap !== -1 && bootstrap < tagCheck,
    'the tag CLI needs the private logger compiled before package resolution',
  );
});

it('keeps docs deployment on patched Node and governed JavaScript builders', () => {
  const steps = deploymentWorkflow.jobs.deploy.steps;
  const setup = steps.find(
    (step) => step.uses === './.github/actions/setup-env',
  );
  assert.equal(setup?.with?.['node-version'], '24.22.1');
  const deployment = steps.find((step) =>
    step.run?.includes('exec vercel build'),
  );
  assert.ok(deployment);
  assert.equal(deployment.env?.VERCEL_CLI_USE_NATIVE_BINARY, '0');
  const proxies = [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
  ];
  // GitHub rejects env keys that differ only in case before creating jobs.
  const names = Object.keys(deployment.env ?? {});
  assert.equal(
    new Set(names.map((name) => name.toLowerCase())).size,
    names.length,
  );
  if (process.platform === 'win32') return;
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina docs proxy '));
  try {
    const stub = path.join(temporary, 'pnpm');
    writeFileSync(
      stub,
      `#!/usr/bin/env node\nconsole.log(JSON.stringify(${JSON.stringify(proxies)}.map(name => process.env[name] ?? null)));\n`,
    );
    chmodSync(stub, 0o755);
    const output = execFileSync('bash', ['-c', deployment.run!], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ...deployment.env,
        ...Object.fromEntries(
          proxies.map((name) => [name, 'https://proxy.invalid']),
        ),
        PATH: `${temporary}${path.delimiter}${process.env.PATH}`,
        GITHUB_WORKSPACE: temporary,
        VERCEL_TOKEN: 'fixture-token',
      },
    });
    assert.deepEqual(
      output
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
      Array.from({ length: 3 }, () => proxies.map(() => null)),
    );
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

it(
  'rejects npm versions without trusted dist-tag support before package operations',
  { skip: process.platform === 'win32' },
  () => {
    const temporary = mkdtempSync(path.join(tmpdir(), 'limina release npm '));
    const root = realpathSync(temporary);
    try {
      const npm = path.join(root, 'npm');
      writeFileSync(
        npm,
        `#!/usr/bin/env node
if (process.argv[2] !== '--version') process.exit(99);
process.stdout.write(process.env.FIXTURE_NPM_VERSION + '\\n');
`,
      );
      chmodSync(npm, 0o755);
      const run = (version: string) =>
        execFileSync(
          process.execPath,
          [
            '--import',
            import.meta.resolve('tsx'),
            fileURLToPath(new URL('publish-approved.ts', import.meta.url)),
          ],
          {
            env: {
              ...process.env,
              PATH: `${root}${path.delimiter}${process.env.PATH}`,
              FIXTURE_NPM_VERSION: version,
              RELEASE_TAG: 'limina/v999.0.0-rejected.1',
            },
            stdio: 'pipe',
          },
        );
      for (const version of ['11.6.1', '11.20.0', '12.0.0', '12.1.0'])
        assert.throws(run.bind(undefined, version), /trusted.*dist-tag/iu);
      for (const version of ['11.21.0', '12.2.0'])
        assert.throws(
          run.bind(undefined, version),
          /matching limina version tag/u,
        );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

function releaseFixture(context: TestContext) {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina release '));
  const root = realpathSync.native(temporary);
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...arguments_: string[]) =>
    execFileSync('git', arguments_, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '--quiet', '--initial-branch=main');
  git('init', '--quiet', '--bare', 'remote.git');
  git('remote', 'add', 'origin', path.join(root, 'remote.git'));
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Release fixture');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'tag.gpgsign', 'false');
  git('commit', '--quiet', '--allow-empty', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  const changelog = path.join(root, 'packages/limina/CHANGELOG.md');
  mkdirSync(path.dirname(changelog), { recursive: true });
  writeFileSync(changelog, '# Shared release changelog\n');
  git('add', 'packages');
  git('commit', '--quiet', '-m', 'release: approved changelog');
  const commit = git('rev-parse', 'HEAD');
  git('push', '--quiet', 'origin', 'main');

  const capture = path.join(root, 'calls.jsonl');
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'package.json'), '{"type":"commonjs"}');
  for (const tool of ['pnpm', 'gh']) {
    const executable = path.join(bin, tool);
    writeFileSync(
      executable,
      `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
const tool = ${JSON.stringify(tool)};
const env = process.env;
fs.appendFileSync(env.CAPTURE, JSON.stringify([tool, ...args]) + '\\n');
if (tool === 'pnpm') {
  if (env.FAIL_NPM) process.exit(1);
  if (env.RACE_SHA) execFileSync('git', ['push', 'origin', env.RACE_SHA + ':refs/tags/' + env.RELEASE_TAG]);
} else if (args[0] === 'api') {
  if (env.FAIL_LOOKUP) process.exit(1);
  process.stdout.write(env.RELEASES);
} else {
  const remote = execFileSync('git', ['ls-remote', '--refs', 'origin', 'refs/tags/' + args[2]], { encoding: 'utf8' });
  if (!remote.startsWith(env.GITHUB_SHA + '\\t')) process.exit(1);
  if (env.FAIL_CREATE) process.exit(1);
}
`,
    );
    chmodSync(executable, 0o755);
  }

  const guard = publish.steps.findIndex((step) => step.env?.REVALIDATED_TAG);
  const publisher = publish.steps.findIndex((step) =>
    step.run?.includes('scripts/release/publish-approved.ts'),
  );
  const release = publish.steps.findIndex((step) =>
    step.run?.includes('gh release create'),
  );
  assert.ok(guard > 0 && guard < publisher && publisher < release);
  const steps = publish.steps.slice(guard, release + 1);
  const run = (tag: string, overrides: Record<string, string> = {}) => {
    writeFileSync(capture, '');
    for (const step of steps) {
      assert.ok(step.run);
      execFileSync('bash', ['-e', '-c', step.run], {
        cwd: root,
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          CAPTURE: capture,
          GH_TOKEN: 'fixture-only',
          GITHUB_REPOSITORY: 'senaoxi/limina',
          GITHUB_SHA: commit,
          RELEASE_TAG: tag,
          REVALIDATED_TAG: tag,
          RELEASES: '[[]]',
          ...overrides,
        },
        stdio: 'pipe',
      });
    }
  };
  const calls = () =>
    readFileSync(capture, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
  const remote = (tag: string) =>
    git('ls-remote', '--refs', 'origin', 'refs/tags/' + tag).split('\t', 1)[0];
  return { git, commit, base, run, calls, remote };
}

it(
  'rejects tag drift before npm and never overwrites a competing tag',
  { skip: process.platform === 'win32' },
  (context) => {
    const { git, base, run, calls, remote } = releaseFixture(context);
    const tag = 'limina/v1.2.3';
    assert.throws(
      () => run(tag, { REVALIDATED_TAG: 'limina/v2.0.0' }),
      /changed since preflight/u,
    );
    assert.deepEqual(calls(), []);
    git('push', '--quiet', 'origin', base + ':refs/tags/' + tag);
    assert.throws(() => run(tag), /different commit/u);
    assert.deepEqual(calls(), []);
    assert.equal(remote(tag), base);

    const racingTag = 'limina/v1.2.4';
    assert.throws(() => run(racingTag, { RACE_SHA: base }), /Command failed/u);
    assert.deepEqual(
      calls().map(([tool]) => tool),
      ['pnpm'],
    );
    assert.equal(remote(racingTag), base);
  },
);

it(
  'creates no tag on npm failure and retries a failed GitHub release at the published SHA',
  { skip: process.platform === 'win32' },
  (context) => {
    const { git, commit, run, calls, remote } = releaseFixture(context);
    const tag = 'limina/v1.2.3';
    assert.throws(() => run(tag, { FAIL_NPM: '1' }), /Command failed/u);
    assert.equal(remote(tag), '');
    assert.deepEqual(
      calls().map(([tool]) => tool),
      ['pnpm'],
    );
    assert.throws(() => run(tag, { FAIL_CREATE: '1' }), /Command failed/u);
    assert.equal(remote(tag), commit);

    for (const current of [tag, 'limina/v1.2.3-beta.1']) {
      run(current);
      assert.equal(remote(current), commit);
      const create = calls().find(([, command]) => command === 'release');
      assert.ok(create);
      assert.deepEqual(create.slice(0, 4), [
        'gh',
        'release',
        'create',
        current,
      ]);
      assert.ok(create.includes('--verify-tag'));
      assert.equal(create[create.indexOf('--target') + 1], commit);
      const notes = create[create.indexOf('--notes') + 1]!;
      const changelog = 'packages/limina/CHANGELOG.md';
      assert.ok(
        notes.includes(
          `https://github.com/senaoxi/limina/blob/${commit}/${changelog}`,
        ),
      );
      git('cat-file', '-e', `${commit}:${changelog}`);
      const isPrerelease = current.includes('-beta.');
      assert.ok(create.includes('--prerelease=' + String(isPrerelease)));

      const published = {
        tag_name: current,
        draft: false,
        prerelease: isPrerelease,
        body: notes,
      };
      run(current, { RELEASES: JSON.stringify([[], [published]]) });
      assert.ok(calls().every(([, command]) => command !== 'release'));
      for (const conflict of [
        { draft: true },
        { body: 'unrelated notes' },
        { prerelease: !isPrerelease },
      ]) {
        assert.throws(
          () =>
            run(current, {
              RELEASES: JSON.stringify([[{ ...published, ...conflict }]]),
            }),
          /conflicting GitHub release/u,
        );
        assert.ok(calls().every(([, command]) => command !== 'release'));
      }
    }
    assert.throws(() => run(tag, { FAIL_LOOKUP: '1' }), /Command failed/u);
    assert.ok(calls().every(([, command]) => command !== 'release'));
  },
);
