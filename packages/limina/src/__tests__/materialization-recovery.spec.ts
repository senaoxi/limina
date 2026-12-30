import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  access,
  copyFile,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withMaterializedPlanReadLease } from '../core/build-graph/materialization-read-lease';
import {
  getMaterializationLedgerRelativePath,
  getMaterializationMarkerPath,
  readMaterializationStateSnapshot,
} from '../core/build-graph/materialization-state';
import {
  materializeGeneratedArtifactPlan,
  type MaterializeGeneratedArtifactPlanOptions,
  withGeneratedArtifactReadLease,
} from '../core/build-graph/materializer';
import {
  createLiminaArtifactNamespace,
  type LiminaArtifactNamespace,
  resolveArtifactNamespaceRelativePath,
} from '../domain/artifacts/namespace';
import {
  type ArtifactChange,
  type ArtifactPlan,
  type BuildArtifactScope,
  createBuildArtifactScope,
  createRemoteArtifactPlan,
  createRevisionedArtifactPlan,
} from '../domain/artifacts/plan';
import {
  acquireCrossProcessReadLease,
  acquireCrossProcessWriteLease,
  CrossProcessLeaseTimeoutError,
} from '../utils/mutation/cross-process-lease';
import { createTemporaryDirectory } from './helpers/fixture-files';

const execFileAsync = promisify(execFile);
const TSX_EVAL_ARGUMENTS = [
  '--import',
  'tsx',
  '--input-type=module',
  '--eval',
] as const;
const MANIFEST_BASE = {
  version: 3,
  generatedBy: 'limina',
  checkers: {},
  knip: { diagnostics: [], packages: [] },
  dependencyEdges: [],
};

const cleanupPaths = new Set<string>();

afterEach(async () => {
  await Promise.all(
    [...cleanupPaths].map((targetPath) =>
      rm(targetPath, { force: true, recursive: true }),
    ),
  );
  cleanupPaths.clear();
});

function resolveModuleUrl(relativePath: string): string {
  return new URL(relativePath, import.meta.url).href;
}

function manifestContent(ownedArtifacts: string[]): string {
  return `${JSON.stringify({ ...MANIFEST_BASE, ownedArtifacts }, null, 2)}\n`;
}

function createMaterializerChildScript(body: string): string {
  const materializerModule = resolveModuleUrl(
    '../core/build-graph/materializer.ts',
  );
  const namespaceModule = resolveModuleUrl('../domain/artifacts/namespace.ts');
  const planModule = resolveModuleUrl('../domain/artifacts/plan.ts');
  const stateModule = resolveModuleUrl(
    '../core/build-graph/materialization-state.ts',
  );
  return `
    const { materializeGeneratedArtifactPlan } = await import(${JSON.stringify(materializerModule)});
    const {
      createLiminaArtifactNamespace,
      resolveArtifactNamespaceRelativePath,
    } = await import(${JSON.stringify(namespaceModule)});
    const { createRevisionedArtifactPlan } = await import(${JSON.stringify(planModule)});
    const { readMaterializationStateSnapshot } = await import(${JSON.stringify(stateModule)});
    const namespace = createLiminaArtifactNamespace({
      generation: Number(process.env.GENERATION ?? '0'),
      rootDir: process.env.ROOT_DIR,
    });
    const manifestContent = (ownedArtifacts) =>
      JSON.stringify({ ...${JSON.stringify(MANIFEST_BASE)}, ownedArtifacts }, null, 2) + '\\n';
    const createPlan = async (artifacts) => {
      const base = await readMaterializationStateSnapshot(namespace);
      const ownedArtifacts = [...Object.keys(artifacts), 'manifest.json'].sort((left, right) => Number(String(left) > String(right)) - Number(String(left) < String(right)));
      const changes = [
        ...Object.entries(artifacts).map(([relativePath, content]) => ({
          artifact: {
            content,
            kind: 'generated-config',
            origin: { domain: 'child-test' },
            path: resolveArtifactNamespaceRelativePath(namespace, relativePath),
          },
          status: 'update',
        })),
        {
          artifact: {
            content: manifestContent(ownedArtifacts),
            kind: 'generated-manifest',
            origin: { domain: 'child-test' },
            path: resolveArtifactNamespaceRelativePath(namespace, 'manifest.json'),
          },
          status: 'update',
        },
      ];
      return createRevisionedArtifactPlan(namespace, changes, {
        baseOwnedPaths: base.ownedPaths.map((relativePath) =>
          resolveArtifactNamespaceRelativePath(namespace, relativePath)
        ),
        baseRevision: base.revision,
        ownedPaths: ownedArtifacts.map((relativePath) =>
          resolveArtifactNamespaceRelativePath(namespace, relativePath)
        ),
      });
    };
    ${body}
  `;
}

const pauseWriter = `
  const release = new Promise(resolve => process.once('message', resolve));
  process.send('ready');
  await release;
`;

function createReplanChildScript(
  artifacts: Readonly<Record<string, string>>,
  options?: { signalReady?: boolean },
): string {
  const readyStatement = options?.signalReady ? "process.send('ready');" : '';
  return createMaterializerChildScript(`
    const artifacts = ${JSON.stringify(artifacts)};
    const optimistic = await createPlan(artifacts);
    ${readyStatement}
    let replans = 0;
    await materializeGeneratedArtifactPlan(namespace, optimistic, {
      replan: async () => {
        replans += 1;
        return { namespace, plan: await createPlan(artifacts) };
      },
    });
    console.log(JSON.stringify({ replans }));
  `);
}

interface ChildResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  stdout: string;
}

async function startWriter(
  script: string,
  environment: Record<string, string>,
) {
  const child = spawn(process.execPath, [...TSX_EVAL_ARGUMENTS, script], {
    cwd: process.cwd(),
    env: { ...process.env, ...environment },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const result = collectChildResult(child);
  try {
    const first = await Promise.race([once(child, 'message'), result]);
    if ('code' in first) {
      throw new Error(
        `Writer exited before readiness (code=${first.code}, signal=${first.signal})\n${first.stderr}\n${first.stdout}`,
      );
    }
    expect(first[0]).toBe('ready');
    return { child, result };
  } catch (error) {
    child.kill('SIGKILL');
    await result;
    throw error;
  }
}

function runTsxEval(script: string, environment: Record<string, string>) {
  return execFileAsync(process.execPath, [...TSX_EVAL_ARGUMENTS, script], {
    cwd: process.cwd(),
    env: { ...process.env, ...environment },
  });
}

function collectChildResult(child: ChildProcess): Promise<ChildResult> {
  let stderr = '';
  let stdout = '';
  child.once('error', (error) => {
    stderr += error.message;
  });
  child.stderr?.on('data', (chunk: Buffer | string) => {
    stderr += chunk.toString();
  });
  child.stdout?.on('data', (chunk: Buffer | string) => {
    stdout += chunk.toString();
  });
  return new Promise((resolve) => {
    child.once('close', (code, signal) =>
      resolve({ code, signal, stderr, stdout }),
    );
  });
}

function expectChildSuccess(result: ChildResult) {
  const diagnostics = [result.stderr, result.stdout]
    .filter((output) => output.length > 0)
    .join('\n');
  expect(
    result.code,
    diagnostics.length > 0
      ? `Child process output:\n${diagnostics}`
      : 'Child process exited without diagnostics',
  ).toBe(0);
}

async function createArtifactSetPlan(
  namespace: LiminaArtifactNamespace,
  artifacts: Readonly<Record<string, string>>,
  scope?: BuildArtifactScope,
): Promise<ArtifactPlan> {
  const base = await readMaterializationStateSnapshot(namespace, scope);
  const ledger = scope
    ? getMaterializationLedgerRelativePath(scope)
    : 'manifest.json';
  const ownedArtifacts = [...Object.keys(artifacts), ledger].sort(
    (left, right) => Number(left > right) - Number(left < right),
  );
  const changes: ArtifactChange[] = [
    ...Object.entries(artifacts).map(
      ([relativePath, content]): ArtifactChange => ({
        artifact: {
          content,
          kind: 'generated-config',
          origin: { domain: 'test' },
          path: resolveArtifactNamespaceRelativePath(namespace, relativePath),
        },
        status: 'update',
      }),
    ),
    {
      artifact: {
        content: manifestContent(ownedArtifacts),
        kind: 'generated-manifest',
        origin: { domain: 'test' },
        path: resolveArtifactNamespaceRelativePath(namespace, ledger),
      },
      status: 'update',
    },
  ];
  return createRevisionedArtifactPlan(namespace, changes, {
    baseOwnedPaths: base.ownedPaths.map((relativePath) =>
      resolveArtifactNamespaceRelativePath(namespace, relativePath),
    ),
    baseRevision: base.revision,
    ownedPaths: ownedArtifacts.map((relativePath) =>
      resolveArtifactNamespaceRelativePath(namespace, relativePath),
    ),
    scope,
  });
}

function buildTarget(
  namespace: LiminaArtifactNamespace,
  sourceConfigPath: string,
) {
  const scope = createBuildArtifactScope({
    checkerName: 'tsc',
    rootDir: namespace.configRootDir,
    sourceConfigPath,
  });
  const relative = (file: string) => `${scope.directory}/${file}`;
  return {
    scope,
    relative,
    ledger: resolveArtifactNamespaceRelativePath(
      namespace,
      getMaterializationLedgerRelativePath(scope),
    ),
    marker: getMaterializationMarkerPath(namespace, scope),
    plan: (file: string) =>
      createArtifactSetPlan(namespace, { [relative(file)]: file }, scope),
  };
}

async function createFixture() {
  const rootDirectory = await createTemporaryDirectory(
    'limina-materialization-recovery-',
  );
  cleanupPaths.add(rootDirectory);
  await writeFile(
    path.join(rootDirectory, 'package.json'),
    '{"name":"fixture","private":true}\n',
  );
  const namespace = createLiminaArtifactNamespace({
    generation: 0,
    rootDir: rootDirectory,
  });
  const markerPath = getMaterializationMarkerPath(namespace);
  return {
    artifactPath: (relativePath: string) =>
      path.join(namespace.rootDir, relativePath),
    artifactPlan: (artifacts: Readonly<Record<string, string>>) =>
      createArtifactSetPlan(namespace, artifacts),
    completePlan: (content: string) =>
      createArtifactSetPlan(namespace, { 'generated.json': content }),
    markerPath,
    materialize: (
      plan: ArtifactPlan,
      options?: MaterializeGeneratedArtifactPlanOptions,
    ) => materializeGeneratedArtifactPlan(namespace, plan, options),
    namespace,
    readArtifact: (relativePath: string) =>
      readFile(path.join(namespace.rootDir, relativePath), 'utf8'),
    readLease: () =>
      withGeneratedArtifactReadLease(namespace, async () => true),
    rootDir: rootDirectory,
  };
}

async function expectMissingPath(filePath: string) {
  await expect(access(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
}

async function expectMissingMarker(markerPath: string) {
  await expect(readFile(markerPath, 'utf8')).rejects.toMatchObject({
    code: 'ENOENT',
  });
}

describe('generated artifact materialization recovery', () => {
  it('recovers an interrupted build target without retiring the workspace graph or another target', async () => {
    const fixture = await createFixture();
    const { namespace } = fixture;
    const a = buildTarget(namespace, 'tsconfig.json');
    const b = buildTarget(namespace, 'tsconfig.lib.json');
    const readPlan = (plan: ArtifactPlan, file: string) =>
      withMaterializedPlanReadLease(namespace, plan, () =>
        fixture.readArtifact(file),
      );
    const full = await fixture.completePlan('full');
    await fixture.materialize(full);
    const first = await a.plan('old.json');
    await fixture.materialize(first);
    const second = await b.plan('other.json');
    await fixture.materialize(second);
    const partial = await a.plan('partial.json');
    await expect(
      fixture.materialize(partial, {
        beforeMutation(change) {
          if (change.status === 'delete')
            throw new Error('interrupted cleanup');
        },
      }),
    ).rejects.toThrow('interrupted cleanup');

    await expect(readPlan(first, a.relative('old.json'))).rejects.toThrow(
      'writer must recover',
    );
    await expect(readPlan(second, b.relative('other.json'))).resolves.toBe(
      'other.json',
    );
    await expect(readPlan(full, 'generated.json')).resolves.toBe('full');
    await expect(
      fixture.materialize(partial, {
        replan: async () => ({ namespace, plan: await b.plan('wrong.json') }),
      }),
    ).rejects.toThrow('ownership scope');
    const { plan: recovered } = await fixture.materialize(partial, {
      replan: async () => ({ namespace, plan: await a.plan('current.json') }),
    });
    await fixture.materialize(await fixture.completePlan('new full'));
    await expect(readPlan(recovered, a.relative('current.json'))).resolves.toBe(
      'current.json',
    );
    await expect(readPlan(first, a.relative('old.json'))).rejects.toThrow(
      'revision changed',
    );
    await expect(readPlan(second, b.relative('other.json'))).resolves.toBe(
      'other.json',
    );
    for (const file of ['old.json', 'partial.json']) {
      await expectMissingPath(fixture.artifactPath(a.relative(file)));
    }
    await expectMissingMarker(a.marker);
  });

  it('rejects foreign paths in build ledgers and recovery markers before deleting anything', async () => {
    const fixture = await createFixture();
    const { namespace } = fixture;
    const a = buildTarget(namespace, 'a/tsconfig.json');
    const b = buildTarget(namespace, 'b/tsconfig.json');
    const first = await a.plan('a.json');
    await fixture.materialize(first);
    await expect(
      fixture.materialize(await b.plan('b.json'), {
        removeMarker: async () => {
          throw new Error('crash before cleanup');
        },
      }),
    ).rejects.toThrow('crash before cleanup');
    await copyFile(b.ledger, a.ledger);
    await expect(a.plan('replacement.json')).rejects.toThrow('ownership scope');
    await copyFile(b.marker, a.marker);
    await expect(fixture.materialize(first)).rejects.toThrow(
      'recovery marker is corrupt',
    );
    await expect(fixture.readArtifact(a.relative('a.json'))).resolves.toBe(
      'a.json',
    );
    await expect(fixture.readArtifact(b.relative('b.json'))).resolves.toBe(
      'b.json',
    );
  });

  it('requires genuine target ownership on both local and remote plans and keeps one workspace lease', async () => {
    const fixture = await createFixture();
    const { namespace } = fixture;
    const a = buildTarget(namespace, 'a/tsconfig.json');
    const plan = await a.plan('config.json');
    const options = {
      baseOwnedPaths: [],
      baseRevision: plan.baseRevision,
      desiredRevision: plan.desiredRevision,
      ownedPaths: plan.ownedPaths.map(fixture.artifactPath),
    };
    expect(() => createRemoteArtifactPlan(namespace, options)).toThrow(
      'ownership scope',
    );
    expect(() =>
      getMaterializationLedgerRelativePath({
        ...a.scope,
        directory: '..',
      }),
    ).toThrow('Unauthenticated');
    expect(() =>
      createRemoteArtifactPlan(namespace, {
        ...options,
        scope: { ...a.scope },
      }),
    ).toThrow('Unauthenticated');
    for (const target of [fixture.artifactPath('manifest.json'), a.marker]) {
      expect(() =>
        createRevisionedArtifactPlan(
          namespace,
          [{ status: 'delete', path: target }],
          { ...options, scope: a.scope },
        ),
      ).toThrow('ownership scope');
    }
    await fixture.materialize(plan);
    const remote = createRemoteArtifactPlan(namespace, {
      ...options,
      scope: a.scope,
    });
    const full = await fixture.completePlan('workspace');
    await expect(
      withMaterializedPlanReadLease(namespace, remote, () =>
        fixture.materialize(full, { lease: { timeoutMs: 25 } }),
      ),
    ).rejects.toBeInstanceOf(CrossProcessLeaseTimeoutError);
    await fixture.materialize(full);
    await expect(fixture.readArtifact(a.relative('config.json'))).resolves.toBe(
      'config.json',
    );
  });

  it('publishes the marker before mutation, fails readers closed, and fully rematerializes on the next writer', async () => {
    const fixture = await createFixture();
    const firstPlan = await fixture.completePlan('first\n');

    await expect(
      fixture.materialize(firstPlan, {
        async beforeMutation() {
          await expect(readFile(fixture.markerPath, 'utf8')).resolves.toContain(
            '"version": 1',
          );
          throw new Error('simulated writer crash');
        },
      }),
    ).rejects.toThrow('simulated writer crash');

    await expect(fixture.readLease()).rejects.toThrow('writer must recover');

    let replans = 0;
    const optimistic = await fixture.completePlan('stale optimistic\n');
    await fixture.materialize(optimistic, {
      replan: async () => {
        replans += 1;
        return {
          namespace: fixture.namespace,
          plan: await fixture.completePlan('recovered\n'),
        };
      },
    });

    expect(replans).toBe(1);
    await expect(fixture.readArtifact('generated.json')).resolves.toBe(
      'recovered\n',
    );
    await expectMissingMarker(fixture.markerPath);
  });

  it('replans at most once under the writer lease and fails before mutation on a second drift', async () => {
    const fixture = await createFixture();
    const optimistic = await fixture.completePlan('optimistic\n');
    await mkdir(fixture.namespace.rootDir, { recursive: true });
    await writeFile(fixture.artifactPath('current.json'), 'current\n');
    await writeFile(
      fixture.artifactPath('manifest.json'),
      manifestContent(['current.json', 'manifest.json']),
    );
    const replan = vi.fn(async () => {
      const fresh = await fixture.completePlan('fresh\n');
      await writeFile(fixture.artifactPath('current.json'), 'drifted again\n');
      return { namespace: fixture.namespace, plan: fresh };
    });

    await expect(fixture.materialize(optimistic, { replan })).rejects.toThrow(
      'single allowed replan',
    );
    expect(replan).toHaveBeenCalledTimes(1);
    await expectMissingMarker(fixture.markerPath);
  });

  it('expands the recovery ownership universe and removes crash-only and obsolete files', async () => {
    const fixture = await createFixture();
    await fixture.materialize(
      await fixture.artifactPlan({ 'obsolete.json': 'obsolete\n' }),
    );
    let mutationCount = 0;
    await expect(
      fixture.materialize(
        await fixture.artifactPlan({ 'crash-only.json': 'crash\n' }),
        {
          beforeMutation() {
            mutationCount += 1;
            if (mutationCount === 2) throw new Error('crash after write');
          },
        },
      ),
    ).rejects.toThrow('crash after write');

    const optimistic = await fixture.artifactPlan({ 'stale.json': 'stale\n' });
    await fixture.materialize(optimistic, {
      replan: async () => ({
        namespace: fixture.namespace,
        plan: await fixture.artifactPlan({ 'fresh.json': 'fresh\n' }),
      }),
    });

    await expect(fixture.readArtifact('fresh.json')).resolves.toBe('fresh\n');
    for (const removed of ['crash-only.json', 'obsolete.json', 'stale.json']) {
      await expectMissingPath(fixture.artifactPath(removed));
    }
  });

  it('fails closed for a corrupt marker and treats marker cleanup failure as materialization failure', async () => {
    const fixture = await createFixture();
    await mkdir(path.dirname(fixture.markerPath), { recursive: true });
    await writeFile(fixture.markerPath, '{broken\n');
    const plan = await fixture.completePlan('content\n');

    await expect(fixture.readLease()).rejects.toThrow(
      'recovery marker is corrupt',
    );
    await expect(fixture.materialize(plan)).rejects.toThrow(
      'recovery marker is corrupt',
    );

    await rm(fixture.markerPath);
    await expect(
      fixture.materialize(plan, {
        removeMarker: async () => {
          throw new Error('marker cleanup failed');
        },
      }),
    ).rejects.toThrow('marker cleanup failed');
    await expect(readFile(fixture.markerPath, 'utf8')).resolves.toContain(
      '"version": 1',
    );
  });

  it('uses one canonical lease for lexical root aliases and gives writers priority over new readers', async () => {
    const fixture = await createFixture();
    const aliasRoot = `${fixture.rootDir}-alias`;
    cleanupPaths.add(aliasRoot);
    await symlink(
      fixture.rootDir,
      aliasRoot,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const aliasNamespace = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: aliasRoot,
    });
    const writer = await acquireCrossProcessWriteLease(
      fixture.namespace.canonicalRootDir,
    );
    try {
      expect(aliasNamespace.canonicalRootDir).toBe(
        fixture.namespace.canonicalRootDir,
      );
      await expect(
        acquireCrossProcessReadLease(aliasNamespace.canonicalRootDir, {
          timeoutMs: 25,
        }),
      ).rejects.toThrow('generated-artifact read lease');
    } finally {
      await writer.release();
    }
  });

  it('releases a published writer holder when existing readers outlive the bounded wait', async () => {
    const fixture = await createFixture();
    const reader = await acquireCrossProcessReadLease(
      fixture.namespace.canonicalRootDir,
    );
    try {
      await expect(
        acquireCrossProcessWriteLease(fixture.namespace.canonicalRootDir, {
          timeoutMs: 25,
        }),
      ).rejects.toThrow('readers to exit');
    } finally {
      await reader.release();
    }
    const writer = await acquireCrossProcessWriteLease(
      fixture.namespace.canonicalRootDir,
      { timeoutMs: 100 },
    );
    await writer.release();
  });

  it.each([
    { contender: 'reader', holder: 'writer', jumpMs: 60_000 },
    { contender: 'writer', holder: 'writer', jumpMs: -60_000 },
    { contender: 'writer', holder: 'reader', jumpMs: -60_000 },
  ] as const)(
    'keeps the $contender deadline while a $holder holds the lease and the wall clock jumps $jumpMs ms',
    async ({ contender, holder, jumpMs }) => {
      const fixture = await createFixture();
      const acquire = {
        reader: acquireCrossProcessReadLease,
        writer: acquireCrossProcessWriteLease,
      };
      const blocker = await acquire[holder](fixture.namespace.canonicalRootDir);
      const originalNow = Date.now;
      const startedAt = performance.now();
      const timeoutMs = 200;
      const clock = vi
        .spyOn(Date, 'now')
        .mockImplementation(
          () =>
            originalNow() + (performance.now() - startedAt >= 25 ? jumpMs : 0),
        );
      let releasePromise: Promise<void> | undefined;
      const releaseBlocker = () => (releasePromise ??= blocker.release());
      const fallbackRelease = setTimeout(() => {
        releasePromise ??= blocker.release();
      }, 1000);
      try {
        let error: unknown;
        try {
          const lease = await acquire[contender](
            fixture.namespace.canonicalRootDir,
            { timeoutMs },
          );
          await lease.release();
        } catch (error_) {
          error = error_;
        }
        expect(performance.now() - startedAt).toBeGreaterThanOrEqual(timeoutMs);
        expect(error).toBeInstanceOf(CrossProcessLeaseTimeoutError);
        expect(error).toHaveProperty(
          'message',
          expect.stringContaining('200 ms'),
        );
        if (holder === 'reader') {
          const reader = await acquireCrossProcessReadLease(
            fixture.namespace.canonicalRootDir,
            { timeoutMs },
          );
          await reader.release();
        }
      } finally {
        clock.mockRestore();
        clearTimeout(fallbackRelease);
        await releaseBlocker();
      }
    },
  );

  it('coordinates independent Node processes through the canonical lease', async () => {
    const fixture = await createFixture();
    const leaseModule = resolveModuleUrl(
      '../utils/mutation/cross-process-lease.ts',
    );
    const writerScript = `
      const { acquireCrossProcessWriteLease } = await import(${JSON.stringify(leaseModule)});
      const lease = await acquireCrossProcessWriteLease(process.env.LEASE_ROOT);
      ${pauseWriter}
      await lease.release();
    `;
    const readerScript = `
      const { acquireCrossProcessReadLease } = await import(${JSON.stringify(leaseModule)});
      try {
        const lease = await acquireCrossProcessReadLease(process.env.LEASE_ROOT, { timeoutMs: 75 });
        await lease.release();
        console.log('unexpected-acquire');
      } catch (error) {
        console.log(error.name);
      }
    `;
    const writer = await startWriter(writerScript, {
      LEASE_ROOT: fixture.namespace.canonicalRootDir,
    });
    try {
      const reader = await runTsxEval(readerScript, {
        LEASE_ROOT: fixture.namespace.canonicalRootDir,
      });
      expect(reader.stdout).toContain('CrossProcessLeaseTimeoutError');
    } finally {
      writer.child.send('release');
      expectChildSuccess(await writer.result);
    }
  });

  it('replans a different desired tree in a second independent materializer', async () => {
    const fixture = await createFixture();
    const writerScript = createMaterializerChildScript(`
      const plan = await createPlan({ 'a-only.json': 'writer-a\\n' });
      let paused = false;
      await materializeGeneratedArtifactPlan(namespace, plan, {
        async beforeMutation() {
          if (paused) return;
          paused = true;
          ${pauseWriter}
        },
      });
    `);
    const contenderScript = createReplanChildScript(
      { 'b-only.json': 'writer-b\n' },
      { signalReady: true },
    );
    const writer = await startWriter(writerScript, {
      GENERATION: '1',
      ROOT_DIR: fixture.rootDir,
    });
    let contender: Awaited<ReturnType<typeof startWriter>> | undefined;
    try {
      contender = await startWriter(contenderScript, {
        GENERATION: '2',
        ROOT_DIR: fixture.rootDir,
      });
      writer.child.send('release');

      expectChildSuccess(await writer.result);
      const second = await contender.result;
      expectChildSuccess(second);
      expect(JSON.parse(second.stdout)).toEqual({ replans: 1 });
      await expect(fixture.readArtifact('b-only.json')).resolves.toBe(
        'writer-b\n',
      );
      await expectMissingPath(fixture.artifactPath('a-only.json'));
      await expect(fixture.readArtifact('manifest.json')).resolves.toContain(
        'b-only.json',
      );
    } finally {
      writer.child.kill('SIGKILL');
      contender?.child.kill('SIGKILL');
      await Promise.all([writer.result, contender?.result]);
    }
  });

  it('lets a fresh independent writer recover after a materializer process is killed', async () => {
    const fixture = await createFixture();
    await fixture.materialize(
      await fixture.artifactPlan({ 'obsolete.json': 'obsolete\n' }),
    );
    const crashScript = createMaterializerChildScript(`
      const plan = await createPlan({ 'crash-only.json': 'crash\\n' });
      let mutations = 0;
      await materializeGeneratedArtifactPlan(namespace, plan, {
        async beforeMutation() {
          mutations += 1;
          if (mutations !== 2) return;
          ${pauseWriter}
        },
      });
    `);
    const recoveryScript = createReplanChildScript({ 'fresh.json': 'fresh\n' });
    const crashed = await startWriter(crashScript, {
      GENERATION: '3',
      ROOT_DIR: fixture.rootDir,
    });

    try {
      expect(crashed.child.kill('SIGKILL')).toBe(true);
      await expect(crashed.result).resolves.not.toMatchObject({ code: 0 });
      await expect(
        access(fixture.artifactPath('crash-only.json')),
      ).resolves.toBeUndefined();
      await expect(access(fixture.markerPath)).resolves.toBeUndefined();

      const recovered = await runTsxEval(recoveryScript, {
        GENERATION: '4',
        ROOT_DIR: fixture.rootDir,
      });
      expect(JSON.parse(recovered.stdout)).toEqual({ replans: 1 });
      await expect(fixture.readArtifact('fresh.json')).resolves.toBe('fresh\n');
      for (const removed of ['crash-only.json', 'obsolete.json']) {
        await expectMissingPath(fixture.artifactPath(removed));
      }
      await expectMissingPath(fixture.markerPath);
      await expect(fixture.readLease()).resolves.toBe(true);
    } finally {
      crashed.child.kill('SIGKILL');
      await crashed.result;
    }
  });
});
