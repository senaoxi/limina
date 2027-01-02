import { classification } from './classification.ts';
import {
  admitPlan,
  artifactName,
  domains,
  files,
  jobName,
  maxTestedCommitBytes,
  plannedExecutions,
} from './contract.ts';
import { audit, executionOrigin } from './evidence.ts';
import {
  assertHead,
  contractHash,
  diff,
  git,
  gitText,
  isAncestor,
} from './git.ts';
import { GitHub } from './github.ts';
import { History, readRunView } from './history.ts';
import {
  hashObject,
  invariant,
  message,
  positiveInteger,
  readJson,
  requiredEnvironment,
  sha,
  writeJson,
} from './io.ts';
import type { ApiJob, ApiRun, JobReceipt, Plan, Receipt } from './types.ts';

export async function revalidateUnaffected(plan: Plan): Promise<void> {
  if (domains.every((domain) => plan.domains[domain].mode !== 'unaffected'))
    return;
  const resolved = await new History(GitHub.forPlan(plan), plan).resolve();
  for (const domain of domains) {
    const entry = plan.domains[domain];
    if (entry.mode !== 'unaffected') continue;
    const checkpoint = resolved.checkpoints[domain];
    const proof = entry.proof;
    invariant(
      !resolved.mustRun.has(domain),
      'Later actual failure invalidates unaffected: ' + domain,
    );
    invariant(
      checkpoint.successfulSha === proof.checkpoint.successfulSha &&
        checkpoint.runId === proof.checkpoint.runId &&
        hashObject(checkpoint.executions) ===
          hashObject(proof.checkpoint.executions),
      'Checkpoint evidence changed: ' + domain,
    );
    invariant(
      isAncestor(
        checkpoint.successfulSha,
        plan.baseHistorySha || plan.targetSha,
      ),
      'Checkpoint outside admitted history',
    );
    const actual = diff(checkpoint.successfulSha, plan.targetSha);
    invariant(
      actual.diffDigest === proof.diffDigest &&
        hashObject(actual.paths) === hashObject(proof.paths),
      'Unaffected diff mismatch',
    );
    const raw: Record<string, string> = {};
    for (const [name, paths] of Object.entries(proof.filters)) {
      raw[name] = String(paths.length > 0);
      raw[name + '_count'] = String(paths.length);
      raw[name + '_files'] = JSON.stringify(paths);
    }
    const result = classification(actual.paths, raw);
    invariant(
      result.classificationDigest === proof.classificationDigest &&
        !result.affected.includes(domain) &&
        result.filters.full_control!.length === 0,
      'Invalid unaffected policy proof',
    );
  }
}
export async function currentAudit(plan: Plan): Promise<Receipt> {
  assertHead(plan.targetSha);
  invariant(
    contractHash(plan.targetSha, plan.rollingNode) === plan.contractHash,
    'Current contract mismatch',
  );
  const api = GitHub.forPlan(plan, 180_000);
  const viewAttempt = positiveInteger(
    requiredEnvironment('GITHUB_RUN_ATTEMPT'),
    'Run attempt',
  );
  const run = await api.run(plan.runId);
  invariant(
    run.repository.id === plan.repositoryId &&
      run.repository.full_name === plan.repository &&
      run.path === '.github/workflows/ci.yml' &&
      run.event === plan.event &&
      run.run_attempt === viewAttempt,
    'Current Run does not match plan',
  );
  const workflowId = positiveInteger(run.workflow_id, 'Workflow ID');
  invariant(
    run.workflow_id === workflowId &&
      (plan.workflowId === workflowId ||
        (plan.workflowId === 0 && plan.mode === 'full')),
    'Workflow ID mismatch',
  );
  const attempts = new Map<number, ApiJob[]>();
  for (
    let attempt = Math.max(plan.originAttempt, viewAttempt - 29);
    attempt <= viewAttempt;
    attempt++
  )
    attempts.set(attempt, await api.jobs(run.id, attempt));
  const jobs = attempts.get(viewAttempt)!;
  const planners = jobs.filter((job) => job.name === 'Plan');
  invariant(
    planners.length === 1 && planners[0]!.conclusion === 'success',
    'Planner did not succeed',
  );
  invariant(
    executionOrigin(planners[0]!, attempts).attempt === plan.originAttempt,
    'Frozen Plan source mismatch',
  );
  const artifacts = await api.artifacts(run.id);
  const names = new Set<string>();
  for (const item of plannedExecutions(plan)) {
    const matches = jobs.filter(
      (job) => job.name === jobName(item.job, item.tuple, item.shard),
    );
    if (matches.length !== 1 || matches[0]!.conclusion === 'skipped') continue;
    const origin = executionOrigin(matches[0]!, attempts);
    names.add(
      artifactName(
        'receipt',
        origin.attempt,
        item.job + '-' + item.tuple,
        item.shard,
      ),
    );
  }
  const receipts: JobReceipt[] = [];
  const pending = [...names];
  while (pending.length > 0) {
    const batch = await Promise.allSettled(
      pending.splice(0, 4).map(async (name) => {
        const matches = artifacts.filter(
          (artifact) => artifact.name === name && !artifact.expired,
        );
        invariant(matches.length <= 1, 'Ambiguous execution receipt artifact');
        return matches[0]
          ? api.jsonArtifact<JobReceipt>(matches[0], 'receipt.json')
          : undefined;
      }),
    );
    for (const result of batch) {
      if (result.status === 'rejected') throw result.reason;
      if (result.value !== undefined) receipts.push(result.value);
    }
  }
  const receipt = audit(plan, { jobs, attempts, receipts }, viewAttempt);
  receipt.workflowId = workflowId;
  try {
    await revalidateUnaffected(plan);
  } catch (error) {
    receipt.errors.push(message(error));
    receipt.state = 'failure';
  }
  return receipt;
}
export async function status(): Promise<void> {
  const plan = admitPlan(readJson(files.plan));
  const receipt = await currentAudit(plan);
  writeJson(files.audit, receipt);
  invariant(receipt.state === 'candidate', receipt.errors.join('\n'));
}
export interface PublicationSource {
  number: number;
  headSha: string;
  baseSha: string;
  testedSha: string;
  releaseSha: string;
}
function validateTestedCommit(
  encoded: unknown,
  source: PublicationSource,
): void {
  invariant(
    typeof encoded === 'string' &&
      encoded.length > 0 &&
      encoded.length <= Math.ceil(maxTestedCommitBytes / 3) * 4,
    'Missing or oversized PR merge commit',
  );
  const commit = Buffer.from(encoded, 'base64');
  invariant(
    commit.length <= maxTestedCommitBytes &&
      commit.toString('base64') === encoded,
    'Invalid PR merge commit encoding',
  );
  const tested = git(
    ['hash-object', '-t', 'commit', '--stdin'],
    undefined,
    commit,
  );
  invariant(
    tested.toString('utf8').trim() === source.testedSha,
    'Tested merge SHA mismatch',
  );
  const end = commit.indexOf('\n\n');
  invariant(end > 0, 'Missing PR merge commit headers');
  const headers = commit.toString('utf8', 0, end).split('\n');
  const parents = headers.filter((line) => line.startsWith('parent '));
  invariant(
    parents.length === 2 &&
      parents[0] === 'parent ' + source.baseSha &&
      parents[1] === 'parent ' + source.headSha,
    'Tested merge parents mismatch',
  );
  invariant(
    headers[0] ===
      'tree ' + gitText(['rev-parse', sha(source.releaseSha) + '^{tree}']),
    'Release tree differs from tested merge',
  );
}
export async function validatePublication(
  api: GitHub,
  run: ApiRun,
  source: PublicationSource,
): Promise<void> {
  const view = await readRunView(api, run);
  const { plan, audit: receipt } = view;
  invariant(
    plan.workflowId === positiveInteger(run.workflow_id, 'Workflow ID') &&
      plan.event === 'pull_request' &&
      plan.ref === 'refs/pull/' + source.number + '/merge' &&
      plan.targetSha === source.testedSha &&
      plan.prHeadSha === sha(source.headSha) &&
      plan.baseHistorySha === sha(source.baseSha),
    'Release PR identity mismatch',
  );
  invariant(
    plan.mode === 'full' &&
      receipt.state === 'candidate' &&
      Array.isArray(receipt.errors) &&
      receipt.errors.length === 0,
    'Release requires successful full PR validation',
  );
  const age = Date.now() - Date.parse(receipt.createdAt);
  invariant(age >= 0 && age <= 30 * 86_400_000, 'Release receipt expired');
  const statusJobs = view.jobs.filter((job) => job.name === 'CI Status');
  const statusJob = statusJobs[0];
  invariant(
    statusJobs.length === 1 &&
      statusJob?.run_id === run.id &&
      statusJob.run_attempt === run.run_attempt &&
      statusJob.status === 'completed' &&
      statusJob.conclusion === 'success' &&
      executionOrigin(statusJob, view.attempts).attempt === run.run_attempt,
    'CI Status did not succeed in the selected attempt',
  );
  validateTestedCommit(plan.testedCommit, source);
  invariant(
    contractHash(source.releaseSha, plan.rollingNode) === plan.contractHash,
    'Release contract mismatch',
  );
  const actual = audit(plan, view, run.run_attempt);
  invariant(
    actual.state === 'candidate' &&
      hashObject(actual.domains) === hashObject(receipt.domains),
    'Release execution inventory mismatch',
  );
}
