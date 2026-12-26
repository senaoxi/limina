import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse } from 'yaml';
import { projects } from './projects.ts';

const trigger = parse(
  readFileSync(
    new URL(
      '../../../.github/workflows/ecosystem-ci-trigger.yml',
      import.meta.url,
    ),
    'utf8',
  ),
);
const sha = 'a'.repeat(40);
const bash = { skip: process.platform === 'win32' };

// Run the workflow's Bash and jq against controlled REST responses, without a token.
function request(
  context: TestContext,
  body: string,
  overrides: NodeJS.ProcessEnv = {},
) {
  const root = mkdtempSync(path.join(tmpdir(), 'ecosystem-command-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const event = path.join(root, 'event.json');
  const output = path.join(root, 'output');
  writeFileSync(output, '');
  writeFileSync(
    event,
    JSON.stringify({
      issue: { number: 42, pull_request: {} },
      comment: {
        id: 7,
        user: { login: 'reviewer' },
        created_at: '2026-01-01T00:00:00Z',
        body,
      },
    }),
  );
  const result = spawnSync(
    'bash',
    [
      '-eo',
      'pipefail',
      '-c',
      `
    gh() {
      echo "$@" >&2
      case "$2" in
        */collaborators/reviewer/permission) echo "$ACCESS" ;;
        */pulls/42) echo "$PR" ;;
        */commits/${sha}) echo "$COMMIT" ;;
        */issues/comments/7/reactions) ;;
        */issues/42/comments) echo '{"id":8}' ;;
        *) exit 2 ;;
      esac
    }
    ${trigger.jobs.request.steps[0].run}
  `,
    ],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        GITHUB_EVENT_PATH: event,
        GITHUB_REPOSITORY: 'example/repo',
        GITHUB_OUTPUT: output,
        ACCESS: '{"user":{"permissions":{"triage":true}}}',
        PR: JSON.stringify({
          state: 'open',
          head: { sha, repo: { full_name: 'fork/repo' } },
          updated_at: '2026-01-01T00:00:00Z',
        }),
        COMMIT: '{"commit":{"committer":{"date":"2025-12-31T23:59:59Z"}}}',
        ...overrides,
      },
    },
  );
  return { ...result, outputs: readFileSync(output, 'utf8') };
}

test(
  'commands bind all or one registered suite to the fork head and bot reply',
  bash,
  (context) => {
    for (const project of ['all', ...Object.keys(projects)]) {
      const suffix = project === 'all' ? '' : ' ' + project;
      const result = request(
        context,
        '/ecosystem-ci run' + suffix + '\r\nDetails',
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        result.outputs,
        `candidate=${sha}\nproject=${project}\ncomment=8\n`,
      );
    }
    assert.match(request(context, '/ecosystem-ci').outputs, /project=all/u);
    for (const invalid of [
      'runner',
      'run other',
      'run pnpm; echo bad',
      'run astro --track',
    ]) {
      const result = request(context, '/ecosystem-ci ' + invalid);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.outputs + result.stderr, '');
    }
  },
);

test(
  'missing permission, closed PRs and changes after review emit no candidate',
  bash,
  (context) => {
    for (const overrides of [
      { ACCESS: '{"user":{"permissions":{"triage":false}}}' },
      { ACCESS: '{}' },
      {
        PR: JSON.stringify({
          state: 'closed',
          head: { sha },
          updated_at: '2025-12-31T00:00:00Z',
        }),
      },
      {
        PR: JSON.stringify({
          state: 'open',
          head: { sha },
          updated_at: '2026-01-01T00:00:01Z',
        }),
      },
      { COMMIT: '{"commit":{"committer":{"date":"2026-01-01T00:00:01Z"}}}' },
    ]) {
      const result = request(context, '/ecosystem-ci run', overrides);
      assert.notEqual(result.status, 0, result.stderr);
      assert.equal(result.outputs, '');
      assert.doesNotMatch(result.stderr, /content=\+1/u);
    }
  },
);
