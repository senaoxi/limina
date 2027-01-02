import { isDeepStrictEqual } from 'node:util';
import { assertHead, git, gitText, nul } from './git.ts';
import { GitHub } from './github.ts';
import {
  invariant,
  positiveInteger,
  readJson,
  requiredEnvironment,
  sha,
  writeJson,
} from './io.ts';
import { validatePublication } from './status.ts';
import type { ApiRun } from './types.ts';

interface Pull {
  number: number;
  merged_at: string | null;
  merge_commit_sha: string;
  title: string;
  head: { sha: string; ref: string; repo: { id: number } };
  base: { ref: string; repo: { id: number } };
}

interface ReleaseRun extends ApiRun {
  display_title: string;
  head_repository: { id: number };
}

function releaseVersion(base: string, target: string): string {
  const files = new Set(nul(git(['diff', '--name-only', '-z', base, target])));
  let version: string | undefined;
  for (const name of ['limina', 'migrate']) {
    const path = 'packages/' + name + '/package.json';
    const manifest = (commit: string) =>
      JSON.parse(gitText(['show', commit + ':' + path])) as Record<
        string,
        unknown
      >;
    const previous = manifest(base);
    const current = manifest(target);
    version ??= String(current.version);
    invariant(
      files.delete(path) &&
        previous.version !== version &&
        isDeepStrictEqual(current, { ...previous, version }),
      'Release requires matching version-only changes to both manifests',
    );
  }
  files.delete('pnpm-lock.yaml');
  invariant(
    files.delete('packages/limina/CHANGELOG.md') &&
      files.size === 0 &&
      gitText(['diff', '--summary', base, target]) === '',
    'Release requires the shared changelog and no unrelated files',
  );
  invariant(
    version && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version),
    'Invalid release version',
  );
  return version;
}

async function releasePR(
  api: GitHub,
  releaseSha: string,
  repoId: number,
  version: string,
) {
  const pulls = await api.get<Pull[]>('/commits/' + releaseSha + '/pulls');
  const [pr] = pulls;
  const title = 'release: limina@' + version + ', migrate@' + version;
  const prefix = 'release/limina-v' + version + '-';
  invariant(
    pulls.length === 1 &&
      pr?.merged_at &&
      pr.merge_commit_sha === releaseSha &&
      pr.base.ref === 'main' &&
      pr.base.repo.id === repoId &&
      pr.head.repo?.id === repoId &&
      pr.head.ref.startsWith(prefix) &&
      /^\d+-\d+$/u.test(pr.head.ref.slice(prefix.length)) &&
      pr.title === title,
    'Expected one merged release PR from this repository',
  );
  const number = positiveInteger(pr.number, 'PR number');
  const subject = gitText(['show', '-s', '--format=%s', releaseSha]);
  invariant(
    subject === title || subject === title + ' (#' + number + ')',
    'Release commit subject differs from the release PR',
  );
  return { number, headSha: sha(pr.head.sha), branch: pr.head.ref };
}

async function latestChecks(
  api: GitHub,
  pr: Awaited<ReturnType<typeof releasePR>>,
  repoId: number,
) {
  async function latest(workflow: string) {
    const query = new URLSearchParams({
      event: 'pull_request',
      head_sha: pr.headSha,
      per_page: '1',
    });
    const response = await api.get<{ workflow_runs: ReleaseRun[] }>(
      '/actions/workflows/' + workflow + '/runs?' + query,
    );
    const [run] = response.workflow_runs;
    invariant(
      run?.repository.id === repoId &&
        run.repository.full_name === api.repository &&
        run.head_repository.id === repoId &&
        run.head_branch === pr.branch &&
        run.path === '.github/workflows/' + workflow &&
        run.event === 'pull_request' &&
        run.head_sha === pr.headSha &&
        run.status === 'completed' &&
        run.conclusion === 'success',
      'Missing or unsuccessful release PR check: ' + workflow,
    );
    return run;
  }
  const [ci, security, codeql] = await Promise.all([
    latest('ci.yml'),
    latest('security.yml'),
    latest('codeql.yml'),
  ]);
  const prefix = 'Release PR #' + pr.number + ' at ';
  invariant(
    ci.display_title.startsWith(prefix) &&
      security.display_title === ci.display_title &&
      codeql.display_title === ci.display_title,
    'Release checks disagree on the PR or tested merge',
  );
  return {
    ci,
    security,
    codeql,
    testedSha: sha(ci.display_title.slice(prefix.length)),
  };
}

async function requireReview(api: GitHub, requiresApproval: boolean) {
  const environment = await api.get<{
    id: number;
    protection_rules: { type: string; reviewers?: unknown[] }[];
  }>('/environments/Release');
  invariant(
    environment.protection_rules.some(
      (rule) => rule.type === 'required_reviewers' && rule.reviewers?.length,
    ),
    'Configure required reviewers for the Release environment before publishing',
  );
  if (!requiresApproval) return;
  const run = positiveInteger(
    requiredEnvironment('GITHUB_RUN_ID'),
    'workflow run',
  );
  const reviews = await api.get<
    {
      state: string;
      environments: { id: number }[];
    }[]
  >('/actions/runs/' + run + '/approvals');
  invariant(
    reviews.some(
      (review) =>
        review.state === 'approved' &&
        review.environments.some((entry) => entry.id === environment.id),
    ),
    'Missing Release approval for this workflow run',
  );
}

export async function admitRelease(requiresApproval: boolean): Promise<string> {
  const api = new GitHub(undefined, 180_000);
  const repoId = positiveInteger(
    requiredEnvironment('GITHUB_REPOSITORY_ID'),
    'repository ID',
  );
  const releaseSha = sha(requiredEnvironment('GITHUB_SHA'));
  const push = readJson<{ before: string; after: string; forced: boolean }>(
    requiredEnvironment('GITHUB_EVENT_PATH'),
  );
  const baseSha = sha(push.before);
  assertHead(releaseSha);
  invariant(
    requiredEnvironment('GITHUB_EVENT_NAME') === 'push' &&
      requiredEnvironment('GITHUB_REF') === 'refs/heads/main' &&
      !push.forced &&
      push.after === releaseSha &&
      gitText(['show', '-s', '--format=%P', releaseSha]) === baseSha,
    'Expected the single squash commit pushed to main',
  );
  const version = releaseVersion(baseSha, releaseSha);
  const pr = await releasePR(api, releaseSha, repoId, version);
  await requireReview(api, requiresApproval);
  const checks = await latestChecks(api, pr, repoId);
  const source = {
    number: pr.number,
    headSha: pr.headSha,
    baseSha,
    releaseSha,
    testedSha: checks.testedSha,
  };
  writeJson('.reports/release/source.json', { source, checks });
  await validatePublication(api, checks.ci, source);

  const fresh = new GitHub();
  const current = await latestChecks(fresh, pr, repoId);
  for (const key of ['ci', 'security', 'codeql'] as const) {
    invariant(
      current[key].id === checks[key].id &&
        current[key].run_attempt === checks[key].run_attempt,
      'Release PR checks changed during validation',
    );
  }
  const main = await fresh.get<{ content: string }>(
    '/contents/packages/limina/package.json?ref=main',
  );
  const manifest = JSON.parse(
    Buffer.from(main.content, 'base64').toString('utf8'),
  ) as { version: string };
  invariant(manifest.version === version, 'Release superseded on main');
  return 'limina/v' + version;
}
