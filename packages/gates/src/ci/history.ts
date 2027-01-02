import { admitPlan, artifactName, domains } from './contract.ts';
import { actualResult, executionOrigin, latestActual } from './evidence.ts';
import { contractHash, gitText } from './git.ts';
import type { GitHub } from './github.ts';
import { oneArtifact } from './github.ts';
import { hashObject, invariant } from './io.ts';
import type {
  ApiJob,
  ApiRun,
  Checkpoint,
  Domain,
  Plan,
  Receipt,
  RunView,
} from './types.ts';

const COMMIT_QUERY_BATCH_SIZE = 4;

export async function readRunView(api: GitHub, run: ApiRun): Promise<RunView> {
  const firstAttempt = Math.max(1, run.run_attempt - 29);
  const attemptNumbers = Array.from(
    { length: run.run_attempt - firstAttempt + 1 },
    (_, index) => firstAttempt + index,
  );
  const [attemptEntries, artifacts] = await Promise.all([
    Promise.all(
      attemptNumbers.map(
        async (attempt) => [attempt, await api.jobs(run.id, attempt)] as const,
      ),
    ),
    api.artifacts(run.id),
  ]);
  const attempts = new Map<number, ApiJob[]>(attemptEntries);
  const jobs = attempts.get(run.run_attempt)!;
  const planners = jobs.filter((job) => job.name === 'Plan');
  invariant(
    planners.length === 1 && planners[0]!.conclusion === 'success',
    'No completed frozen plan; rerun all jobs',
  );
  const origin = executionOrigin(planners[0]!, attempts);
  const planArtifact = oneArtifact(
    artifacts,
    artifactName('plan', origin.attempt),
  );
  const auditArtifact = oneArtifact(
    artifacts,
    artifactName('audit', run.run_attempt),
  );
  const [rawPlan, audit] = await Promise.all([
    api.jsonArtifact<Plan>(planArtifact, 'plan.json'),
    api.jsonArtifact<Receipt>(auditArtifact, 'audit.json'),
  ]);
  const plan = admitPlan(rawPlan);
  invariant(
    plan.runId === run.id &&
      plan.originAttempt === origin.attempt &&
      plan.repository === run.repository.full_name &&
      plan.repositoryId === run.repository.id &&
      plan.repository === api.repository &&
      plan.event === run.event,
    'CI plan identity mismatch',
  );
  invariant(
    plan.workflowId === run.workflow_id ||
      (plan.workflowId === 0 && plan.mode === 'full'),
    'CI Workflow identity mismatch',
  );
  invariant(
    audit.schema === 1 &&
      audit.runId === run.id &&
      audit.repository === plan.repository &&
      audit.workflowId === run.workflow_id &&
      audit.event === plan.event &&
      audit.ref === plan.ref &&
      audit.viewAttempt === run.run_attempt &&
      audit.planHash === plan.planHash &&
      audit.contractHash === plan.contractHash &&
      audit.targetSha === plan.targetSha &&
      audit.repositoryId === plan.repositoryId,
    'CI audit identity mismatch',
  );
  return { run, plan, jobs, attempts, receipts: audit.jobs, audit };
}

export class History {
  private views = new Map<number, RunView>();
  private contracts = new Map<string, string>();
  readonly api: GitHub;
  readonly plan: Plan;
  constructor(api: GitHub, plan: Plan) {
    this.api = api;
    this.plan = plan;
  }
  eligible(run: ApiRun): boolean {
    return (
      run.repository.id === this.plan.repositoryId &&
      run.repository.full_name === this.plan.repository &&
      run.workflow_id === this.plan.workflowId &&
      run.path === '.github/workflows/ci.yml' &&
      run.event === 'push' &&
      run.head_branch === 'main'
    );
  }
  sameContract(run: ApiRun): boolean {
    if (!this.contracts.has(run.head_sha))
      this.contracts.set(
        run.head_sha,
        contractHash(run.head_sha, this.plan.rollingNode),
      );
    return this.contracts.get(run.head_sha) === this.plan.contractHash;
  }
  async view(run: ApiRun): Promise<RunView> {
    if (this.views.has(run.id)) return this.views.get(run.id)!;
    const view = await readRunView(this.api, run);
    invariant(
      view.plan.targetSha === run.head_sha &&
        view.plan.contractHash === this.plan.contractHash &&
        view.plan.event === 'push' &&
        view.plan.ref === 'refs/heads/main',
      'Historical plan identity mismatch',
    );
    this.views.set(run.id, view);
    return view;
  }
  async resolve(): Promise<{
    checkpoints: Record<Domain, Checkpoint>;
    mustRun: Set<Domain>;
  }> {
    this.api.remaining();
    const base = this.plan.baseHistorySha || this.plan.targetSha;
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const sinceMs = Date.parse(since);
    const ancestry = gitText(['rev-list', '--topo-order', base])
      .split('\n')
      .filter(Boolean);
    const ancestryIndex = new Map(
      ancestry.map((commit, index) => [commit, index]),
    );
    const discovered = (await this.api.runs({ created: '>=' + since })).filter(
      (run) =>
        run.id !== this.plan.runId &&
        this.eligible(run) &&
        ancestryIndex.has(run.head_sha),
    );
    const candidates = new Set(discovered.map((run) => run.head_sha));
    invariant(candidates.size > 0, 'No candidate validation checkpoints');
    const ordered = ancestry.filter((commit) => candidates.has(commit));
    const checkpoints: Partial<Record<Domain, Checkpoint>> = {};
    const mustRun = new Set<Domain>();
    // Close the history from target through the oldest discovered candidate. Every SHA gets an
    // unrestricted query, so a Run created outside the window but recently rerun cannot disappear.
    const oldest = Math.max(
      ...ordered.map((commit) => ancestryIndex.get(commit)!),
    );
    invariant(
      oldest >= 0 && oldest < 1000,
      'Ancestral closure exceeds resolver budget',
    );
    const interval = ancestry.slice(0, oldest + 1);
    const unresolved = new Set<Domain>(domains);
    // Walk newest-to-oldest in bounded batches and stop once every domain has a
    // verified checkpoint; older commits cannot invalidate a newer checkpoint.
    for (
      let offset = 0;
      offset < interval.length && unresolved.size > 0;
      offset += COMMIT_QUERY_BATCH_SIZE
    ) {
      const batch = interval.slice(offset, offset + COMMIT_QUERY_BATCH_SIZE);
      const batchRuns = await Promise.all(
        batch.map((commit) => this.api.runs({ head_sha: commit })),
      );
      for (const [index, commit] of batch.entries()) {
        if (unresolved.size === 0) continue;
        const matching = batchRuns[index]!.filter(
          (run) =>
            run.id !== this.plan.runId &&
            this.eligible(run) &&
            this.sameContract(run),
        );
        for (const run of matching) {
          // A currently executing matching Run may later invalidate a success. Do not guess.
          invariant(
            run.status === 'completed',
            'Concurrent historical validation is incomplete',
          );
        }
        if (matching.length === 0) continue;
        const views = await Promise.all(
          matching.map(async (run) => ({ run, view: await this.view(run) })),
        );
        for (const domain of unresolved) {
          const events = views.flatMap(({ run, view }) => {
            const result = actualResult(view, domain);
            return result ? [{ ...result, run, view }] : [];
          });
          const latest = latestActual(events);
          if (!latest) continue;
          if (latest.status === 'failure') {
            mustRun.add(domain);
            continue;
          }
          const latestMs = Date.parse(latest.at);
          if (latestMs < sinceMs || latestMs > Date.now()) continue;
          const selected = events.filter(
            (entry) =>
              hashObject(entry.executions) === hashObject(latest.executions) &&
              entry.at === latest.at,
          );
          invariant(selected.length === 1, 'Ambiguous checkpoint source');
          const event = selected[0]!;
          checkpoints[domain] = {
            domain,
            successfulSha: commit,
            runId: event.run.id,
            viewAttempt: event.run.run_attempt,
            contractHash: this.plan.contractHash,
            planHash: event.view.plan.planHash,
            executions: latest.executions,
            completedAt: latest.at,
          };
          unresolved.delete(domain);
        }
      }
    }
    for (const domain of domains)
      invariant(checkpoints[domain], 'No valid checkpoint for ' + domain);
    this.api.remaining();
    return { checkpoints: checkpoints as Record<Domain, Checkpoint>, mustRun };
  }
}
