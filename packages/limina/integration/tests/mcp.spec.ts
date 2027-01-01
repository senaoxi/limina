import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { describe, expect, it, onTestFinished } from 'vitest';
import { removeTemporaryDirectory } from '../../src/__tests__/helpers/fixture-files';
import { createFixturePathResolver } from '../../src/__tests__/helpers/path';
import { endpoint, newToken, readOwner } from '../../src/daemon/endpoint';
import { messages } from '../../src/daemon/protocol';
import {
  environment,
  fixture,
  interactiveEnvironment,
  terminalEntry,
} from '../helpers/daemon-workspace';
import { liminaBinPath } from '../helpers/run-limina';

const typescriptDirectory = path.dirname(
  createRequire(import.meta.url).resolve('typescript/package.json'),
);

function createMcpWorkspace(files: Record<string, string>) {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-mcp-int-'));
  const root = realpathSync.native(temporary);
  const file = createFixturePathResolver(root);
  onTestFinished(() => removeTemporaryDirectory(root));

  mkdirSync(file('src'), { recursive: true });
  mkdirSync(file('node_modules'), { recursive: true });
  symlinkSync(
    typescriptDirectory,
    file('node_modules', 'typescript'),
    'junction',
  );
  writeFileSync(
    file('package-lock.json'),
    '{"lockfileVersion":3,"packages":{"":{}}}',
  );
  writeFileSync(
    file('package.json'),
    JSON.stringify({
      name: 'mcp-integration',
      private: true,
      type: 'module',
      packageManager: 'npm@11.6.1',
    }),
  );
  writeFileSync(
    file('tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        types: [],
        lib: ['es5'],
        module: 'NodeNext',
        strict: true,
        noEmit: true,
      },
      include: ['src/**/*.ts'],
    }),
  );
  writeFileSync(file('src', 'index.ts'), 'export const value: number = 1;\n');
  for (const [relativePath, content] of Object.entries(files)) {
    writeFileSync(file(relativePath), content);
  }
  return { root, file };
}

function startMcpServer(
  cwd: string,
  extraEnvironment: NodeJS.ProcessEnv = {},
  entry = { executable: process.execPath, args: [liminaBinPath] },
) {
  const child = spawn(entry.executable, [...entry.args, 'mcp'], {
    cwd,
    env: {
      ...process.env,
      CI: 'true',
      FORCE_COLOR: '0',
      LIMINA_DAEMON: 'false',
      NODE_OPTIONS: '',
      ...extraEnvironment,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  const pending = new Map<number, (message: Record<string, unknown>) => void>();
  lines.on('line', (line) => {
    const message = JSON.parse(line) as Record<string, unknown>;
    if (typeof message.id !== 'number') return;
    const resolve = pending.get(message.id);
    if (!resolve) return;
    pending.delete(message.id);
    resolve(message);
  });
  let sequence = 0;
  const call = (method: string, parameters: object) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = ++sequence;
      pending.set(id, resolve);
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          method,
          params: parameters,
          id,
        })}\n`,
      );
    });
  const notify = (method: string, parameters: object) => {
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method, params: parameters })}\n`,
    );
  };
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      child.kill();
      await exited;
    }
    lines.close();
  });
  return {
    child,
    exited,
    getStderr: () => stderr,
    call,
    notify,
    async initialize() {
      await call('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'integration', version: '1' },
      });
      notify('notifications/initialized', {});
    },
    async close() {
      child.stdin.end();
      const [code] = await exited;
      return code;
    },
  };
}

describe('limina mcp worker pool contracts', () => {
  it.each([
    { change: "process.env.LIMINA_DAEMON = 'false'", running: true },
    { change: "process.env.NODE_OPTIONS = '--inspect=0'", running: false },
    {
      change: "process.env.NODE_OPTIONS = '--require=node:path'",
      running: false,
      denied: true,
    },
  ])(
    'retains the caller route and rechecks runtime safety after $change',
    async ({ change, running, denied }) => {
      const { root, file, status } = fixture();
      writeFileSync(file('limina.config.mjs'), `${change}; export default {};`);
      const mcp = startMcpServer(root, environment);
      await mcp.initialize();
      expect(readOwner(endpoint(root))).toBeUndefined();
      const result = await mcp.call('tools/call', {
        name: 'limina_graph_check',
        arguments: {},
      });
      expect(result, mcp.getStderr()).toMatchObject({
        result: denied
          ? {
              isError: true,
              structuredContent: {
                status: 'error',
                message: expect.stringContaining(
                  'custom Node startup preloads or loaders',
                ),
              },
            }
          : { isError: false, structuredContent: { status: 'passed' } },
      });
      expect(await mcp.close()).toBe(0);
      expect(await status()).toMatchObject(
        running ? { running, requests: 1 } : { running },
      );
    },
  );

  it.each(['cancel', 'disconnect'])(
    'leaves no check attempt when MCP clients %s during hello',
    async (event) => {
      const { root, file } = fixture();
      const location = endpoint(root);
      const token = newToken();
      const server = createServer();
      let peer: Socket | undefined;
      try {
        server.listen(location.address(token));
        await once(server, 'listening');
        writeFileSync(
          location.file,
          JSON.stringify({ pid: process.pid, token }),
          {
            mode: 0o600,
            flag: 'wx',
          },
        );
        const mcp = startMcpServer(root, environment);
        await mcp.initialize();
        const connected = once(server, 'connection');
        const request = {
          jsonrpc: '2.0',
          id: 999,
          method: 'tools/call',
          params: { name: 'limina_check', arguments: {} },
        };
        mcp.child.stdin.write(`${JSON.stringify(request)}\n`);
        [peer] = (await connected) as [Socket];
        const input = messages(peer);
        expect((await input.next()).value).toMatchObject({
          kind: 'hello',
          operation: 'compute',
        });
        if (event === 'cancel')
          mcp.notify('notifications/cancelled', { requestId: request.id });
        else mcp.child.stdin.end();
        expect((await input.next()).done).toBe(true);
        if (event === 'cancel') {
          expect(await mcp.call('tools/list', {})).toHaveProperty('result');
          expect(await mcp.close()).toBe(0);
        } else expect((await mcp.exited)[0]).toBe(0);
        expect(readOwner(location)).toMatchObject({ pid: process.pid, token });
        expect(readFileSync(file('calls'), 'utf8')).toBe('check\n');
        for (const name of ['latest-attempt.json', 'last-run.json'])
          expect(existsSync(file('.limina', 'check', name))).toBe(false);
      } finally {
        peer?.destroy();
        if (readOwner(location)?.token === token)
          rmSync(location.file, { force: true });
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it('writes only protocol frames on a terminal and leaves read-only calls daemon-free', async () => {
    const { root, file } = createMcpWorkspace({
      'limina.config.mjs': 'export default {};',
    });
    const mcp = startMcpServer(
      root,
      interactiveEnvironment,
      terminalEntry(file('terminal.mjs')),
    );
    await mcp.initialize();
    expect(await mcp.call('tools/list', {})).toMatchObject({
      result: {
        tools: expect.arrayContaining([
          expect.objectContaining({ name: 'limina_check' }),
        ]),
      },
    });
    expect(
      await mcp.call('tools/call', { name: 'limina_issues', arguments: {} }),
    ).toMatchObject({
      result: {
        structuredContent: { status: 'legacy', issueCount: 0, issues: [] },
      },
    });
    expect(readOwner(endpoint(root))).toBeUndefined();
    expect(await mcp.close()).toBe(0);
  });

  it('rechecks Proof when the package redirects a config import', async () => {
    const { root, file } = createMcpWorkspace({
      'limina.config.mjs':
        "import allowlist from '#policy'; export default { proof: { allowlist } };",
      'allow.mjs':
        "export default [{ file: 'uncovered.ts', reason: 'exception' }];",
      'deny.mjs': 'export default [];',
      'uncovered.ts': 'export const tool = true;',
    });
    const manifest = JSON.parse(readFileSync(file('package.json'), 'utf8'));
    const redirect = (target: string) =>
      writeFileSync(
        file('package.json'),
        JSON.stringify({ ...manifest, imports: { '#policy': target } }),
      );
    redirect('./allow.mjs');
    const mcp = startMcpServer(root);
    await mcp.initialize();
    const proof = { name: 'limina_proof_check', arguments: {} };
    await expect(mcp.call('tools/call', proof)).resolves.toMatchObject({
      result: { structuredContent: { status: 'passed' } },
    });

    redirect('./deny.mjs');
    await expect(mcp.call('tools/call', proof)).resolves.toMatchObject({
      result: {
        isError: false,
        structuredContent: {
          status: 'failed',
          issueCount: 1,
          issues: [
            {
              code: 'LIMINA_PROOF_UNCOVERED_SOURCE_FILE',
              filePath: 'uncovered.ts',
            },
          ],
        },
      },
    });
    expect(await mcp.close()).toBe(0);
  });

  it('keeps the workspace resolver loaded by Graph out of the next config load', async () => {
    const { root, file } = createMcpWorkspace({
      'limina.config.mjs': 'export default {};',
    });
    mkdirSync(file('node_modules', 'oxc-resolver'));
    copyFileSync(
      createRequire(import.meta.url).resolve('oxc-resolver/package.json'),
      file('node_modules', 'oxc-resolver', 'package.json'),
    );
    const mcp = startMcpServer(root);
    await mcp.initialize();
    for (const name of ['limina_graph_check', 'limina_proof_check']) {
      await expect(
        mcp.call('tools/call', { name, arguments: {} }),
      ).resolves.toMatchObject({
        result: { structuredContent: { status: 'passed' } },
      });
    }
    expect(await mcp.close()).toBe(0);
  });

  it('reflects hot config edits across nested helpers, dynamic factories, CJS helpers, and env/global isolation', async () => {
    const { root, file } = createMcpWorkspace({
      'config-helper.ts':
        "export const allowlist = [{ file: 'limina.config.ts', reason: 'config' }, { file: 'config-helper.ts', reason: 'helper' }];\n",
      'limina.config.ts':
        "import { allowlist } from './config-helper.ts';\nexport default { proof: { allowlist } };\n",
    });
    const mcp = startMcpServer(root);
    await mcp.initialize();

    const first = (await mcp.call('tools/call', {
      name: 'limina_proof_check',
      arguments: {},
    })) as { result: { structuredContent: { status: string } } };
    expect(first.result.structuredContent.status, mcp.getStderr()).toBe(
      'passed',
    );

    // Edit nested imported TypeScript helper between back-to-back calls.
    writeFileSync(
      file('config-helper.ts'),
      "export const allowlist = [{ file: 'limina.config.ts', reason: 'config' }];\n",
    );
    const second = (await mcp.call('tools/call', {
      name: 'limina_proof_check',
      arguments: {},
    })) as {
      result: { structuredContent: { status: string; issueCount: number } };
    };
    expect(second.result.structuredContent).toMatchObject({
      status: 'failed',
      issueCount: 1,
    });

    // Replace with a dynamic factory config with observable per-command side effects.
    writeFileSync(
      file('limina.config.ts'),
      "import { appendFileSync } from 'node:fs';\nexport default ({ command }) => { appendFileSync('calls.log', `${command}\\n`); return { proof: { allowlist: [{ file: 'limina.config.ts', reason: 'config' }, { file: 'config-helper.ts', reason: 'helper' }] } }; };\n",
    );
    const third = (await mcp.call('tools/call', {
      name: 'limina_proof_check',
      arguments: {},
    })) as { result: { structuredContent: { status: string } } };
    const fourth = (await mcp.call('tools/call', {
      name: 'limina_graph_check',
      arguments: {},
    })) as { result: { structuredContent: { status: string } } };
    expect(third.result.structuredContent.status).toBe('passed');
    expect(fourth.result.structuredContent.status).toBe('passed');
    expect(readFileSync(file('calls.log'), 'utf8')).toBe('proof\ngraph\n');

    // Changes to globals and the environment must stay local to each call.
    writeFileSync(
      file('limina.config.ts'),
      "if (globalThis.__mcpLeaked || process.env.__MCP_LEAKED) throw new Error('leaked state across calls');\nglobalThis.__mcpLeaked = true;\nprocess.env.__MCP_LEAKED = '1';\nexport default { proof: { allowlist: [{ file: 'limina.config.ts', reason: 'config' }, { file: 'config-helper.ts', reason: 'helper' }] } };\n",
    );
    const fifth = (await mcp.call('tools/call', {
      name: 'limina_proof_check',
      arguments: {},
    })) as { result: { structuredContent: { status: string } } };
    const sixth = (await mcp.call('tools/call', {
      name: 'limina_proof_check',
      arguments: {},
    })) as { result: { structuredContent: { status: string } } };
    expect(fifth.result.structuredContent.status).toBe('passed');
    expect(sixth.result.structuredContent.status).toBe('passed');

    // CommonJS helper edits must not hit PreloadedCommonJs.
    writeFileSync(
      file('cjs-helper.cjs'),
      'module.exports = [{ file: "limina.config.ts", reason: "config" }, { file: "config-helper.ts", reason: "helper" }];\n',
    );
    writeFileSync(
      file('limina.config.ts'),
      "import allowlist from './cjs-helper.cjs';\nexport default { proof: { allowlist } };\n",
    );
    const seventh = (await mcp.call('tools/call', {
      name: 'limina_proof_check',
      arguments: {},
    })) as { result: { structuredContent: { status: string } } };
    expect(seventh.result.structuredContent.status).toBe('passed');

    writeFileSync(
      file('cjs-helper.cjs'),
      'module.exports = [{ file: "limina.config.ts", reason: "config" }];\n',
    );
    const eighth = (await mcp.call('tools/call', {
      name: 'limina_proof_check',
      arguments: {},
    })) as {
      result: {
        isError?: boolean;
        structuredContent: { status: string; issueCount: number };
      };
    };
    expect(eighth.result.isError).toBe(false);
    expect(eighth.result.structuredContent).toMatchObject({
      status: 'failed',
      issueCount: 1,
    });

    expect(await mcp.close()).toBe(0);
  });

  it('reflects edits to the target of a symlinked config entry', async () => {
    const { root, file } = createMcpWorkspace({
      'real-config.ts':
        "export default { proof: { allowlist: [{ file: 'real-config.ts', reason: 'config' }, { file: 'limina.config.ts', reason: 'link' }] } };\n",
    });
    symlinkSync(file('real-config.ts'), file('limina.config.ts'));
    const mcp = startMcpServer(root);
    await mcp.initialize();

    const first = (await mcp.call('tools/call', {
      name: 'limina_proof_check',
      arguments: {},
    })) as { result: { structuredContent: { status: string } } };
    expect(first.result.structuredContent.status, mcp.getStderr()).toBe(
      'passed',
    );

    writeFileSync(
      file('real-config.ts'),
      "export default { proof: { allowlist: [{ file: 'limina.config.ts', reason: 'link' }] } };\n",
    );
    const second = (await mcp.call('tools/call', {
      name: 'limina_proof_check',
      arguments: {},
    })) as {
      result: { structuredContent: { status: string; issueCount: number } };
    };
    expect(second.result.structuredContent).toMatchObject({
      status: 'failed',
      issueCount: 1,
    });
    expect(await mcp.close()).toBe(0);
  });

  it('recovers after throwing config errors, hard worker exits, request cancellation, and guards workspace path changes', async () => {
    const { root, file } = createMcpWorkspace({
      'limina.config.ts':
        "export default { proof: { allowlist: [{ file: 'limina.config.ts', reason: 'config' }] } };\n",
      'other.config.ts':
        "export default { proof: { allowlist: [{ file: 'other.config.ts', reason: 'other' }] } };\n",
    });
    const mcp = startMcpServer(root);
    await mcp.initialize();

    const initial = (await mcp.call('tools/call', {
      name: 'limina_graph_check',
      arguments: {},
    })) as { result: { structuredContent: { status: string } } };
    expect(initial.result.structuredContent.status).toBe('passed');

    // Throwing config
    writeFileSync(
      file('limina.config.ts'),
      "throw new Error('intentional config explosion');\n",
    );
    const thrown = (await mcp.call('tools/call', {
      name: 'limina_graph_check',
      arguments: {},
    })) as {
      result: {
        isError?: boolean;
        structuredContent: { status: string; message: string };
      };
    };
    expect(thrown.result.isError).toBe(true);
    expect(thrown.result.structuredContent.status).toBe('error');
    expect(thrown.result.structuredContent.message).toContain(
      'intentional config explosion',
    );

    // Hard worker exit (crash)
    writeFileSync(file('limina.config.ts'), 'process.exit(42);\n');
    const crashed = (await mcp.call('tools/call', {
      name: 'limina_graph_check',
      arguments: {},
    })) as {
      result: {
        isError?: boolean;
        structuredContent: { status: string; message: string };
      };
    };
    expect(crashed.result.isError).toBe(true);
    expect(crashed.result.structuredContent.message).toContain(
      'MCP configuration worker exited: 42',
    );

    // Slow request cancelled via MCP notifications/cancelled, then recover.
    writeFileSync(
      file('limina.config.ts'),
      "export default async () => { await new Promise((resolve) => setTimeout(resolve, 1500)); return { proof: { allowlist: [{ file: 'limina.config.ts', reason: 'config' }] } }; };\n",
    );
    const cancelledId = 999;
    mcp.child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: cancelledId,
        method: 'tools/call',
        params: { name: 'limina_graph_check', arguments: {} },
      })}\n`,
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    mcp.notify('notifications/cancelled', {
      requestId: cancelledId,
      reason: 'cancelled by test',
    });

    // Restore valid config and verify recovery.
    writeFileSync(
      file('limina.config.ts'),
      "export default { proof: { allowlist: [{ file: 'limina.config.ts', reason: 'config' }] } };\n",
    );
    const recovered = (await mcp.call('tools/call', {
      name: 'limina_graph_check',
      arguments: {},
    })) as { result: { structuredContent: { status: string } } };
    expect(recovered.result.structuredContent.status).toBe('passed');

    // Retarget limina.config.ts via symlink -> workspace change guard must fire.
    rmSync(file('limina.config.ts'));
    symlinkSync(file('other.config.ts'), file('limina.config.ts'));
    const changed = (await mcp.call('tools/call', {
      name: 'limina_graph_check',
      arguments: {},
    })) as {
      result: {
        isError?: boolean;
        structuredContent: { status: string; message: string };
      };
    };
    expect(changed.result.isError).toBe(true);
    expect(changed.result.structuredContent).toEqual({
      status: 'error',
      message: 'MCP workspace changed. Restart limina mcp.',
    });

    expect(await mcp.close()).toBe(0);
  });

  it('exits cleanly when stdin closes mid-call', async () => {
    const { root } = createMcpWorkspace({
      'limina.config.ts':
        'export default async () => { await new Promise((resolve) => setTimeout(resolve, 10000)); return {}; };\n',
    });
    const mcp = startMcpServer(root);
    await mcp.initialize();
    mcp.child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 777,
        method: 'tools/call',
        params: { name: 'limina_graph_check', arguments: {} },
      })}\n`,
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await mcp.close()).toBe(0);
  });
});
