import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { invariant, positiveInteger, requiredEnvironment } from './io.ts';
import type { ApiArtifact, ApiJob, ApiRun } from './types.ts';

class PaginationDriftError extends Error {}

const MAX_CONCURRENT_READS = 8;

/**
Read-only, deadline-bounded access. Never send credentials to artifact redirects.
*/
export class GitHub {
  // The active workflow owns the API namespace. A downloaded plan can
  // confirm that identity, never choose the request destination.
  static forPlan(plan: { repository: string }, budget?: number): GitHub {
    const api = new GitHub(undefined, budget);
    invariant(api.repository === plan.repository, 'Plan repository mismatch');
    return api;
  }
  private records = new Set<number>();
  private cache = new Map<string, unknown>();
  private activeReads = 0;
  private readonly waitingReads: (() => void)[] = [];
  readonly repository: string;
  readonly deadline: number;
  readonly token: string;
  readonly api: string;
  constructor(
    repo = requiredEnvironment('GITHUB_REPOSITORY'),
    budget = 60_000,
  ) {
    invariant(/^[\w.-]+\/[\w.-]+$/.test(repo), 'Invalid repository');
    this.repository = repo;
    this.deadline = Date.now() + budget;
    this.token = requiredEnvironment('GH_TOKEN');
    this.api = process.env.GITHUB_API_URL || 'https://api.github.com';
    invariant(this.api === 'https://api.github.com', 'Unsupported API origin');
  }
  private async collectPages<T>(
    suffix: string,
    key: string,
    maximum: number,
    fetched: string[],
  ): Promise<T[]> {
    const result: T[] = [];
    let expectedCount: number | undefined;
    for (let page = 1; ; page++) {
      const pageSuffix =
        suffix +
        (suffix.includes('?') ? '&' : '?') +
        'per_page=100&page=' +
        page;
      fetched.push(pageSuffix);
      const data = await this.get<Record<string, unknown>>(pageSuffix);
      invariant(
        Number.isSafeInteger(data.total_count) &&
          Number(data.total_count) < maximum,
        'Incomplete API history or pagination limit',
      );
      expectedCount ??= Number(data.total_count);
      if (expectedCount !== data.total_count)
        throw new PaginationDriftError(
          'API pagination changed during traversal',
        );
      const items = data[key];
      invariant(Array.isArray(items), 'Invalid paginated response');
      result.push(...(items as T[]));
      invariant(result.length <= maximum, 'API record budget exceeded');
      if (result.length > expectedCount)
        throw new PaginationDriftError('Overlapping API pages');
      if (result.length === expectedCount) break;
      if (items.length === 0)
        throw new PaginationDriftError('Truncated API page');
    }
    const ids = result.map((item) => (item as { id: unknown }).id);
    if (new Set(ids).size !== ids.length)
      throw new PaginationDriftError('Duplicate API records');
    return result;
  }
  private async withReadSlot<T>(read: () => Promise<T>): Promise<T> {
    if (this.activeReads < MAX_CONCURRENT_READS) this.activeReads++;
    else
      await new Promise<void>((resolve) => {
        this.waitingReads.push(resolve);
      });
    try {
      this.remaining();
      return await read();
    } finally {
      // Hand the slot directly to the next reader, even when this read failed.
      const next = this.waitingReads.shift();
      if (next) next();
      else this.activeReads--;
    }
  }
  private async readArtifact<T>(
    artifact: ApiArtifact,
    filename: 'plan.json' | 'audit.json' | 'receipt.json',
  ): Promise<T> {
    const response = await this.response(
      `/repos/${this.repository}/actions/artifacts/${positiveInteger(artifact.id, 'Artifact ID')}/zip`,
      'manual',
    );
    invariant(response.status === 302, 'Expected artifact redirect');
    const location = response.headers.get('location');
    invariant(
      location && new URL(location).protocol === 'https:',
      'Invalid artifact location',
    );
    const download = await fetch(location, {
      signal: AbortSignal.timeout(this.remaining()),
    });
    invariant(
      download.ok &&
        Number(download.headers.get('content-length') || 0) <= 16 * 1024 * 1024,
      'Artifact download failed or too large',
    );
    const reader = download.body?.getReader();
    invariant(reader, 'Missing artifact body');
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 16 * 1024 * 1024) {
        await reader.cancel();
        throw new Error('Artifact size limit');
      }
      chunks.push(value);
    }
    const directory = mkdtempSync(
      path.join(os.tmpdir(), 'limina-ci-evidence-'),
    );
    try {
      const zip = path.join(directory, 'evidence.zip');
      writeFileSync(zip, Buffer.concat(chunks));
      const entries = execFileSync('unzip', ['-Z1', zip], {
        timeout: this.remaining(),
        maxBuffer: 1024 * 1024,
      })
        .toString('utf8')
        .split('\n')
        .filter(Boolean);
      invariant(
        entries.length === 1 && entries[0] === filename,
        'Unexpected evidence archive inventory',
      );
      const content = execFileSync('unzip', ['-p', zip, filename], {
        timeout: this.remaining(),
        maxBuffer: 16 * 1024 * 1024,
      });
      return JSON.parse(content.toString('utf8')) as T;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  remaining(): number {
    const remaining = this.deadline - Date.now();
    invariant(remaining > 0, 'GitHub evidence budget exhausted');
    return remaining;
  }
  async response(
    endpoint: string,
    redirect: 'follow' | 'manual' = 'follow',
  ): Promise<Response> {
    invariant(
      endpoint.startsWith('/repos/' + this.repository + '/') &&
        !endpoint.includes('..'),
      'Invalid API endpoint',
    );
    const response = await fetch(this.api + endpoint, {
      headers: {
        Authorization: 'Bearer ' + this.token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      redirect,
      signal: AbortSignal.timeout(this.remaining()),
    });
    invariant(
      response.ok || response.status === 302,
      'GitHub read failed: ' + response.status,
    );
    return response;
  }
  async get<T>(suffix: string): Promise<T> {
    this.remaining();
    if (!this.cache.has(suffix))
      this.cache.set(
        suffix,
        await this.withReadSlot(async () => {
          const response = await this.response(
            '/repos/' + this.repository + suffix,
          );
          return response.json();
        }),
      );
    return this.cache.get(suffix) as T;
  }
  async pages<T>(suffix: string, key: string, maximum = 1000): Promise<T[]> {
    const maxAttempts = 5;
    const baseDelayMs = 150;
    for (let attempt = 1; ; attempt++) {
      const fetched: string[] = [];
      try {
        return await this.collectPages<T>(suffix, key, maximum, fetched);
      } catch (error) {
        for (const pageSuffix of fetched) this.cache.delete(pageSuffix);
        if (!(error instanceof PaginationDriftError) || attempt >= maxAttempts)
          throw error;
        const waitMs = baseDelayMs * 2 ** (attempt - 1);
        if (this.remaining() <= waitMs) throw error;
        await delay(waitMs);
      }
    }
  }
  async runs(query: Record<string, string>): Promise<ApiRun[]> {
    const runs = await this.pages<ApiRun>(
      '/actions/workflows/ci.yml/runs?' +
        new URLSearchParams({ event: 'push', branch: 'main', ...query }),
      'workflow_runs',
    );
    for (const run of runs) this.records.add(run.id);
    invariant(this.records.size <= 1000, 'Resolver Run budget exceeded');
    return runs;
  }
  run(id: number): Promise<ApiRun> {
    return this.get('/actions/runs/' + positiveInteger(id, 'Run ID'));
  }
  jobs(id: number, attempt: number): Promise<ApiJob[]> {
    return this.pages(
      `/actions/runs/${positiveInteger(id, 'Run ID')}/attempts/${positiveInteger(attempt, 'attempt')}/jobs`,
      'jobs',
    );
  }
  artifacts(id: number): Promise<ApiArtifact[]> {
    return this.pages(
      `/actions/runs/${positiveInteger(id, 'Run ID')}/artifacts`,
      'artifacts',
      4000,
    );
  }
  async jsonArtifact<T>(
    artifact: ApiArtifact,
    filename: 'plan.json' | 'audit.json' | 'receipt.json',
  ): Promise<T> {
    invariant(!artifact.expired, 'Expired evidence artifact');
    return this.withReadSlot(() => this.readArtifact<T>(artifact, filename));
  }
}
export function oneArtifact(
  artifacts: ApiArtifact[],
  name: string,
): ApiArtifact {
  const matches = artifacts.filter(
    (artifact) => artifact.name === name && !artifact.expired,
  );
  invariant(matches.length === 1, 'Missing or ambiguous artifact: ' + name);
  return matches[0]!;
}
