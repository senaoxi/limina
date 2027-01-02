import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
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
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installGatesFixture } from '../gates-fixture';

function releaseFixture(t: TestContext) {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-release-cli-'));
  const root = realpathSync.native(temporary);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (relativePath: string, value: string) => {
    const target = path.join(root, relativePath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, value);
  };
  const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
  const git = (...arguments_: string[]) =>
    execFileSync('git', arguments_, { cwd: root, encoding: 'utf8' }).trimEnd();
  const setVersions = (
    core: string,
    migrate = core,
    isDistribution = false,
  ) => {
    for (const [directory, name, version] of [
      ['limina', 'limina', core],
      ['migrate', 'limina-migrate', migrate],
    ])
      put(
        `packages/${directory}/${isDistribution ? 'dist/' : ''}package.json`,
        JSON.stringify({ name, version, publishConfig: { access: 'public' } }),
      );
    if (isDistribution)
      put(
        'packages/migrate/dist/migration-build.json',
        JSON.stringify({
          formatVersion: 1,
          coreVersion: core,
          migrateVersion: migrate,
        }),
      );
  };

  put('package.json', JSON.stringify({ private: true, type: 'module' }));
  put('.gitignore', 'node_modules\ndist\n');
  put('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
  put('packages/limina/CHANGELOG.md', '# Changelog\n\n## [Unreleased]\n');
  setVersions('1.2.3-beta.1');
  for (const resource of [
    'cli.js',
    'bin/limina-migrate.js',
    'migration-verify-process.js',
    'flow-renderer-process.js',
    'LICENSE.md',
  ])
    put(`packages/migrate/dist/${resource}`, 'fixture');
  installGatesFixture(root);
  mkdirSync(path.join(root, 'scripts/release'), { recursive: true });
  for (const file of ['release.ts', 'release/publish-approved.ts'])
    copyFileSync(
      fileURLToPath(new URL(`../${file}`, import.meta.url)),
      path.join(root, 'scripts', file),
    );

  put('node_modules/npm/bin/npm-cli.js', '');
  put(
    'commands.mjs',
    `
import cp from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const exec = cp.execFileSync;
cp.execFileSync = (command, arguments_, options) => {
  if (/^git(?:\\.exe)?$/.test(command)) return exec(command, arguments_, options);
  if (arguments_[0]?.endsWith('npm-cli.js')) {
    command = 'npm';
    arguments_ = arguments_.slice(1);
  }
  command = command.replace(/\\.cmd$/, '');
  appendFileSync('.git/commands.jsonl', JSON.stringify([command, ...arguments_]) + '\\n');
  if (command === 'pnpm' && ['run', 'exec'].includes(arguments_[0])) return '';
  if (command === 'npm') {
    if (arguments_[0] === '--version') return '11.21.0';
    if (arguments_[0] === 'pack' && arguments_.includes('--dry-run')) return '';
    if (arguments_[0] === 'view') {
      if (process.env.OCCUPIED === arguments_[1]) return JSON.stringify('sha512-published');
      const code = process.env.REGISTRY_ERROR || 'E404';
      throw Object.assign(new Error(code), { stdout: JSON.stringify({ error: { code } }) });
    }
  }
  throw new Error('Unexpected command ' + command + ' ' + arguments_.join(' '));
};
syncBuiltinESMExports();
`,
  );
  git('init', '--quiet');
  git('config', 'user.name', 'Release fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'tag.gpgsign', 'false');
  git('add', '.');
  git('commit', '--quiet', '-m', 'fixture baseline');
  git('tag', 'limina/v1.2.3-beta.1');
  put('packages/limina/index.js', 'export const value = 1;\n');
  git('add', 'packages/limina/index.js');
  git('commit', '--quiet', '-m', 'fix: handle a new input');

  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    npm_execpath: path.join(root, 'node_modules/npm/bin/npm-cli.js'),
    GITHUB_ACTIONS: 'true',
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.invalid',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fixture',
    LIMINA_RELEASE_ENABLED: undefined,
    LIMINA_RELEASE_METADATA_TIMEOUT_MS: undefined,
    LIMINA_RELEASE_REGISTRY_QUERY_TIMEOUT_MS: undefined,
  };
  const run = (entry: string, arguments_: string[], status: number) => {
    put('.git/commands.jsonl', '');
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        '--import',
        pathToFileURL(path.join(root, 'commands.mjs')).href,
        path.join(root, 'scripts', entry),
        ...arguments_,
      ],
      { cwd: root, env: environment, encoding: 'utf8' },
    );
    assert.ifError(result.error);
    const output = result.stdout + result.stderr;
    assert.equal(result.status, status, output);
    return output;
  };
  const calls = () =>
    read('.git/commands.jsonl')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
  return {
    git,
    put,
    read,
    setVersions,
    environment,
    calls,
    prepare: (arguments_: string[], status = 0) =>
      run('release.ts', arguments_, status),
    publish: () => run('release/publish-approved.ts', [], 1),
  };
}

it('defaults to next on a prerelease and keeps explicit patch available', (t) => {
  const { prepare } = releaseFixture(t);
  for (const flags of [[], ['--type', 'next']]) {
    const output = prepare(['limina', '--yes', '--dry-run', ...flags]);
    assert.equal(
      output.match(/1\.2\.3-beta\.1 -> 1\.2\.3-beta\.2/gu)?.length,
      2,
    );
  }
  assert.match(
    prepare(['limina', '--type', 'patch', '--dry-run']),
    /1\.2\.3-beta\.1 -> 1\.2\.4/u,
  );
});

it('previews both packages without changing files and rejects retired publication options', (t) => {
  const { prepare, git, calls, environment } = releaseFixture(t);
  environment.LIMINA_RELEASE_METADATA_TIMEOUT_MS = 'bad';
  const arguments_ = ['limina', '--version', '1.2.3', '--dry-run'];
  const output = prepare(arguments_);
  assert.match(output, /limina-migrate/u);
  assert.match(output, /limina\/v1\.2\.3/u);
  assert.match(output, /release PR/u);
  assert.deepEqual(calls(), []);
  assert.match(
    prepare(['publish', ...arguments_], 1),
    /Unsupported release package: publish/u,
  );
  for (const flag of [
    '--skip-changelog',
    '--skip-npm-publish',
    '--skip-push',
    '--no-provenance',
    '--npm-tag=beta',
    '--registry=https://example.invalid',
    '--metadata-timeout=5000',
    '--registry-query-timeout=1000',
  ])
    assert.match(prepare([...arguments_, flag], 1), /Unknown option/u);
  assert.equal(git('status', '--porcelain'), '');
});

it('rejects dirty trees, duplicate tags, occupied versions and registry failures before editing', (t) => {
  const { prepare, git, put, environment } = releaseFixture(t);
  const arguments_ = ['--package', 'limina', '--version', '1.2.3', '--yes'];
  put('uncommitted.txt', 'preserve me');
  for (const version of ['1.2.3', '1.2.3-beta.2'])
    assert.match(
      prepare(['limina', '--version', version, '--yes'], 1),
      /Working directory is not clean/u,
    );
  git('add', 'uncommitted.txt');
  git('commit', '--quiet', '-m', 'docs: note new behavior');
  git('tag', 'limina/v1.2.3-beta.2');
  assert.match(
    prepare(['limina', '--type', 'prerelease', '--yes'], 1),
    /Git tag already exists/u,
  );
  environment.OCCUPIED = 'limina-migrate@1.2.3';
  assert.match(
    prepare(arguments_, 1),
    /already exists on npm: limina-migrate@1\.2\.3/u,
  );
  environment.REGISTRY_ERROR = 'E503';
  assert.match(prepare(arguments_, 1), /E503/u);
  assert.equal(git('status', '--porcelain'), '');
});

for (const [skipTests, skipBuild, selector] of [
  [false, false, 'limina'],
  [true, false, 'limina'],
  [false, true, 'migrate'],
  [true, true, 'migrate'],
] as const)
  it(`prepares only the release PR files with skipTests=${skipTests} and skipBuild=${skipBuild}`, (t) => {
    const { prepare, git, read, calls, setVersions } = releaseFixture(t);
    const head = git('rev-parse', 'HEAD');
    const version = skipTests ? '1.2.3' : '1.2.3-beta.2';
    setVersions(version, version, true);
    prepare([
      selector,
      ...(skipTests ? ['--version', version] : ['--type', 'prerelease']),
      '--yes',
      ...(skipTests ? ['--skip-tests'] : []),
      ...(skipBuild ? ['--skip-build'] : []),
    ]);
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.equal(git('tag', '--list'), 'limina/v1.2.3-beta.1');
    assert.equal(
      git('status', '--porcelain'),
      [
        ' M packages/limina/CHANGELOG.md',
        ' M packages/limina/package.json',
        ' M packages/migrate/package.json',
      ].join('\n'),
    );
    for (const directory of ['limina', 'migrate'])
      assert.equal(
        JSON.parse(read(`packages/${directory}/package.json`)).version,
        version,
      );
    const changelog = read('packages/limina/CHANGELOG.md');
    assert.equal(changelog.split(`## [${version}]`).length, 2);
    assert.match(changelog, /fix: handle a new input/u);
    assert.doesNotMatch(changelog, /fixture baseline/u);
    const commands = calls();
    assert.deepEqual(
      commands
        .filter(
          ([command, operation]) => command === 'pnpm' && operation === 'run',
        )
        .map((arguments_) => arguments_[2]),
      [
        ...(skipBuild ? [] : ['build']),
        ...(skipTests
          ? []
          : ['test:unit', 'test:tooling', 'test:integration', 'test:smoke']),
      ],
    );
    for (const pipeline of ['packages', 'release'])
      assert.deepEqual(
        commands
          .filter(
            (arguments_) =>
              arguments_[1] === 'exec' && arguments_.includes(pipeline),
          )
          .map((arguments_) => arguments_.at(-1)),
        skipBuild ? [] : ['limina', 'limina-migrate'],
      );
    assert.deepEqual(
      commands
        .filter(([command]) => command === 'npm')
        .map((arguments_) => arguments_[1]),
      ['view', 'view', ...(skipBuild ? [] : ['pack', 'pack'])],
    );
  });

it('requires a version increase for both packages and OIDC before packing without a physical tag', (t) => {
  const { git, environment, publish, setVersions, calls } = releaseFixture(t);
  const version = '1.2.3-beta.2';
  environment.RELEASE_TAG = `limina/v${version}`;
  setVersions('1.2.3-beta.1', '1.2.3-beta.10');
  git('commit', '-qam', 'fixture with a newer migration package');
  setVersions(version);
  setVersions(version, version, true);
  git('commit', '-qam', 'fixture with a migration downgrade');
  assert.match(publish(), /must be greater.*limina-migrate/u);
  setVersions('1.2.3');
  setVersions('1.2.3', '1.2.3', true);
  environment.RELEASE_TAG = 'limina/v1.2.3';
  git('commit', '-qam', 'fixture with a stable upgrade');
  delete environment.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  assert.match(publish(), /id-token/u);
  environment.ACTIONS_ID_TOKEN_REQUEST_TOKEN = 'fixture';
  assert.match(publish(), /Unexpected command npm pack --json/u);
  assert.equal(
    calls().filter((arguments_) => arguments_[1] === 'view').length,
    0,
  );
});
