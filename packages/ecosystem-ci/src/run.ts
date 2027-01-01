import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { prepareFixture } from './install.ts';
import { parseProject, projects, type Project } from './projects.ts';
import { checkXyflow } from './xyflow.ts';

const repo = path.resolve(import.meta.dirname, '../../..');
const { values } = parseArgs({
  options: {
    project: { type: 'string' },
    fixture: { type: 'string' },
    output: { type: 'string' },
    prepare: { type: 'string' },
    track: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});
function checkout(root: string, remote: string, reference: string) {
  mkdirSync(root);
  const git = (...arguments_: string[]) =>
    execFileSync('git', arguments_, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('fetch', '--quiet', '--no-tags', '--depth=1', remote, reference);
  git('checkout', '--quiet', '--detach', 'FETCH_HEAD');
  const sha = git('rev-parse', 'HEAD');
  if (/^[a-f0-9]{40}$/u.test(reference)) assert.equal(sha, reference);
  return sha;
}

function exercise(
  name: Project,
  root: string,
  output: string,
  archive?: string,
) {
  prepareFixture(root, name, archive);
  execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      `packages/limina/bench/${name}/run.ts`,
      '--installed',
      '--fixture',
      root,
      '--output',
      output,
    ],
    { cwd: repo, stdio: 'inherit' },
  );
  if (name === 'xyflow') {
    checkXyflow(root, output);
  } else if (name === 'pnpm') {
    execFileSync(
      'pnpm',
      [
        '--filter',
        'limina',
        'exec',
        'vitest',
        'run',
        '--config',
        'vitest.integration.config.ts',
        'integration/tests/pnpm-output-compliance.spec.ts',
      ],
      {
        cwd: repo,
        stdio: 'inherit',
        env: {
          ...process.env,
          LIMINA_PNPM_FIXTURE: root,
          LIMINA_PNPM_SKIP_BUILD: '1',
        },
      },
    );
  }
}

function run() {
  if (values.help) {
    process.stdout
      .write(`Usage: pnpm run ecosystem-ci --project <${Object.keys(projects).join('|')}> [--fixture LOCAL_GIT_REPO] [--output NEW_DIRECTORY] [--track]
Use --prepare NEW_DIRECTORY alone with --project to install the fixture's pinned Limina package for bench:paired.\n`);
    return;
  }
  const name = parseProject(values.project);
  const project = projects[name];
  const source = values.fixture
    ? realpathSync(values.fixture)
    : `https://github.com/senaoxi/${project.checkout}.git`;

  if (values.prepare !== undefined) {
    assert.ok(
      !values.track && values.output === undefined,
      'Manual preparation only accepts pinned inputs',
    );
    const root = path.resolve(values.prepare);
    checkout(root, source, project.ref);
    prepareFixture(root, name);
    return;
  }
  const requested = values.track ? 'refs/heads/benchmark/limina' : project.ref;
  const output =
    values.output === undefined
      ? mkdtempSync(path.join(tmpdir(), 'limina-ecosystem-results-'))
      : path.resolve(values.output);
  if (values.output !== undefined) mkdirSync(output);
  process.stdout.write(`Ecosystem results: ${output}\n`);
  const work = mkdtempSync(path.join(tmpdir(), 'limina-ecosystem-'));
  try {
    const root = path.join(work, 'candidate');
    const sha = checkout(root, source, requested);
    const distribution = path.join(repo, 'packages/limina/dist');
    const file = execFileSync(
      'npm',
      ['pack', '--ignore-scripts', '--silent', '--pack-destination', work],
      { cwd: distribution, encoding: 'utf8' },
    ).trim();
    const archive = path.join(work, file);
    const identity = {
      project: name,
      fixtureCommit: sha,
      candidateCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repo,
        encoding: 'utf8',
      }).trim(),
      tarballSha256: createHash('sha256')
        .update(readFileSync(archive))
        .digest('hex'),
      node: process.versions.node,
    };
    function report(result: string) {
      writeFileSync(
        path.join(output, 'result.json'),
        JSON.stringify({ ...identity, result }, null, 2) + '\n',
      );
      const message = `${project.checkout} at ${sha} · ${result}`;
      process.stdout.write(message + '\n');
      if (process.env.GITHUB_STEP_SUMMARY)
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, message + '\n');
    }
    try {
      exercise(name, root, path.join(output, 'candidate'), archive);
    } catch (error) {
      process.stderr.write(
        'Candidate failed. Retrying with the pinned Limina package on the same downstream commit.\n',
      );
      const release = path.join(work, 'release');
      try {
        checkout(release, root, sha);
        exercise(name, release, path.join(output, 'release'));
      } catch (baselineError) {
        report('candidate and release failed');
        throw new AggregateError(
          [error, baselineError],
          'Compatibility inconclusive. Inspect both runs.',
          { cause: baselineError },
        );
      }
      report('candidate failed, release passed');
      throw error;
    }
    report('passed');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

run();
