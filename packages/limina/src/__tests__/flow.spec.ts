import headless from '@xterm/headless';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import path from 'pathe';
import { describe, expect, it, vi } from 'vitest';
import {
  createLiminaCheckFlowReporter,
  LiminaFlowReporter,
  type LiminaFlowReporterOptions,
} from '../flow';
import { resolveRendererEntryForTesting } from '../flow/process-renderer';
import { ANSI_ESCAPE } from './helpers/terminal';

const CURSOR_UP_PATTERN = new RegExp(String.raw`${ANSI_ESCAPE}\[(\d+)A`, 'gu');
const FLOW_MODULE_URL = new URL('../flow.ts', import.meta.url).href;
const CLI_FLOW_MODULE_URL = new URL('../cli/flow.ts', import.meta.url).href;
const requireFromTest = createRequire(import.meta.url);
const green = (message: string): string => `\u{1B}[32m${message}\u{1B}[0m`;
const red = (message: string): string => `\u{1B}[31m${message}\u{1B}[0m`;
const yellow = (message: string): string => `\u{1B}[33m${message}\u{1B}[0m`;
const spinner = '⠋';

type StageChild = readonly [name: string, elapsedTimeMs: number];
type StagedCheckStep = readonly [
  name: string,
  elapsedTimeMs: number,
  children?: readonly StageChild[],
];

const NOOP = () => {};
const NOOP_CLACK: NonNullable<LiminaFlowReporterOptions['clack']> = {
  intro: NOOP,
  log: { error: NOOP, info: NOOP, step: NOOP, success: NOOP, warn: NOOP },
  outro: NOOP,
};

const SHORT_STAGED_CHECK: readonly StagedCheckStep[] = [
  ['graph check', 3870, [['source graph routes', 489]]],
  ['source check', 8840],
];

const FULL_CHECK_TREE_SCRIPT = `
  flow.intro('limina check');
  const root = flow.tree('default check');
  const [graph, source, proof, checkerBuild, checkerTypecheck] = root.children([
    'graph check', 'source check', 'proof check', 'checker build', 'checker typecheck',
  ]);
  const [routes, references, completeness] = graph.children([
    'source graph routes', 'project references', 'reference completeness',
  ]);
  const [projectRoutes, checkerCoverage] = proof.children([
    'project routes and configs', 'checker coverage targets',
  ]);
  const [typescriptEntry, vueEntry] = checkerBuild.children([
    'typescript checker entry', 'vue checker entry',
  ]);
  const [secondClassEntries] = checkerTypecheck.children(['framework checker entries']);

  root.start();
  graph.start();
  routes.start();
  await new Promise((resolve) => setTimeout(resolve, 100));
  routes.fail(undefined, { elapsedTimeMs: 30 });
  references.pass(undefined, { elapsedTimeMs: 12 });
  completeness.pass(undefined, { elapsedTimeMs: 0 });
  graph.fail(undefined, { elapsedTimeMs: 200 });
  source.start();
  source.fail(undefined, { elapsedTimeMs: 300 });
  proof.start();
  projectRoutes.pass(undefined, { elapsedTimeMs: 36 });
  checkerCoverage.pass(undefined, { elapsedTimeMs: 0 });
  proof.pass(undefined, { elapsedTimeMs: 400 });
  checkerBuild.start();
  typescriptEntry.pass(undefined, { elapsedTimeMs: 427 });
  vueEntry.pass(undefined, { elapsedTimeMs: 427 });
  checkerBuild.pass(undefined, { elapsedTimeMs: 500 });
  checkerTypecheck.start();
  secondClassEntries.pass(undefined, { elapsedTimeMs: 0 });
  checkerTypecheck.pass(undefined, { elapsedTimeMs: 1 });
  root.fail(undefined, { elapsedTimeMs: 900 });
  flow.outro('limina check failed');
  await flow.close();
`;

function createBufferedReporter(
  kind: 'check' | 'flow',
  options: LiminaFlowReporterOptions = {},
): { chunks: string[]; flow: LiminaFlowReporter } {
  const chunks: string[] = [];
  const reporterOptions: LiminaFlowReporterOptions = {
    output: {
      write: (message) => {
        chunks.push(message);
      },
    },
    ...options,
  };
  return {
    chunks,
    flow:
      kind === 'check'
        ? createLiminaCheckFlowReporter(reporterOptions)
        : new LiminaFlowReporter(reporterOptions),
  };
}

const createBufferedFlow = (options: { forceTty?: boolean } = {}) =>
  createBufferedReporter('flow', {
    env: { CI: 'true' },
    forceTty: options.forceTty ?? false,
    stdout: { isTTY: false },
  });

const createTtyReporter = (
  kind: 'check' | 'flow',
  options: LiminaFlowReporterOptions = {},
) =>
  createBufferedReporter(kind, {
    env: {},
    forceTty: true,
    stdout: { columns: 80, isTTY: true },
    ...options,
  });

const createInlineReporter = (
  kind: 'check' | 'flow',
  stdout: NonNullable<LiminaFlowReporterOptions['stdout']>,
) =>
  createTtyReporter(kind, {
    clack: NOOP_CLACK,
    renderer: 'inline',
    stdout,
  });

function runStagedCheckFlow(
  flow: LiminaFlowReporter,
  stages: readonly StagedCheckStep[],
  totalElapsedMs: number,
): void {
  flow.intro('limina check');
  const defaultCheck = flow.start('default check');
  for (const [name, elapsedTimeMs, children = []] of stages) {
    const stageTask = flow.start(name, { depth: 1 });
    for (const [childName, childElapsedMs] of children) {
      const childTask = flow.start(childName, { depth: 2 });
      childTask.pass(childName, { depth: 2, elapsedTimeMs: childElapsedMs });
    }
    stageTask.pass(name, { depth: 1, elapsedTimeMs });
  }
  defaultCheck.pass('default check', { elapsedTimeMs: totalElapsedMs });
  flow.outro('limina check passed');
}

function buildStdoutOverridesScript(
  properties: Record<string, boolean | number>,
): string {
  return Object.entries(properties)
    .map(
      ([key, value]) =>
        `Object.defineProperty(process.stdout, ${JSON.stringify(key)}, { configurable: true, value: ${JSON.stringify(value)} });`,
    )
    .join('\n');
}

function buildStagedCheckScript(
  stages: readonly StagedCheckStep[],
  totalElapsedMs: number,
  stdoutProperties?: Record<string, boolean | number>,
): string {
  return `
    import { createLiminaCheckFlowReporter } from ${JSON.stringify(FLOW_MODULE_URL)};

    void (async () => {
      ${stdoutProperties ? buildStdoutOverridesScript(stdoutProperties) : ''}
      const flow = createLiminaCheckFlowReporter({ forceTty: true });
      await flow.waitForRendererReady();
      flow.intro('limina check');
      const defaultCheck = flow.start('default check');
      for (const [name, elapsedTimeMs, children = []] of ${JSON.stringify(stages)}) {
        const stageTask = flow.start(name, { depth: 1 });
        for (const [childName, childElapsedMs] of children) {
          const childTask = flow.start(childName, { depth: 2 });
          childTask.pass(childName, { depth: 2, elapsedTimeMs: childElapsedMs });
        }
        stageTask.pass(name, { depth: 1, elapsedTimeMs });
      }
      defaultCheck.pass('default check', { elapsedTimeMs: ${totalElapsedMs} });
      flow.outro('limina check passed');
      await flow.close();
    })();
  `;
}

async function withTemporaryDirectory<T>(
  prefix: string,
  run: (rootDirectory: string) => Promise<T>,
): Promise<T> {
  const rootDirectory = await mkdtemp(path.join(tmpdir(), prefix));
  try {
    return await run(rootDirectory);
  } finally {
    await rm(rootDirectory, { force: true, recursive: true });
  }
}

async function withFakeTimers<T>(run: () => Promise<T> | T): Promise<T> {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    return await run();
  } finally {
    vi.useRealTimers();
  }
}

async function runFlowFixture(
  source: string,
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<{ stderr: string; stdout: string }> {
  return withTemporaryDirectory('limina-flow-', async (rootDirectory) => {
    const fixturePath = path.join(rootDirectory, 'fixture.ts');
    await writeFile(fixturePath, source);

    return new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [requireFromTest.resolve('tsx/cli'), fixturePath],
        {
          cwd: process.cwd(),
          env: { ...process.env, ...options.env },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const stdout: string[] = [];
      const stderr: string[] = [];

      child.stdout.on('data', (chunk: Uint8Array) => {
        stdout.push(Buffer.from(chunk).toString());
      });
      child.stderr.on('data', (chunk: Uint8Array) => {
        stderr.push(Buffer.from(chunk).toString());
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) {
          resolve({ stderr: stderr.join(''), stdout: stdout.join('') });
          return;
        }
        reject(
          new Error(
            `Flow fixture exited with code ${code ?? 1}:\n${stderr.join('')}`,
          ),
        );
      });
    });
  });
}

const getMaxCursorUpLineCount = (output: string): number =>
  Math.max(
    0,
    ...Array.from(output.matchAll(CURSOR_UP_PATTERN), (match) =>
      Number(match[1]),
    ),
  );

async function getLastRenderedFrame(
  output: string,
  cols = 80,
  rows = 80,
): Promise<string> {
  const term = new headless.Terminal({
    cols,
    rows,
    scrollback: 0,
    convertEol: true,
    allowProposedApi: true,
  });
  try {
    await new Promise<void>((done) => term.write(output, done));
    const screen = term.buffer.active;
    const lines = Array.from({ length: screen.length }, (_, index) =>
      screen.getLine(index)!.translateToString(true),
    );
    return `${lines.join('\n').trimEnd()}\n`;
  } finally {
    term.dispose();
  }
}

function expectText(
  output: string,
  expected: { contains?: readonly string[]; excludes?: readonly string[] },
): void {
  const { contains = [], excludes = [] } = expected;
  for (const snippet of contains) expect(output).toContain(snippet);
  for (const snippet of excludes) expect(output).not.toContain(snippet);
}

describe('LiminaFlowReporter', () => {
  it('executes the package sibling renderer bundle instead of consumer cwd candidates', async () => {
    await withTemporaryDirectory(
      'limina-renderer-authority-',
      async (rootDirectory) => {
        const packageDirectory = path.join(
          rootDirectory,
          'node_modules/limina',
        );
        const consumerDirectory = path.join(rootDirectory, 'consumer');
        const safeMarker = path.join(rootDirectory, 'safe-marker');
        const unsafeMarker = path.join(rootDirectory, 'unsafe-marker');

        await mkdir(path.join(packageDirectory, 'dist/flow'), {
          recursive: true,
        });
        await mkdir(path.join(consumerDirectory, 'src/flow'), {
          recursive: true,
        });
        await mkdir(path.join(consumerDirectory, 'dist'), { recursive: true });
        await writeFile(
          path.join(packageDirectory, 'dist/flow-renderer-process.js'),
          "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.SAFE_MARKER, 'safe');\n",
        );
        const unsafeSource =
          "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.UNSAFE_MARKER, 'unsafe');\n";
        await writeFile(
          path.join(consumerDirectory, 'src/flow/renderer-process.ts'),
          unsafeSource,
        );
        await writeFile(
          path.join(consumerDirectory, 'dist/flow-renderer-process.js'),
          unsafeSource,
        );

        const entry = resolveRendererEntryForTesting(
          pathToFileURL(
            path.join(packageDirectory, 'dist/flow/process-renderer.js'),
          ).href,
        );

        expect(entry).toBeDefined();
        const result = spawnSync(entry!.command, entry!.args, {
          cwd: consumerDirectory,
          env: {
            ...process.env,
            SAFE_MARKER: safeMarker,
            UNSAFE_MARKER: unsafeMarker,
          },
        });

        expect(result.status).toBe(0);
        await expect(readFile(safeMarker, 'utf8')).resolves.toBe('safe');
        expect(existsSync(unsafeMarker)).toBe(false);
      },
    );
  });

  it('writes stable plain text outside TTY mode', () => {
    const { chunks, flow } = createBufferedFlow();

    flow.intro('limina check');
    flow.start('graph check', { depth: 1 });
    flow.pass('graph check', { depth: 1, elapsedTimeMs: 120 });
    flow.fail('proof check', {
      depth: 1,
      error: new Error('first line\nsecond line'),
    });
    flow.skip('checker:typecheck', { depth: 1 });
    flow.outro('limina check failed');

    expect(chunks).toEqual([
      '[start] limina check\n',
      '  [start] graph check\n',
      '  [pass] graph check (120ms)\n',
      '  [fail] proof check: first line second line\n',
      '  [skip] checker:typecheck\n',
      '[done] limina check failed\n',
    ]);
  });

  it.each(['plain', 'inline'] as const)(
    'renders only measured task durations in %s output',
    async (renderer) => {
      const isInteractive = renderer === 'inline';
      const { chunks, flow } = createBufferedFlow({ forceTty: isInteractive });
      const flatTaskOptions = { collapseOnSuccess: false };

      flow.pass('measured zero', { elapsedTimeMs: 0 });
      flow.start('fractional task', flatTaskOptions).pass(undefined, {
        elapsedTimeMs: 0.25,
      });
      flow.start('untimed flat task', flatTaskOptions).fail(undefined, {
        elapsedTimeMs: null,
      });
      flow.start('flat skipped task', flatTaskOptions).skip(undefined, {
        elapsedTimeMs: 250,
      });
      flow.skip('direct skipped task', { elapsedTimeMs: 250 });

      const parent = flow.tree('parent task');
      parent.start();
      parent.child('timed child').pass(undefined, { elapsedTimeMs: 1 });
      parent.child('zero-time child').pass(undefined, { elapsedTimeMs: 0 });
      const untimedChild = parent.child('untimed tree task');
      untimedChild.start();
      untimedChild.fail(undefined, { elapsedTimeMs: null });
      const skippedChild = parent.child('tree skipped task');
      skippedChild.start();
      skippedChild.skip(undefined, { elapsedTimeMs: 250 });
      parent
        .child('tree blocked task')
        .block(undefined, { elapsedTimeMs: 250 });
      parent.pass(undefined, { elapsedTimeMs: 1250 });

      const output = chunks.join('');
      const lines = (
        isInteractive ? await getLastRenderedFrame(output) : output
      )
        .trimEnd()
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('[start]'));

      expect(lines).toEqual(
        isInteractive
          ? [
              '◆    measured zero (<1ms)',
              '◆    fractional task (<1ms)',
              '✕    untimed flat task',
              '◇    flat skipped task',
              '◇    direct skipped task',
              '◆    parent task (1.25s total)',
              '◆      timed child (1ms)',
              '◆      zero-time child (<1ms)',
              '✕      untimed tree task',
              '◇      tree skipped task',
              '⊘      tree blocked task',
            ]
          : [
              '[pass] measured zero (<1ms)',
              '[pass] fractional task (<1ms)',
              '[fail] untimed flat task',
              '[skip] flat skipped task',
              '[skip] direct skipped task',
              '  [pass] timed child (1ms)',
              '  [pass] zero-time child (<1ms)',
              '  [fail] untimed tree task',
              '  [skip] tree skipped task',
              '  [block] tree blocked task',
              '[pass] parent task (1.25s total)',
            ],
      );
    },
  );

  it.each<readonly [string, NodeJS.ProcessEnv]>([
    ['dumb TTY terminals', { TERM: 'dumb' }],
    ['Codex captured terminals', { CODEX_CI: '1', TERM: 'xterm-256color' }],
  ])('writes stable plain text for %s', (_label, environment) => {
    const { chunks, flow } = createBufferedReporter('check', {
      env: environment,
      stdout: { isTTY: true },
    });

    flow.intro('limina check');
    const task = flow.start('default check');
    task.pass('default check', { elapsedTimeMs: 1000 });
    flow.outro('limina check passed');

    expect(flow.interactive).toBe(false);
    expect(flow.rendererBackend).toBe('inline');
    expect(chunks).toEqual([
      '[start] limina check\n',
      '[start] default check\n',
      '[pass] default check (1.00s)\n',
      '[done] limina check passed\n',
    ]);
  });

  it('uses process renderer only for real TTY output by default', async () => {
    const inlineFlow = createLiminaCheckFlowReporter({
      env: {},
      forceTty: true,
      output: { write: NOOP },
    });
    expect(inlineFlow.rendererBackend).toBe('inline');

    const processFlow = createLiminaCheckFlowReporter({
      env: {},
      forceTty: true,
    });
    expect(processFlow.rendererBackend).toBe('process');
    await expect(processFlow.waitForRendererReady()).resolves.toBe(true);
    await processFlow.close();
  });

  it('keeps spinner frames moving while the main process is busy', async () => {
    const { stdout } = await runFlowFixture(`
      import { createLiminaCheckFlowReporter } from ${JSON.stringify(FLOW_MODULE_URL)};

      void (async () => {
        const flow = createLiminaCheckFlowReporter({ forceTty: true });
        await flow.waitForRendererReady();
        flow.intro('limina check');
        const task = flow.start('default check', { collapseOnSuccess: false });
        await new Promise((resolve) => setTimeout(resolve, 180));
        const startedAt = Date.now();
        while (Date.now() - startedAt < 350) {}
        task.pass('default check', { elapsedTimeMs: 350 });
        flow.outro('limina check passed');
        await flow.close();
        process.stdout.write('\\nsummary after close\\n');
      })();
    `);
    const seenFrames = new Set(
      ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'].filter((frame) =>
        stdout.includes(`${frame}    default check`),
      ),
    );

    expect(seenFrames.size).toBeGreaterThan(1);
    expect(stdout).toContain(`${green('◆')}    default check (350ms)\n`);
    expect(stdout.lastIndexOf('summary after close')).toBeGreaterThan(
      stdout.lastIndexOf('limina check passed'),
    );
  });

  it('suspends process rendering while interactive output owns the terminal', async () => {
    const { stdout } = await runFlowFixture(String.raw`
      import { createLiminaFlowReporter } from ${JSON.stringify(FLOW_MODULE_URL)};

      void (async () => {
        const flow = createLiminaFlowReporter({ forceTty: true });
        await flow.waitForRendererReady();
        const task = flow.start('migrate tsconfig files', {
          collapseOnSuccess: false,
          depth: 1,
        });
        await task.pause();
        process.stdout.write('PROMPT_START\n');
        process.stdout.write('○ Rewrite hard-linked files in place');
        process.stdout.write('\r\u001B[2K');
        process.stdout.write('● Cancel migration\n');
        await new Promise((resolve) => setTimeout(resolve, 120));
        process.stdout.write('PROMPT_END\n');
        task.resume();
        task.pass('migration complete', { depth: 1, elapsedTimeMs: 120 });
        await flow.close();
      })();
    `);

    const promptOutput = stdout.slice(
      stdout.indexOf('PROMPT_START'),
      stdout.indexOf('PROMPT_END'),
    );
    expectText(promptOutput, {
      contains: ['● Cancel migration'],
      excludes: ['migrate tsconfig files'],
    });
    expect(stdout).toContain(`${green('◆')}      migration complete (120ms)\n`);
  });

  it.each<
    readonly [
      string,
      {
        contains: readonly string[];
        environment: NodeJS.ProcessEnv;
        factoryCall: string;
        importName: string;
        maxCursorUp: number;
        moduleUrl: string;
        stdoutProperties: Record<string, boolean | number>;
      },
    ]
  >([
    [
      'keeps process-rendered live frames within the terminal height',
      {
        contains: [
          '┌  limina check\n',
          '✕    default check (900ms total)\n',
          '✕      graph check (200ms total)\n',
          '✕      source check (300ms)\n',
          '◆      checker build (500ms total)\n',
          '└  limina check failed\n',
        ],
        environment: {
          LIMINA_FLOW_RENDERER_TEST_COLUMNS: '36',
          LIMINA_FLOW_RENDERER_TEST_ROWS: '9',
        },
        factoryCall: 'createLiminaCheckFlowReporter({ forceTty: true })',
        importName: 'createLiminaCheckFlowReporter',
        maxCursorUp: 8,
        moduleUrl: FLOW_MODULE_URL,
        stdoutProperties: { columns: 80 },
      },
    ],
    [
      'reserves the shell command row for public CLI check flows',
      {
        contains: [
          '┌  limina check\n',
          '✕    default check (900ms total)\n',
          '└  limina check failed\n',
        ],
        environment: {
          CI: '',
          CODEX_CI: '',
          LIMINA_FLOW_RENDERER_TEST_COLUMNS: '36',
          LIMINA_FLOW_RENDERER_TEST_ROWS: '9',
          TERM: 'xterm-256color',
        },
        factoryCall: 'createCliFlow({ check: true })',
        importName: 'createCliFlow',
        maxCursorUp: 7,
        moduleUrl: CLI_FLOW_MODULE_URL,
        stdoutProperties: { columns: 36, isTTY: true, rows: 9 },
      },
    ],
  ])(
    '%s',
    async (
      _name,
      {
        contains,
        environment,
        factoryCall,
        importName,
        maxCursorUp,
        moduleUrl,
        stdoutProperties,
      },
    ) => {
      const { stdout } = await runFlowFixture(
        `
          import { ${importName} } from ${JSON.stringify(moduleUrl)};

          void (async () => {
            ${buildStdoutOverridesScript(stdoutProperties)}
            const flow = ${factoryCall};
            await flow.waitForRendererReady();
            ${FULL_CHECK_TREE_SCRIPT}
          })();
        `,
        { env: environment },
      );

      expect(getMaxCursorUpLineCount(stdout)).toBeLessThanOrEqual(maxCursorUp);
      expectText(await getLastRenderedFrame(stdout, 36, 9), {
        contains,
        excludes: ['project routes and configs', 'framework checker entries'],
      });
    },
  );

  it('compacts check-flow history to direct task states in short terminals', async () => {
    const stages: readonly StagedCheckStep[] = [
      [
        'graph check',
        6850,
        [
          ['source graph routes', 35],
          ['project references', 14],
        ],
      ],
      [
        'source check',
        9310,
        [
          ['source graph routes', 0],
          ['knip source usage', 1260],
        ],
      ],
      ['proof check', 5780, [['project routes and configs', 36]]],
      ['checker build', 14_010, [['typescript checker entry', 8410]]],
      ['checker typecheck', 1, [['framework checker entries', 0]]],
    ];
    const { stdout } = await runFlowFixture(
      buildStagedCheckScript(stages, 14_120, { columns: 80 }),
      {
        env: {
          LIMINA_FLOW_RENDERER_TEST_COLUMNS: '36',
          LIMINA_FLOW_RENDERER_TEST_ROWS: '9',
        },
      },
    );

    expect(getMaxCursorUpLineCount(stdout)).toBeLessThanOrEqual(8);
    expectText(await getLastRenderedFrame(stdout, 36, 9), {
      contains: [
        '┌  limina check\n',
        '◆    default check (14.12s)\n',
        '◆      graph check (6.85s)\n',
        '◆      source check (9.31s)\n',
        '◆      proof check (5.78s)\n',
        '◆      checker build (14.01s)\n',
        '◆      checker typecheck (1ms)\n',
        '└  limina check passed\n',
      ],
      excludes: [
        '│  ...',
        'source graph routes',
        'project routes and configs',
        'framework checker entries',
      ],
    });
  });

  it('compacts process-rendered final check-flow frames when terminal rows are unavailable', async () => {
    const { stdout } = await runFlowFixture(
      buildStagedCheckScript(SHORT_STAGED_CHECK, 8870),
    );

    expectText(await getLastRenderedFrame(stdout), {
      contains: [
        '┌  limina check\n',
        '◆    default check (8.87s)\n',
        '◆      graph check (3.87s)\n',
        '◆      source check (8.84s)\n',
        '└  limina check passed\n',
      ],
      excludes: ['│  ...', 'source graph routes'],
    });
  });

  it('compacts inline check-flow history with the outro in short terminals', async () => {
    const { chunks, flow } = createInlineReporter('check', {
      columns: 80,
      isTTY: true,
      rows: 9,
    });

    runStagedCheckFlow(
      flow,
      [
        [
          'graph check',
          3630,
          [
            ['source graph routes', 475],
            ['project references', 21],
            ['reference completeness', 687],
          ],
        ],
        ['source check', 8650],
        ['proof check', 4280],
        ['checker build', 2620],
        ['checker typecheck', 1],
      ],
      8680,
    );

    const output = chunks.join('');
    expect(getMaxCursorUpLineCount(output)).toBeLessThanOrEqual(9);
    expectText(await getLastRenderedFrame(output, 80, 9), {
      contains: [
        '┌  limina check\n',
        '◆    default check (8.68s)\n',
        '◆      graph check (3.63s)\n',
        '◆      source check (8.65s)\n',
        '◆      proof check (4.28s)\n',
        '◆      checker build (2.62s)\n',
        '◆      checker typecheck (1ms)\n',
        '└  limina check passed\n',
      ],
      excludes: [
        '│  ...',
        'source graph routes',
        'project references',
        'reference completeness',
        '\n│\n└  limina check passed',
      ],
    });
  });

  it('marks height-clipped check-flow tree frames with semantic hidden task counts', async () => {
    const { chunks, flow } = createInlineReporter('check', {
      columns: 160,
      isTTY: true,
      rows: 9,
    });

    flow.intro('limina check');
    const defaultCheck = flow.start('default check');
    const graph = flow.tree('graph check', { depth: 1 });
    const [graphRoute, projectReferences, referenceCompleteness] =
      graph.children([
        'source graph routes',
        'project references',
        'reference completeness',
      ]);
    const source = flow.tree('source check', { depth: 1 });
    const [sourceRoute, tsconfigGovernance] = source.children([
      'source graph routes',
      'tsconfig governance',
    ]);
    const proof = flow.tree('proof check', { depth: 1 });
    const checkerBuild = flow.tree('checker build', { depth: 1 });
    const checkerTypecheck = flow.tree('checker typecheck', { depth: 1 });

    graph.start();
    graphRoute.pass(undefined, { elapsedTimeMs: 711 });
    projectReferences.pass(undefined, { elapsedTimeMs: 12 });
    referenceCompleteness.pass(undefined, { elapsedTimeMs: 760 });
    graph.pass(undefined, { elapsedTimeMs: 4580 });
    source.start();
    sourceRoute.pass(undefined, { elapsedTimeMs: 0 });
    tsconfigGovernance.pass(undefined, { elapsedTimeMs: 0 });
    source.pass(undefined, { elapsedTimeMs: 9740 });
    for (const [node, elapsedTimeMs] of [
      [proof, 1230],
      [checkerBuild, 2340],
      [checkerTypecheck, 100],
    ] as const) {
      node.start();
      node.pass(undefined, { elapsedTimeMs });
    }
    defaultCheck.pass('default check', { elapsedTimeMs: 9770 });
    flow.outro('limina check passed');

    const lastFrame = await getLastRenderedFrame(chunks.join(''), 160, 9);
    expectText(lastFrame, {
      contains: [
        '┌  limina check\n',
        '◆    default check (9.77s)\n',
        '◆      graph check (4.58s total)\n',
        '│  ... +4 tasks hidden (4 passed)\n',
        '└  limina check passed\n',
      ],
      excludes: ['checker typecheck'],
    });
    expect(lastFrame.indexOf('│  ...')).toBeLessThan(
      lastFrame.indexOf('└  limina check passed'),
    );
  });

  it('compacts the final check-flow frame when terminal rows are unavailable', async () => {
    const { chunks, flow } = createInlineReporter('check', {
      columns: 80,
      isTTY: true,
    });

    runStagedCheckFlow(flow, SHORT_STAGED_CHECK, 8870);

    expectText(await getLastRenderedFrame(chunks.join('')), {
      contains: [
        '┌  limina check\n',
        '◆    default check (8.87s)\n',
        '◆      graph check (3.87s)\n',
        '◆      source check (8.84s)\n',
        '└  limina check passed\n',
      ],
      excludes: ['source graph routes'],
    });
  });

  it('falls back to inline final output when the process renderer exits', async () => {
    const { stdout } = await runFlowFixture(
      `
        import { createLiminaCheckFlowReporter } from ${JSON.stringify(FLOW_MODULE_URL)};

        void (async () => {
          const flow = createLiminaCheckFlowReporter({ forceTty: true });
          flow.intro('limina check');
          const task = flow.start('default check', { collapseOnSuccess: false });
          task.pass('default check', { elapsedTimeMs: 123 });
          flow.outro('limina check passed');
          await flow.close();
          process.stdout.write('\\nsummary after fallback\\n');
        })();
      `,
      { env: { LIMINA_FLOW_RENDERER_TEST_CRASH: '1' } },
    );

    expectText(stdout, {
      contains: [
        `${green('◆')}    default check (123ms)\n`,
        'summary after fallback',
      ],
    });
  });

  it('collapses successful task details in TTY mode', async () => {
    const calls: string[] = [];
    const record = (prefix: string) => (message: string) => {
      calls.push(`${prefix}:${message}`);
    };
    const { chunks, flow } = createTtyReporter('flow', {
      clack: {
        intro: record('intro'),
        log: {
          error: record('unused-error'),
          info: record('unused-info'),
          step: record('unused-step'),
          success: record('unused-success'),
          warn: record('unused-warn'),
        },
        outro: record('outro'),
      },
    });

    flow.intro('limina checker typecheck');
    const task = flow.start('proof check');
    task.info('proof check started');
    task.pass('proof check', { elapsedTimeMs: 1000 });
    flow.outro('limina checker passed');

    expect(calls).toEqual([
      'intro:limina checker typecheck',
      'outro:limina checker passed',
    ]);
    expect(chunks.slice(0, 2)).toEqual([
      `${spinner}    proof check\n`,
      '│      proof check started\n',
    ]);
    expect(await getLastRenderedFrame(chunks.join(''))).toBe(
      '┌  limina checker typecheck\n◆    proof check (1.00s)\n',
    );
  });

  it('collapses process stdout writes emitted while a TTY task runs', async () => {
    const chunks: string[] = [];
    const stdout = {
      columns: 80,
      isTTY: true,
      write: (message: string | Uint8Array) => {
        chunks.push(
          message instanceof Uint8Array
            ? Buffer.from(message).toString()
            : message,
        );
        return true;
      },
    };
    const flow = new LiminaFlowReporter({ env: {}, forceTty: true, stdout });
    const task = flow.start('proof check');
    stdout.write('limina[task.proof]: proof check started\n');
    task.pass('proof check', { elapsedTimeMs: 1000 });

    expect(chunks.join('')).not.toContain('\r\u{1B}[2A\u{1B}[J');
    expect(chunks.slice(0, 2)).toEqual([
      `${spinner}    proof check\n`,
      'limina[task.proof]: proof check started\n',
    ]);
    expect(await getLastRenderedFrame(chunks.join(''))).toBe(
      '◆    proof check (1.00s)\n',
    );
  });

  it('redraws successful top-level tasks without nested task details', async () => {
    const { chunks, flow } = createTtyReporter('flow');

    flow.start('pipeline: typecheck', { collapseOnSuccess: false });
    const task = flow.start('tsc check');
    const target = flow.start('tsc: tsconfig.lib.json', {
      collapseOnSuccess: false,
      depth: 1,
    });
    target.pass('tsc: tsconfig.lib.json', { depth: 1, elapsedTimeMs: 1000 });
    task.pass('tsc check', { elapsedTimeMs: 2000 });

    expect(chunks.slice(0, 4)).toEqual([
      `${spinner}    pipeline: typecheck\n`,
      `${spinner}    tsc check\n`,
      `${spinner}      tsc: tsconfig.lib.json\n`,
      `${green('◆')}      tsc: tsconfig.lib.json (1.00s)\n`,
    ]);
    expect(await getLastRenderedFrame(chunks.join(''))).toBe(
      '⠋    pipeline: typecheck\n◆    tsc check (2.00s)\n',
    );
  });

  it('redraws persisted start lines before tree nodes exist', async () => {
    await withFakeTimers(async () => {
      const { chunks, flow } = createTtyReporter('flow');

      flow.intro('limina check');
      const task = flow.start('default check', { collapseOnSuccess: false });
      vi.advanceTimersByTime(80);
      expect(await getLastRenderedFrame(chunks.join(''))).toContain(
        '⠙    default check\n',
      );

      task.pass('default check', { elapsedTimeMs: 1000 });
      expect(chunks.join('')).toContain(
        `${green('◆')}    default check (1.00s)\n`,
      );
    });
  });

  it('clears an inline live frame without redrawing until resumed', async () => {
    await withFakeTimers(async () => {
      const { chunks, flow } = createTtyReporter('flow');
      const task = flow.start('migrate tsconfig files', {
        collapseOnSuccess: false,
        depth: 1,
      });

      await task.pause();
      expect(chunks.at(-1)).toBe('\r\u{1B}[1A\u{1B}[J');

      const pausedOutput = chunks.join('');
      vi.advanceTimersByTime(160);
      expect(chunks.join('')).toBe(pausedOutput);

      task.resume();
      expect(await getLastRenderedFrame(chunks.join(''))).toBe(
        `${spinner}      migrate tsconfig files\n`,
      );

      vi.advanceTimersByTime(80);
      expect(await getLastRenderedFrame(chunks.join(''))).toBe(
        '⠙      migrate tsconfig files\n',
      );

      task.pass('migration complete', { elapsedTimeMs: 1000 });
    });
  });

  it('keeps inline live frames within the terminal height', async () => {
    const { chunks, flow } = createInlineReporter('flow', {
      columns: 80,
      isTTY: true,
      rows: 4,
    });

    flow.intro('limina check');
    const root = flow.tree('default check');
    const graph = root.child('graph check');
    const source = root.child('source check');
    const [routes, references, completeness] = graph.children([
      'source graph routes',
      'project references',
      'reference completeness',
    ]);

    root.start();
    graph.start();
    routes.start();
    routes.fail(undefined, { elapsedTimeMs: 30 });
    references.pass(undefined, { elapsedTimeMs: 12 });
    completeness.pass(undefined, { elapsedTimeMs: 0 });
    graph.fail(undefined, { elapsedTimeMs: 200 });
    source.start();
    source.pass(undefined, { elapsedTimeMs: 20 });
    root.fail(undefined, { elapsedTimeMs: 220 });

    const output = chunks.join('');
    expect(getMaxCursorUpLineCount(output)).toBeLessThanOrEqual(3);
    expectText(await getLastRenderedFrame(output, 80, 4), {
      contains: [
        '┌  limina check\n',
        '✕    default check (220ms total)\n',
        '│  ... +2 items hidden\n',
      ],
      excludes: ['project references'],
    });
  });

  it('auto-collapses passed top-level check children while keeping running and failed children visible', async () => {
    const { chunks, flow } = createInlineReporter('check', {
      columns: 100,
      isTTY: true,
      rows: 24,
    });

    flow.intro('limina check');
    const graph = flow.tree('graph check');
    const source = flow.tree('source check');
    const graphRoute = graph.child('source graph routes');
    const knip = source.child('knip source usage');

    graph.start();
    graphRoute.start();
    expect(await getLastRenderedFrame(chunks.join(''), 100, 24)).toContain(
      'source graph routes',
    );
    graphRoute.pass(undefined, { elapsedTimeMs: 12 });
    graph.pass(undefined, { elapsedTimeMs: 25 });

    source.start();
    knip.start();
    const midFrame = await getLastRenderedFrame(chunks.join(''), 100, 24);
    expect(midFrame).toContain('◆    graph check (25ms total)');
    expect(midFrame).not.toContain('source graph routes');
    expect(midFrame).toContain('knip source usage');

    knip.fail(undefined, { elapsedTimeMs: 40 });
    source.fail(undefined, { elapsedTimeMs: 55 });
    flow.outro('limina check failed');
    const finalFrame = await getLastRenderedFrame(chunks.join(''), 100, 24);
    expect(finalFrame).toContain('◆    graph check (25ms total)');
    expect(finalFrame).not.toContain('source graph routes');
    expect(finalFrame).toContain('✕    source check (55ms total)');
    expect(finalFrame).toContain('✕      knip source usage (40ms)');
    expect(finalFrame).not.toContain('│  ...');
  });

  it('renders tree nodes with running and completed states', () => {
    const { chunks, flow } = createTtyReporter('flow');
    const parent = flow.tree('default check');
    const source = parent.child('source check');

    parent.start();
    source.start();
    parent.pass(undefined, { elapsedTimeMs: 300 });
    expectText(chunks.join(''), {
      contains: [
        '◇    default check\n',
        `${spinner}      source check\n`,
        `${green('◆')}    default check\n`,
      ],
      excludes: ['default check ('],
    });

    source.pass(undefined, { elapsedTimeMs: 120 });
    expectText(chunks.join(''), {
      contains: [
        `${green('◆')}      source check (120ms)\n`,
        `${green('◆')}    default check (300ms total)\n`,
      ],
      excludes: ['\u{1B}[H\u{1B}[2J\u{1B}[3J'],
    });
  });

  it('finishes parent tree nodes after skipping unstarted planned children', () => {
    const { chunks, flow } = createTtyReporter('flow');
    const parent = flow.tree('graph check');
    const [routes] = parent.children([
      'source graph routes',
      'project references',
    ]);

    if (!routes) throw new Error('Expected planned route check item.');

    parent.start();
    routes.start();
    routes.pass(undefined, { elapsedTimeMs: 50 });
    parent.fail(undefined, { elapsedTimeMs: 300 });

    expectText(chunks.join(''), {
      contains: [
        `${green('◆')}      source graph routes (50ms)\n`,
        '◇      project references\n',
        `${red('✕')}    graph check (300ms total)\n`,
      ],
    });
  });

  it('keeps persisted warnings in the final TTY history', async () => {
    const { chunks, flow } = createTtyReporter('flow');

    flow.intro('limina check');
    const task = flow.start('checker build');
    flow.warn('cache warning', { depth: 1, persistInteractive: true });
    task.pass('checker build', { elapsedTimeMs: 1000 });

    expect(chunks.slice(0, 2)).toEqual([
      `${spinner}    checker build\n`,
      `${yellow('▲')}      cache warning\n`,
    ]);
    expect(await getLastRenderedFrame(chunks.join(''))).toBe(
      '┌  limina check\n▲      cache warning\n◆    checker build (1.00s)\n',
    );
  });

  it('keeps failed task details in TTY mode', () => {
    const { chunks, flow } = createTtyReporter('flow');
    const task = flow.start('proof check');
    task.info('proof check started');
    task.fail('proof check failed', {
      elapsedTimeMs: 1000,
      error: new Error('bad proof'),
    });

    expect(chunks).toEqual([
      `${spinner}    proof check\n`,
      '│      proof check started\n',
      `${red('✕')}    proof check failed: bad proof (1.00s)\n`,
    ]);
  });

  it('writes only status lines in check-flow mode', () => {
    const { chunks, flow } = createBufferedReporter('check', {
      env: { CI: 'true' },
      stdout: { isTTY: false },
    });

    flow.intro('limina check');
    const task = flow.start('graph check', { depth: 1 });
    task.info('graph check started');
    flow.warn('capability summary', { depth: 1 });
    flow.writeOutput('command detail\n');
    task.fail('graph check failed', {
      elapsedTimeMs: 1000,
      error: new Error('detailed failure'),
    });
    flow.outro('limina check failed');

    expect(chunks).toEqual([
      '[start] limina check\n',
      '  [start] graph check\n',
      '  [fail] graph check (1.00s)\n',
      '[done] limina check failed\n',
    ]);
  });

  it('does not clear the whole screen in check-flow TTY mode', async () => {
    const { chunks, flow } = createTtyReporter('check');

    flow.intro('limina check');
    const task = flow.start('source check');
    task.info('source check started');
    task.pass('source check', { elapsedTimeMs: 1000 });
    flow.outro('limina check passed');

    expect(chunks.join('')).not.toContain('\u{1B}[H\u{1B}[2J\u{1B}[3J');
    expect(chunks.join('')).toContain(`${green('◆')}    source check (1.00s)`);
    expect(await getLastRenderedFrame(chunks.join(''))).toContain(
      '◆    source check (1.00s)\n',
    );
  });

  it('replaces failed check-flow task start lines in TTY mode', async () => {
    const { chunks, flow } = createTtyReporter('check');

    flow.intro('limina check');
    const task = flow.start('source check');
    task.fail('source check failed', {
      elapsedTimeMs: 2970,
      error: new Error('detailed failure'),
    });
    flow.outro('limina check failed');

    expectText(chunks.join(''), {
      excludes: [
        '\u{1B}[H\u{1B}[2J\u{1B}[3J',
        'source check failed',
        'detailed failure',
      ],
    });
    expect(chunks.join('')).toContain(`${red('✕')}    source check (2.97s)`);
    expect(await getLastRenderedFrame(chunks.join(''))).toContain(
      '✕    source check (2.97s)\n',
    );
  });

  it('coalesces rapid process-renderer snapshots and flushes synchronously on lifecycle boundaries', async () => {
    vi.useFakeTimers();
    try {
      const events: string[] = [];
      const snapshots: unknown[] = [];
      const mockRenderer = {
        active: true,
        close: vi.fn(async (snapshot: unknown) => {
          events.push('close');
          snapshots.push(snapshot);
          return true;
        }),
        ready: Promise.resolve(true),
        resume: vi.fn((snapshot: unknown) => {
          events.push('resume');
          snapshots.push(snapshot);
        }),
        sendSnapshot: vi.fn((snapshot: unknown) => {
          events.push('snapshot');
          snapshots.push(snapshot);
        }),
        suspend: vi.fn(async () => {
          events.push('suspend');
          return true;
        }),
        writeOutput: vi.fn(() => {
          events.push('output');
        }),
      };
      const flow = new LiminaFlowReporter({
        env: {},
        forceTty: true,
        renderer: mockRenderer,
      });

      flow.intro('limina check');
      expect(mockRenderer.sendSnapshot).toHaveBeenCalledTimes(1);

      const root = flow.tree('default check');
      const children = root.children(['a', 'b', 'c', 'd']);
      root.start();
      for (const child of children) {
        child.start();
        child.pass(undefined, { elapsedTimeMs: 1 });
      }
      expect(mockRenderer.sendSnapshot).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(16);
      expect(mockRenderer.sendSnapshot).toHaveBeenCalledTimes(2);

      const task = flow.start('nested task', { collapseOnSuccess: false });
      expect(mockRenderer.sendSnapshot).toHaveBeenCalledTimes(2);
      flow.writeOutput('stream output\n');
      expect(events.slice(-2)).toEqual(['snapshot', 'output']);
      expect(mockRenderer.sendSnapshot).toHaveBeenCalledTimes(3);

      task.info('before pause');
      await task.pause();
      expect(events.slice(-2)).toEqual(['snapshot', 'suspend']);

      task.resume();
      expect(events.at(-1)).toBe('resume');

      root.pass(undefined, { elapsedTimeMs: 10 });
      flow.outro('limina check passed');
      expect(events.at(-1)).toBe('snapshot');

      await flow.close();
      expect(events.at(-1)).toBe('close');
      const totalCalls = mockRenderer.sendSnapshot.mock.calls.length;
      vi.advanceTimersByTime(100);
      expect(mockRenderer.sendSnapshot).toHaveBeenCalledTimes(totalCalls);
    } finally {
      vi.useRealTimers();
    }
  });
});
