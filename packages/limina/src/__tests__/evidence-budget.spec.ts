import { spawn } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  compressedEvidencePage,
  expandEvidenceBytes,
} from '../core/analysis-cache/compressed-evidence-page';
import {
  currentEvidenceSpool,
  EvidenceScope,
} from '../core/analysis-cache/evidence-scope';
import { archiveAnalysisDiagnostics } from '../core/build-graph/diagnostic-budget';
import { createNativeSemanticContext } from '../core/typescript-semantic/native-semantic-factory';
import { createWorkspaceSourceBoundary } from '../core/typescript-semantic/workspace-source-boundary';
import { runKnipCli } from '../source-check/knip/cli';
import {
  availableEvidenceMemoryBytes,
  EvidenceBudgetError,
  reserveEvidenceBytes,
} from '../utils/evidence-budget';
import { reserveProcessTree } from '../utils/process-budget';
import { readFixtureSourceCoverage } from './helpers/native-coverage';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

vi.hoisted(() => vi.stubEnv('LIMINA_WORKFLOW', 'active'));

it('refuses writes across outstanding disk leases without losing prior allocations', () => {
  const old = reserveEvidenceBytes('disk', 1024 ** 3 - 7);
  const next = reserveEvidenceBytes('disk', 0);
  try {
    next.resize(7);
    expect(() => next.resize(8)).toThrow(EvidenceBudgetError);
    expect(() => old.resize(1024 ** 3)).toThrow(EvidenceBudgetError);
    old.release();
    old.release();
    next.resize(1024 ** 3);
    expect(() => next.resize(1024 ** 3 + 1)).toThrow(EvidenceBudgetError);
    expect(() => old.resize(1)).toThrow();
  } finally {
    next.release();
    old.release();
  }
});

it('charges live compiler contexts and borrowed pages to the same budget until disposal', async () => {
  const source = 'export const answer = 42;';
  const fixture = await createSemanticRepairFixture({
    'tsconfig.json': JSON.stringify({
      compilerOptions: { noLib: true, types: [] },
      files: ['entry.ts'],
    }),
    'entry.ts': source,
  });
  const usage = channel('limina:evidence-budget');
  let available = 0;
  const observe = (event: unknown) => {
    const value = event as { memoryLimit: number; memory: number };
    available = value.memoryLimit - value.memory;
  };
  usage.subscribe(observe);
  const pages = reserveEvidenceBytes('borrow', 0);
  const initial = available;
  try {
    const file = fixture.path('entry.ts');
    const configPath = fixture.path('tsconfig.json');
    const create = () =>
      createNativeSemanticContext({
        configPath,
        options: fixture.parse().options,
        fileNames: [file],
        workspaceSourceBoundary: createWorkspaceSourceBoundary(
          [file],
          undefined,
          readFixtureSourceCoverage([configPath]),
        ),
      });
    const context = create();
    try {
      expect(context.program.getSourceFile(file)?.text).toBe(source);
      pages.resize(available);
      expect(create).toThrow(EvidenceBudgetError);
    } finally {
      context.dispose();
    }
    const next = create();
    try {
      expect(next.program.getSourceFile(file)?.text).toBe(source);
    } finally {
      next.dispose();
    }
    pages.release();
    expect(available).toBe(initial);
  } finally {
    pages.release();
    usage.unsubscribe(observe);
    await fixture.cleanup();
  }
});

it('reserves output before Knip starts and returns both budgets after a successful retry', async () => {
  const fixture = await createSemanticRepairFixture({
    'package.json': '{"name":"example","private":true,"type":"module"}',
    'entry.ts': 'export {};',
    'dead.ts': 'export const unused = 1;',
    'knip.mjs': `import { writeFileSync } from 'node:fs';
writeFileSync('started', '');
export default {entry: ['entry.ts'], project: ['*.ts']};`,
  });
  const usage = channel('limina:evidence-budget');
  let available = 0;
  let processBytes = 0;
  const observe = (message: unknown) => {
    const value = message as {
      memoryLimit: number;
      memory: number;
      process: number;
    };
    available = value.memoryLimit - value.memory;
    processBytes = value.process;
  };
  usage.subscribe(observe);
  const held = reserveEvidenceBytes('borrow', 0);
  const initial = { available, processBytes };
  const run = () =>
    runKnipCli({
      rootDir: fixture.root,
      configPath: fixture.path('knip.mjs'),
      include: ['files'],
    });
  try {
    held.resize(available);
    await expect(run()).rejects.toThrow(EvidenceBudgetError);
    expect(existsSync(fixture.path('started'))).toBe(false);
    held.release();
    expect(await run()).toContain('dead.ts');
    expect(existsSync(fixture.path('started'))).toBe(true);
    expect({ available, processBytes }).toEqual(initial);
  } finally {
    held.release();
    usage.unsubscribe(observe);
    await fixture.cleanup();
  }
});

it('reads the complete diagnostic array after scope disposal and retries a failed reservation without losing a late error', () => {
  const details = Array.from(
    { length: 1400 },
    (_, index) => `${index}\n${'測\u{D800}'.repeat(100)}`,
  );
  const create = () => ({
    complete: true,
    facts: [],
    diagnostics: [...details],
  });
  const analysis = create();
  const other = create();
  const scope = new EvidenceScope();
  try {
    scope.run(() => {
      archiveAnalysisDiagnostics(analysis);
      archiveAnalysisDiagnostics(other);
    });
  } finally {
    scope.dispose();
  }
  const usage = channel('limina:evidence-budget');
  let available = 0;
  const observe = (event: unknown) => {
    const value = event as { memoryLimit: number; memory: number };
    available = value.memoryLimit - value.memory;
  };
  usage.subscribe(observe);
  const hold = reserveEvidenceBytes('borrow', 0);
  try {
    hold.resize(available);
    const replacement = ['replacement'];
    other.diagnostics = replacement;
    expect(other.diagnostics).toBe(replacement);
    expect(() => analysis.diagnostics).toThrow(EvidenceBudgetError);
  } finally {
    hold.release();
    usage.unsubscribe(observe);
  }
  analysis.complete = false;
  Object.freeze(analysis);
  const messages = analysis.diagnostics;
  messages.push('late projection failure');
  expect({ ...analysis }.diagnostics).toBe(messages);
  expect(messages).toEqual([...details, 'late projection failure']);
  expect(() => {
    analysis.diagnostics = [];
  }).toThrow(TypeError);
});

it('holds archived diagnostics across shared owners and refunds once on replacement, successful read or final disposal', () => {
  const usage = channel('limina:evidence-budget');
  let available = 0;
  const observe = (event: unknown) => {
    const value = event as { memoryLimit: number; memory: number };
    available = value.memoryLimit - value.memory;
  };
  const scope = new EvidenceScope();
  const borrower = scope.run(() => new EvidenceScope(true));
  const details = Array.from({ length: 1024 }, (_, index) => String(index));
  const create = () => {
    const analysis = { complete: true, facts: [], diagnostics: [...details] };
    borrower.run(() => archiveAnalysisDiagnostics(analysis));
    return analysis;
  };
  usage.subscribe(observe);
  const hold = reserveEvidenceBytes('borrow', 0);
  const initial = available;
  try {
    const old = create();
    const afterOld = available;
    expect(afterOld).toBeLessThan(initial);
    const read = create();
    const afterRead = available;
    expect(afterRead).toBeLessThan(afterOld);
    const replace = create();
    scope.dispose();
    expect(available).toBeLessThan(afterRead);
    replace.diagnostics = [];
    expect(available).toBe(afterRead);
    hold.resize(available);
    expect(() => read.diagnostics).toThrow(EvidenceBudgetError);
    hold.release();
    expect(available).toBe(afterRead);
    expect(read.diagnostics).toEqual(details);
    expect(available).toBe(afterOld);
    borrower.dispose();
    expect(available).toBe(initial);
    expect({ ...old }.diagnostics).toEqual(details);
    expect(available).toBe(initial);
  } finally {
    hold.release();
    scope.dispose();
    borrower.dispose();
    usage.unsubscribe(observe);
  }
});

it('refunds archived diagnostics even when spool cleanup fails', () => {
  const scope = new EvidenceScope();
  const spool = scope.run(currentEvidenceSpool);
  if (!spool) throw new Error('Missing active evidence spool.');
  const dispose = vi.spyOn(spool, 'dispose').mockImplementation(() => {
    throw new Error('cleanup failed');
  });
  const usage = channel('limina:evidence-budget');
  let held = 0;
  const observe = (event: unknown) => {
    held += (event as { delta: number }).delta;
  };
  usage.subscribe(observe);
  try {
    const diagnostics = Array.from({ length: 700 }, (_, index) =>
      String(index),
    );
    const analysis = { complete: true, facts: [], diagnostics };
    scope.run(() => archiveAnalysisDiagnostics(analysis));
    expect(held).toBeGreaterThan(0);
    expect(() => scope.dispose()).toThrow('cleanup failed');
    expect(held).toBe(0);
    expect(analysis.diagnostics).toEqual(diagnostics);
    expect(held).toBe(0);
  } finally {
    usage.unsubscribe(observe);
    dispose.mockRestore();
    scope.dispose();
    spool.dispose();
  }
});

it('hashes workspace source boundary identity into a fixed-size digest that changes when membership changes', () => {
  const virtualRoot = path.resolve(process.cwd(), 'virtual-workspace');
  const files = Array.from({ length: 2000 }, (_, index) =>
    path.join(virtualRoot, `pkg-${index % 50}`, 'src', `file-${index}.ts`),
  );
  const first = createWorkspaceSourceBoundary(files);
  const same = createWorkspaceSourceBoundary(files.toReversed());
  const different = createWorkspaceSourceBoundary([
    ...files,
    path.join(virtualRoot, 'pkg-extra', 'src', 'added.ts'),
  ]);
  expect(first.identity).toMatch(
    /^workspace-source-boundary-v3:[0-9a-f]{64}$/u,
  );
  expect(first.identity).toBe(same.identity);
  expect(first.identity).not.toBe(different.identity);
});

it.skipIf(process.platform === 'win32')(
  'samples detached POSIX child process-group RSS via ps without falling back to the unsampled reservation',
  async () => {
    const usage = channel('limina:evidence-budget');
    const observedProcessSizes: number[] = [];
    let latestProcessPool = 0;
    const observe = (event: unknown) => {
      const value = event as { kind: string; bytes: number; process: number };
      if (value.kind !== 'process') return;
      observedProcessSizes.push(value.bytes);
      latestProcessPool = value.process;
    };
    usage.subscribe(observe);
    const budget = reserveProcessTree(undefined);
    expect(budget).toBeDefined();
    const child = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 5000)'],
      {
        detached: true,
        stdio: 'ignore',
      },
    );
    const closed = new Promise<void>((resolve) =>
      child.once('close', () => resolve()),
    );
    try {
      budget!.onChild(child);
      await vi.waitFor(
        () => {
          expect(observedProcessSizes.length).toBeGreaterThanOrEqual(2);
        },
        { interval: 50, timeout: 4000 },
      );
      expect(budget!.signal.aborted).toBe(false);
      // A failed /bin/ps invocation falls back to the 512 MiB unsampled estimate.
      expect(Math.max(...observedProcessSizes)).toBeLessThan(512 * 1024 ** 2);
    } finally {
      budget!.release();
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // Child group already exited.
        }
      }
      await closed;
      usage.unsubscribe(observe);
    }
    expect(latestProcessPool).toBe(0);
  },
);

it('buffers scoped CLI evidence pages in RAM under normal budget and spills cleanly to disk under tight memory pressure', () => {
  const baseline = availableEvidenceMemoryBytes();
  const scope = new EvidenceScope();
  try {
    const page = scope.run(() =>
      compressedEvidencePage({ payload: 'alpha-'.repeat(2048) }),
    );
    // Buffered in RAM: charges evidence-budget 'buffer' pool while scope is live.
    expect(availableEvidenceMemoryBytes()).toBeLessThan(baseline);
    expect(expandEvidenceBytes(page, (raw) => raw.length)).toBe(
      page.expandedLength,
    );
  } finally {
    scope.dispose();
  }
  expect(availableEvidenceMemoryBytes()).toBe(baseline);

  // Under tight memory pressure (only 64 KiB left), spill gracefully to disk without OOM.
  const tightScope = new EvidenceScope();
  const payload = Buffer.alloc(96 * 1024, 7);
  const pressure = reserveEvidenceBytes(
    'buffer',
    availableEvidenceMemoryBytes() - 64 * 1024,
  );
  try {
    const beforeTight = availableEvidenceMemoryBytes();
    const shard = tightScope.run(() =>
      currentEvidenceSpool()!.write(payload, { allowMemoryBuffer: true }),
    );
    // Spilled to disk: did not consume the remaining RAM budget.
    expect(availableEvidenceMemoryBytes()).toBe(beforeTight);
    expect(shard.read().equals(payload)).toBe(true);
  } finally {
    pressure.release();
    tightScope.dispose();
  }
  expect(availableEvidenceMemoryBytes()).toBe(baseline);
});
