import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import path from 'pathe';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const source = new URL(
  '../core/analysis-cache/evidence-spool.ts',
  import.meta.url,
).href;
const loader = import.meta.resolve('tsx');
const useSpool = `import assert from 'node:assert/strict';
  import { EvidenceSpool } from ${JSON.stringify(source)};`;
const writeAndDispose = `{ const spool = new EvidenceSpool();
  const shard = spool.write(Buffer.from('new evidence'));
  assert.equal(shard.read().toString(), 'new evidence');
  spool.dispose(); }`;

const fixture = { sandbox: '', staging: '' };

beforeEach(() => {
  fixture.sandbox = mkdtempSync(path.join(tmpdir(), 'limina-spool-test-'));
  fixture.staging = path.join(fixture.sandbox, 'tmp');
  mkdirSync(fixture.staging);
});

afterEach(() => rmSync(fixture.sandbox, { force: true, recursive: true }));

function subprocess(script: string, temporary = fixture.staging, cwd?: string) {
  return {
    args: [
      '--import',
      loader,
      '--input-type=module',
      '-e',
      `${useSpool}\n${script}`,
    ],
    options: {
      env: {
        ...process.env,
        TMPDIR: temporary,
        TMP: temporary,
        TEMP: temporary,
        TSX_DISABLE_CACHE: '1',
      },
      cwd,
    },
  };
}

function run(script: string, temporary = fixture.staging, cwd?: string) {
  const { args, options } = subprocess(script, temporary, cwd);
  const result = spawnSync(process.execPath, args, {
    ...options,
    encoding: 'utf8',
    timeout: 10_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
}

function privateDomain(temporary = fixture.staging) {
  const domain = readdirSync(temporary).find((name) =>
    name.startsWith('limina-evidence-'),
  );
  expect(domain).toBeDefined();
  return path.join(temporary, domain!);
}

function archives(domain = privateDomain()) {
  return readdirSync(domain).filter((name) => /^spool-[^.]+$/u.test(name));
}

function onlyArchive(domain = privateDomain()) {
  const entries = archives(domain);
  expect(entries).toHaveLength(1);
  return path.join(domain, entries[0]!);
}

async function holdProcess(script: string) {
  const { args, options } = subprocess(script);
  const child = spawn(process.execPath, args, {
    ...options,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  const output = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr
    .setEncoding('utf8')
    .on('data', (chunk: string) => (stderr += chunk));
  const ready = await Promise.race([once(output, 'line'), closed]);
  if (ready[0] !== 'ready') {
    child.kill('SIGKILL');
    await closed;
    output.close();
    throw new Error(`Evidence spool child did not become ready: ${stderr}`);
  }
  return {
    async stop() {
      child.kill('SIGKILL');
      await closed;
      output.close();
    },
    async finish() {
      child.stdin.end();
      const [code] = await closed;
      output.close();
      expect(code, stderr).toBe(0);
    },
  };
}

function holdArchive(size?: number) {
  const bytes =
    size === undefined
      ? "Buffer.from('old evidence')"
      : `Buffer.alloc(${size}, 65)`;
  return holdProcess(`const spool = new EvidenceSpool();
    const shard = spool.write(${bytes});
    const release = shard.borrow();
    spool.dispose();
    process.stdin.resume();
    process.stdin.once('end', () => { shard.verify(); release(); });
    console.log('ready');`);
}

describe('private evidence spool', () => {
  it('deduplicates within one spool and keeps same-process owners and borrows separate', () => {
    run(`import { lstatSync, readdirSync, readFileSync } from 'node:fs';
      import { tmpdir } from 'node:os';
      import { join } from 'node:path';
      const old = new EvidenceSpool();
      const shard = old.write(Buffer.from('123456'));
      const duplicate = old.write(Buffer.from('123456'));
      const unborrowed = old.write(Buffer.from('unborrowed'));
      const releaseA = shard.borrow();
      const releaseB = shard.borrow();
      const fresh = new EvidenceSpool();
      const freshShard = fresh.write(Buffer.from('123456'));
      const domain = join(tmpdir(), readdirSync(tmpdir()).find((name) => name.startsWith('limina-evidence-')));
      const physicalCopies = [];
      for (const archive of readdirSync(domain).filter((name) => /^spool-[^.]+$/.test(name))) {
        const directory = join(domain, archive);
        for (const name of readdirSync(directory).filter((name) => name.startsWith('shard-'))) {
          const file = join(directory, name);
          if (readFileSync(file, 'utf8') === '123456') {
            const stat = lstatSync(file, { bigint: true });
            physicalCopies.push(stat.dev + ':' + stat.ino);
          }
        }
      }
      assert.equal(physicalCopies.length, 2);
      assert.equal(new Set(physicalCopies).size, 2);
      old.dispose();
      assert.throws(() => shard.borrow(), /closed/);
      assert.throws(() => duplicate.read(), /closed/);
      assert.throws(() => unborrowed.read(), /closed/);
      ${writeAndDispose}
      releaseA();
      releaseA();
      shard.verify();
      const contents = shard.read();
      contents[0] = 0;
      assert.equal(shard.read().toString(), '123456');
      releaseB();
      assert.throws(() => shard.read(), /closed/);
      assert.equal(freshShard.read().toString(), '123456');
      fresh.dispose();
      old.dispose();`);
    expect(archives()).toEqual([]);
  });

  it('reclaims a killed owner only after the physical domain sees it dead', async () => {
    const child = await holdArchive();
    try {
      const archive = onlyArchive();
      run(writeAndDispose);
      expect(onlyArchive()).toBe(archive);
      await child.stop();
      run(writeAndDispose);
      expect(archives()).toEqual([]);
      expect(existsSync(`${archive}.owner`)).toBe(false);
    } finally {
      await child.stop();
    }
  });

  it('disposes the archive after a transient writer rename failure', () => {
    run(`import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { basename } from 'node:path';
      const spool = new EvidenceSpool();
      const shard = spool.write(Buffer.from('evidence to dispose'));
      assert.equal(shard.read().toString(), 'evidence to dispose');
      const rename = fs.renameSync;
      let injected = false;
      fs.renameSync = (source, target) => {
        if (!injected && basename(source).startsWith('.lease-') &&
          basename(target) === 'writer') {
          assert.equal(fs.existsSync(target), false);
          injected = true;
          throw Object.assign(new Error('Writer rename was temporarily denied'), {
            code: 'EPERM',
          });
        }
        return rename(source, target);
      };
      syncBuiltinESMExports();
      spool.dispose();
      assert.equal(injected, true);`);
    expect(readdirSync(privateDomain())).toEqual([]);
  });

  it('retries transient access errors when retiring an empty writer slot', () => {
    run(`import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { tmpdir } from 'node:os';
      import { basename, join } from 'node:path';
      const spool = new EvidenceSpool();
      const shard = spool.write(Buffer.from('evidence to dispose'));
      assert.equal(shard.read().toString(), 'evidence to dispose');
      const domain = join(
        tmpdir(),
        fs.readdirSync(tmpdir()).find((name) => name.startsWith('limina-evidence-')),
      );
      const writer = join(domain, 'writer');
      fs.mkdirSync(writer, { mode: 0o700 });
      const rmdir = fs.rmdirSync;
      let injected = 0;
      fs.rmdirSync = (target) => {
        if (basename(target) === 'writer' && injected < 2) {
          injected += 1;
          if (injected === 2) rmdir(target);
          throw Object.assign(new Error('Writer directory is delete-pending'), {
            code: 'EPERM',
          });
        }
        return rmdir(target);
      };
      syncBuiltinESMExports();
      spool.dispose();
      assert.equal(injected, 2);`);
    expect(readdirSync(privateDomain())).toEqual([]);
  });

  it('propagates a persistent access error when retiring an empty writer slot', () => {
    run(`import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { tmpdir } from 'node:os';
      import { basename, join } from 'node:path';
      import { performance } from 'node:perf_hooks';
      const spool = new EvidenceSpool();
      spool.write(Buffer.from('evidence to dispose'));
      const domain = join(
        tmpdir(),
        fs.readdirSync(tmpdir()).find((name) => name.startsWith('limina-evidence-')),
      );
      const writer = join(domain, 'writer');
      fs.mkdirSync(writer, { mode: 0o700 });
      const rmdir = fs.rmdirSync;
      const now = performance.now.bind(performance);
      let attempts = 0;
      performance.now = () => (attempts >= 2 ? now() + 10_000 : now());
      fs.rmdirSync = (target) => {
        if (basename(target) === 'writer') {
          attempts += 1;
          throw Object.assign(new Error('Writer directory is persistently denied'), {
            code: 'EPERM',
          });
        }
        return rmdir(target);
      };
      syncBuiltinESMExports();
      assert.throws(() => spool.dispose(), { code: 'EPERM' });
      assert.equal(attempts >= 2, true);
      fs.rmdirSync = rmdir;
      performance.now = now;
      syncBuiltinESMExports();
      assert.equal(
        fs.readdirSync(domain).some((name) => name.startsWith('.lease-')),
        false,
      );
      spool.dispose();`);
    expect(readdirSync(privateDomain())).toEqual([]);
  });

  it('retries transient lease release errors without removing a replacement writer', () => {
    run(`import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { tmpdir } from 'node:os';
      import { basename, dirname, join } from 'node:path';
      const first = new EvidenceSpool();
      first.write(Buffer.from('release retry'));
      const unlink = fs.unlinkSync;
      const rmdir = fs.rmdirSync;
      let unlinkInjected = false;
      let rmdirInjected = 0;
      fs.unlinkSync = (target) => {
        if (!unlinkInjected && basename(dirname(target)) === 'writer' &&
          basename(target).startsWith('owner-')) {
          unlinkInjected = true;
          throw Object.assign(new Error('Owner file temporarily locked'), {
            code: 'EBUSY',
          });
        }
        return unlink(target);
      };
      fs.rmdirSync = (target) => {
        if (basename(target) === 'writer' && rmdirInjected < 2) {
          rmdirInjected += 1;
          throw Object.assign(
            new Error(
              rmdirInjected === 1
                ? 'Writer release temporarily non-empty'
                : 'Writer release temporarily denied',
            ),
            { code: rmdirInjected === 1 ? 'ENOTEMPTY' : 'EPERM' },
          );
        }
        return rmdir(target);
      };
      syncBuiltinESMExports();
      first.dispose();
      assert.equal(unlinkInjected, true);
      assert.equal(rmdirInjected, 2);

      const second = new EvidenceSpool();
      second.write(Buffer.from('replaced writer'));
      let replaced = false;
      let replacementIdentity = '';
      fs.unlinkSync = unlink;
      fs.rmdirSync = (target) => {
        if (!replaced && basename(target) === 'writer') {
          replaced = true;
          const next = join(dirname(target), '.replacement-writer');
          fs.mkdirSync(next, { mode: 0o700 });
          const stat = fs.lstatSync(next, { bigint: true });
          replacementIdentity = stat.dev + ':' + stat.ino + ':' + stat.birthtimeNs;
          rmdir(target);
          fs.renameSync(next, target);
          throw Object.assign(new Error('Writer directory already replaced'), {
            code: 'EPERM',
          });
        }
        return rmdir(target);
      };
      syncBuiltinESMExports();
      second.dispose();
      assert.equal(replaced, true);
      const domain = join(
        tmpdir(),
        fs.readdirSync(tmpdir()).find((name) => name.startsWith('limina-evidence-')),
      );
      const current = fs.lstatSync(join(domain, 'writer'), { bigint: true });
      assert.equal(
        current.dev + ':' + current.ino + ':' + current.birthtimeNs,
        replacementIdentity,
      );
      fs.rmdirSync = rmdir;
      syncBuiltinESMExports();
      rmdir(join(domain, 'writer'));`);
    expect(readdirSync(privateDomain())).toEqual([]);
  });

  it('publishes registration before archive visibility and recovers a killed writer', async () => {
    const child = await holdProcess(`import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { basename, dirname, join } from 'node:path';
      const mkdir = fs.mkdirSync;
      const rename = fs.renameSync;
      fs.mkdirSync = (target, options) => {
        const name = basename(target);
        if (name.startsWith('.staging-spool-')) {
          const record = join(dirname(target), name.slice('.staging-'.length) + '.owner');
          assert.equal(JSON.parse(fs.readFileSync(record, 'utf8')).owner.pid, process.pid);
          assert.equal(fs.existsSync(target), false);
        }
        return mkdir(target, options);
      };
      fs.renameSync = (source, target) => {
        if (basename(source).startsWith('.staging-spool-')) {
          assert.equal(fs.existsSync(target), false);
          assert.equal(fs.existsSync(target + '.owner'), true);
          fs.writeSync(1, 'ready\\n');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        rename(source, target);
      };
      syncBuiltinESMExports();
      ${writeAndDispose}`);
    try {
      const domain = privateDomain();
      const pending = readdirSync(domain).find((name) =>
        name.startsWith('.staging-spool-'),
      )!;
      const stagedArchive = path.join(domain, pending);
      expect(existsSync(stagedArchive)).toBe(true);
      expect(archives()).toEqual([]);
      await child.stop();
      run(writeAndDispose);
      expect(archives()).toEqual([]);
      expect(existsSync(stagedArchive)).toBe(true);
    } finally {
      await child.stop();
    }
  });

  it('keeps a dead archive transferred to a different physical lease domain', async () => {
    const child = await holdArchive();
    try {
      const original = onlyArchive();
      await child.stop();
      const alternate = path.join(fixture.sandbox, 'alternate');
      mkdirSync(alternate);
      run(writeAndDispose, alternate);
      const adopted = path.join(
        privateDomain(alternate),
        path.basename(original),
      );
      renameSync(original, adopted);
      cpSync(`${original}.owner`, `${adopted}.owner`);
      run(writeAndDispose, alternate);
      expect(onlyArchive(privateDomain(alternate))).toBe(adopted);
      renameSync(adopted, original);
      run(writeAndDispose);
      expect(archives()).toEqual([]);
    } finally {
      await child.stop();
    }
  });

  it.each([
    'foreign owner',
    'bad registration',
    'bad token',
    'bad digest',
    'replaced directory',
  ])('preserves a dead archive with %s', async (fault) => {
    const child = await holdArchive();
    try {
      await child.stop();
      const archive = onlyArchive();
      const marker = readdirSync(archive).find((name) =>
        name.startsWith('owner-'),
      )!;
      const shard = readdirSync(archive).find((name) =>
        name.startsWith('shard-'),
      )!;
      switch (fault) {
        case 'foreign owner': {
          const metadata = JSON.parse(readFileSync(`${archive}.owner`, 'utf8'));
          metadata.owner.host = 'different-machine';
          writeFileSync(`${archive}.owner`, JSON.stringify(metadata));
          writeFileSync(path.join(archive, marker), JSON.stringify(metadata));

          break;
        }
        case 'bad registration': {
          writeFileSync(`${archive}.owner`, '{');

          break;
        }
        case 'bad token': {
          renameSync(
            path.join(archive, marker),
            path.join(archive, 'different-owner.json'),
          );

          break;
        }
        case 'bad digest': {
          writeFileSync(path.join(archive, shard), 'NEW EVIDENCE');

          break;
        }
        default: {
          const original = path.join(privateDomain(), 'other');
          renameSync(archive, original);
          cpSync(original, archive, { recursive: true });
        }
      }
      run(writeAndDispose);
      expect(onlyArchive()).toBe(archive);
      expect(existsSync(path.join(archive, shard))).toBe(true);
    } finally {
      await child.stop();
    }
  });

  it('rejects changed or replaced shards on reuse', () => {
    run(`import { readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
      import { tmpdir } from 'node:os';
      import { join } from 'node:path';
      const spool = new EvidenceSpool();
      const shard = spool.write(Buffer.from('original'));
      const domain = join(tmpdir(), readdirSync(tmpdir()).find((name) => name.startsWith('limina-evidence-')));
      const archive = join(domain, readdirSync(domain).find((name) => /^spool-[^.]+$/.test(name)));
      const file = join(archive, readdirSync(archive).find((name) => name.startsWith('shard-')));
      writeFileSync(file, 'tampered');
      assert.throws(() => shard.read(), /digest/);
      assert.throws(() => shard.verify(), /digest/);
      assert.throws(() => spool.write(Buffer.from('original')), /digest/);
      writeFileSync(file, 'original');
      assert.equal(spool.write(Buffer.from('original')).read().toString(), 'original');
      renameSync(file, file + '.original');
      writeFileSync(file, 'original', { mode: 0o600 });
      assert.throws(() => spool.write(Buffer.from('original')), /identity/);
      unlinkSync(file);
      renameSync(file + '.original', file);
      spool.dispose();`);
    expect(archives()).toEqual([]);
  });

  it('does not remove a path replacement installed during crash isolation', async () => {
    const child = await holdArchive();
    try {
      await child.stop();
      const archive = onlyArchive();
      const held = path.join(privateDomain(), 'held-original');
      const replacement = path.join(privateDomain(), 'held-replacement');
      cpSync(archive, replacement, { recursive: true });
      run(`import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import { join } from 'node:path';
        const archive = fs.realpathSync(${JSON.stringify(archive)});
        const parent = fs.realpathSync(${JSON.stringify(privateDomain())});
        const rename = fs.renameSync;
        let swapped = false;
        fs.renameSync = (source, target) => {
          if (!swapped && fs.realpathSync(source) === archive) {
            rename(source, join(parent, 'held-original'));
            rename(join(parent, 'held-replacement'), source);
            swapped = true;
          }
          rename(source, target);
        };
        syncBuiltinESMExports();
        ${writeAndDispose}
        assert.equal(swapped, true);`);
      const quarantined = readdirSync(privateDomain()).find((name) =>
        name.startsWith('.retired-'),
      )!;
      const isolated = path.join(
        privateDomain(),
        quarantined,
        path.basename(archive),
      );
      const payload = readdirSync(held).find((name) =>
        name.startsWith('shard-'),
      )!;
      expect(readFileSync(path.join(held, payload), 'utf8')).toBe(
        'old evidence',
      );
      expect(readFileSync(path.join(isolated, payload), 'utf8')).toBe(
        'old evidence',
      );
    } finally {
      await child.stop();
    }
  });

  it('applies one disk budget across live owners, including retained readers', async () => {
    const MiB = 1024 ** 2;
    const child = await holdArchive(16 * MiB);
    try {
      const padding = path.join(privateDomain(), 'unknown-preserved-file');
      writeFileSync(padding, '');
      truncateSync(padding, 997 * MiB);
      run(`const spool = new EvidenceSpool();
        assert.throws(() => spool.write(Buffer.alloc(${8 * MiB})), { name: 'EvidenceBudgetError' });
        spool.dispose();`);
      expect(archives()).toHaveLength(1);
      await child.finish();
      run(`const spool = new EvidenceSpool();
        const shard = spool.write(Buffer.alloc(${14 * MiB}));
        assert.equal(shard.byteLength, ${14 * MiB});
        const duplicate = spool.write(Buffer.alloc(${14 * MiB}));
        duplicate.verify();
        assert.throws(() => spool.write(Buffer.alloc(${14 * MiB}, 1)), { name: 'EvidenceBudgetError' });
        spool.dispose();`);
      expect(archives()).toEqual([]);
      expect(existsSync(padding)).toBe(true);
    } finally {
      await child.stop();
    }
  });

  it('leaves an unrelated read-only checkout untouched and fails on unavailable temporary storage', () => {
    const workspace = path.join(fixture.sandbox, 'workspace');
    const state = path.join(workspace, '.limina');
    mkdirSync(state, { recursive: true });
    const existing = path.join(state, 'index.json');
    writeFileSync(existing, 'persistent');
    chmodSync(workspace, 0o500);
    chmodSync(state, 0o500);
    try {
      run(writeAndDispose, fixture.staging, workspace);
      const unavailable = `const spool = new EvidenceSpool();
        assert.throws(() => spool.write(Buffer.from('cannot stage')));
        spool.dispose();`;
      run(unavailable, existing, workspace);
      if (process.platform !== 'win32' && process.getuid?.() !== 0)
        run(unavailable, state, workspace);
      expect(readdirSync(workspace)).toEqual(['.limina']);
      expect(readdirSync(state)).toEqual(['index.json']);
      expect(readFileSync(existing, 'utf8')).toBe('persistent');
    } finally {
      chmodSync(state, 0o700);
      chmodSync(workspace, 0o700);
    }
  });
});
