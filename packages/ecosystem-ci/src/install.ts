import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { candidateLock } from './lock.ts';
import { managerCommand } from './manager.ts';
import type { Project } from './projects.ts';

function verifyInstallation(
  root: string,
  release: string,
  candidate?: string,
): void {
  const installed = path.join(root, 'node_modules/limina');
  const manifest: { name: string; version: string; bin?: { limina?: string } } =
    JSON.parse(readFileSync(path.join(installed, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'limina');
  assert.equal(
    manifest.bin?.limina,
    './bin/limina.js',
    'Missing Limina executable',
  );
  const local = createRequire(path.join(root, 'package.json'));
  assert.equal(
    realpathSync(local.resolve('limina')),
    realpathSync(path.join(installed, 'index.js')),
  );
  const bin = path.join(root, 'node_modules/.bin/limina');
  accessSync(bin, constants.X_OK);
  const target = lstatSync(bin).isSymbolicLink()
    ? bin
    : /^# cmd-shim-target=(.+)$/mu.exec(readFileSync(bin, 'utf8'))?.[1];
  assert.ok(target, 'Missing pnpm shim target');
  const targetFile = path.resolve(path.dirname(bin), target);
  assert.equal(
    realpathSync(targetFile),
    realpathSync(path.join(installed, manifest.bin.limina)),
  );
  if (!candidate) {
    assert.equal(
      manifest.version,
      release,
      'Expected the fixture’s pinned Limina version',
    );
    return;
  }

  const scratch = mkdtempSync(path.join(root, '.verify-limina-'));
  try {
    execFileSync('tar', ['-xzf', candidate, '-C', scratch]);
    const packed = path.join(scratch, 'package');
    const files = readdirSync(packed, {
      withFileTypes: true,
      recursive: true,
    });
    for (const file of files) {
      if (file.isDirectory()) continue;
      const from = path.join(file.parentPath, file.name);
      const name = path.relative(packed, from);
      const destination = path.join(installed, name);
      assert.ok(
        file.isFile() && readFileSync(from).equals(readFileSync(destination)),
        'Installed Limina differs from archive at ' + name,
      );
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function prepareFixture(
  directory: string,
  suite: Project,
  candidate?: string,
): void {
  const root = path.resolve(directory);
  assert.ok(
    !existsSync(path.join(root, 'node_modules')),
    'Expected a fresh fixture checkout',
  );
  if (suite === 'astro')
    assert.equal(
      process.versions.node.split('.', 1)[0],
      '24',
      'Astro requires Node 24',
    );
  const isNpm = suite === 'typescript';
  const manifestPath = path.join(root, 'package.json');
  const manifest: {
    packageManager: string;
    devDependencies: { limina: string };
  } = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.match(
    manifest.packageManager,
    isNpm
      ? /^npm@\d+\.\d+\.\d+(\+sha\d+\.[\da-f]+)?$/u
      : /^pnpm@\d+\.\d+\.\d+(\+sha\d+\.[\da-f]+)?$/u,
  );
  const pin = manifest.devDependencies.limina;
  const release =
    pin === 'https://pkg.pr.new/senaoxi/limina@0545466' ? '0.6.0' : pin;
  assert.match(release, /^\d+\.\d+\.\d+$/u, 'Expected a pinned Limina version');
  const lockPath = path.join(
    root,
    isNpm ? 'package-lock.json' : 'pnpm-lock.yaml',
  );
  const frozen = readFileSync(lockPath, 'utf8');
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    COREPACK_DEFAULT_TO_LATEST: '0',
    COREPACK_ENABLE_AUTO_PIN: '0',
  };
  const pm = (...arguments_: string[]): void => {
    const [tool, ...argv] = managerCommand(manifest.packageManager, arguments_);
    execFileSync(tool, argv, {
      cwd: root,
      env: environment,
      stdio: 'inherit',
    });
  };
  const flags = ['--ignore-scripts'];
  if (isNpm) flags.push('--legacy-peer-deps');
  if (suite === 'pnpm')
    flags.push('--config.enable-global-virtual-store=false');
  if (!isNpm && environment.PNPM_STORE_PATH)
    flags.push('--store-dir', environment.PNPM_STORE_PATH);
  pm('--version');
  if (candidate !== undefined) {
    assert.ok(
      path.isAbsolute(candidate),
      'Expected an absolute Limina tarball path',
    );
    const archive = readFileSync(candidate);
    const hash = createHash('sha512').update(archive).digest();
    const file = 'limina-' + hash.toString('hex').slice(0, 16) + '.tgz';
    writeFileSync(path.join(root, file), archive, { flag: 'wx' });
    manifest.devDependencies.limina = 'file:' + file;
    writeFileSync(
      manifestPath,
      JSON.stringify(manifest, null, isNpm ? 4 : 2) + '\n',
    );
    if (isNpm) pm('install', '--package-lock-only', ...flags);
    else pm('install', '--lockfile-only', '--no-frozen-lockfile', ...flags);
    const lock = candidateLock(frozen, readFileSync(lockPath, 'utf8'), isNpm);
    assert.ok(
      lock.includes('sha512-' + hash.toString('base64')),
      'Candidate integrity absent from lockfile',
    );
    writeFileSync(lockPath, lock);
  }
  if (isNpm) pm('ci', ...flags);
  else pm('install', '--frozen-lockfile', ...flags);
  verifyInstallation(root, release, candidate);

  switch (suite) {
    case 'typescript': {
      execFileSync(
        process.execPath,
        [
          'scripts/processDiagnosticMessages.mjs',
          'src/compiler/diagnosticMessages.json',
        ],
        { cwd: root, stdio: 'inherit' },
      );

      break;
    }
    case 'astro': {
      pm('run', 'build:ci');
      pm(
        '-r',
        '--filter=astro',
        '--filter=create-astro',
        '--filter=@astrojs/*',
        'exec',
        'sh',
        '-c',
        '[ ! -f tsconfig.build.json ] || tsc -b tsconfig.build.json',
      );

      break;
    }
    case 'xyflow': {
      pm('--filter', '@xyflow/system', 'run', 'build');
      pm('--filter', '@xyflow/svelte', 'exec', 'svelte-kit', 'sync');

      break;
    }
  }
}
