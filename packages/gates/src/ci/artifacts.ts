import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  artifactName,
  files,
  jobName,
  nativeJob,
  selected,
} from './contract.ts';
import { executionOrigin } from './evidence.ts';
import { assertHead, lockHash } from './git.ts';
import type { GitHub } from './github.ts';
import {
  digest,
  hashObject,
  invariant,
  outputs,
  positiveInteger,
  readJson,
  writeJson,
} from './io.ts';
import type { ApiArtifact, ApiJob, ArtifactManifest, Plan } from './types.ts';

function pnpmVersion(): string {
  // pnpm.cmd needs a shell on Windows; the command has no external arguments or input.
  return execFileSync(
    process.platform === 'win32' ? 'cmd.exe' : 'pnpm',
    process.platform === 'win32'
      ? ['/d', '/s', '/c', 'pnpm --version']
      : ['--version'],
    { encoding: 'utf8', timeout: 30_000 },
  ).trim();
}
// Hash and copy the bytes of the opened regular file. Check the directory
// entry against that handle even on platforms without O_NOFOLLOW.
export function readArtifactFile(file: string) {
  const flags =
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
  const fd = openSync(file, flags);
  try {
    const stat = fstatSync(fd);
    const entry = lstatSync(file);
    invariant(
      stat.isFile() &&
        entry.isFile() &&
        stat.dev === entry.dev &&
        stat.ino === entry.ino,
      'Artifact entry changed or is not a regular file',
    );
    return { bytes: readFileSync(fd), mode: stat.mode & 0o777 };
  } finally {
    closeSync(fd);
  }
}
function inventory(
  directory: string,
  prefix = '',
): { path: string; hash: string; mode: number }[] {
  const result: { path: string; hash: string; mode: number }[] = [];
  const entries = readdirSync(path.join(directory, prefix), {
    withFileTypes: true,
  }).sort((left, right) =>
    left.name < right.name ? -1 : Number(left.name > right.name),
  );
  for (const entry of entries) {
    const relative = prefix ? prefix + '/' + entry.name : entry.name;
    invariant(!entry.isSymbolicLink(), 'Artifact symlinks are not admitted');
    if (entry.isDirectory()) result.push(...inventory(directory, relative));
    else {
      invariant(entry.isFile(), 'Unsupported artifact entry');
      const { bytes, mode } = readArtifactFile(path.join(directory, relative));
      result.push({ path: relative, hash: digest(bytes), mode });
    }
  }
  return result;
}
const nativePackages = ['gates', 'build-tools', 'limina', 'migrate'];
function isAllowed(name: string): boolean {
  return (
    name
      .split('/')
      .every(
        (part) =>
          !(!part || part === '.' || part === '..' || part.includes('\\')),
      ) &&
    nativePackages.some((package_) =>
      name.startsWith('packages/' + package_ + '/dist/'),
    )
  );
}
function copy(
  source: string,
  destination: string,
  entries: ArtifactManifest['files'],
): void {
  for (const entry of entries) {
    const target = path.join(destination, entry.path);
    mkdirSync(path.dirname(target), { recursive: true });
    const { bytes } = readArtifactFile(path.join(source, entry.path));
    invariant(digest(bytes) === entry.hash, 'Artifact changed before copying');
    writeFileSync(target, bytes);
    if (process.platform !== 'win32') chmodSync(target, entry.mode);
  }
}
function uploadName(manifest: ArtifactManifest): string {
  const { kind, producerAttempt, tuple, digest } = manifest;
  return artifactName(kind, producerAttempt, tuple) + '-' + digest;
}

export function createArtifact(
  plan: Plan,
  kind: ArtifactManifest['kind'],
  job: string,
  tuple: string,
  attempt: number,
): void {
  assertHead(plan.targetSha);
  const runtime = plan.nativeTuples.find((item) => item.key === tuple);
  invariant(
    job === nativeJob &&
      runtime &&
      process.platform === runtime.platform &&
      process.versions.node === runtime.node,
    'Producer runtime mismatch',
  );
  const entries = nativePackages.flatMap((package_) =>
    inventory('packages/' + package_ + '/dist').map((entry) => ({
      ...entry,
      path: 'packages/' + package_ + '/dist/' + entry.path,
    })),
  );
  invariant(
    entries.length > 0 && entries.every((entry) => isAllowed(entry.path)),
    'Invalid artifact inventory',
  );
  rmSync(files.stage, { recursive: true, force: true });
  copy('.', files.stage, entries);
  const manifest: ArtifactManifest = {
    schema: 1,
    kind,
    repository: plan.repository,
    runId: plan.runId,
    producerAttempt: attempt,
    producerJob: job,
    targetSha: plan.targetSha,
    planHash: plan.planHash,
    contractHash: plan.contractHash,
    tuple,
    os: process.platform,
    arch: process.arch,
    node: process.versions.node,
    pnpm: pnpmVersion(),
    lockHash: lockHash(),
    files: entries,
    digest: '',
  };
  manifest.digest = hashObject({ ...manifest, digest: '' });
  writeJson(path.join(files.stage, 'manifest.json'), manifest);
  outputs({ artifact_name: uploadName(manifest) });
}
export interface ArtifactSource {
  id: number;
  selectionHash: string;
  kind: ArtifactManifest['kind'];
  producerAttempt: number;
  producerJob: string;
  tuple: string;
}

// Persist the selected ID and a binding to the full upload name. Restore
// reconstructs that name from the downloaded manifest before copying files.
function nativeSource(
  id: number,
  name: string,
  attempt: number,
  tuple: string,
): ArtifactSource {
  return {
    id,
    selectionHash: hashObject({ id, name }),
    kind: 'native',
    producerAttempt: attempt,
    producerJob: nativeJob,
    tuple,
  };
}

function isExpectedUploadName(name: string, prefix: string): boolean {
  return (
    name.startsWith(prefix) && /^[a-f0-9]{64}$/.test(name.slice(prefix.length))
  );
}

// A running producer cannot have a completed Jobs API record yet. Bind its
// upload action's ID to the exact manifest name passed to that action.
export function ownUpload(
  plan: Plan,
  job: string,
  tuple: string,
  attempt: number,
  id: string,
  name: string,
): ArtifactSource {
  const prefix = artifactName('native', attempt, tuple) + '-';
  invariant(
    job === nativeJob &&
      selected(plan, job, tuple, 'all').includes('smoke') &&
      attempt >= plan.originAttempt &&
      isExpectedUploadName(name, prefix),
    'Unexpected native smoke upload',
  );
  return nativeSource(
    positiveInteger(id, 'uploaded artifact ID'),
    name,
    attempt,
    tuple,
  );
}

// A missing expiry field cannot establish that the artifact is available.
function isUnexpired(expired: unknown): boolean {
  return typeof expired === 'boolean' && !expired;
}

// The upload can finish before the run's artifact list exposes its ID to
// download-artifact. Retry absence only, never substitute another producer.
export async function waitForOwnUpload(
  id: number,
  name: string,
  readArtifacts: () => Promise<ApiArtifact[]>,
  pause: (ms: number) => Promise<void> = delay,
): Promise<void> {
  for (let poll = 0; ; poll++) {
    const matches = (await readArtifacts()).filter(
      (entry) => entry.id === id || entry.name === name,
    );
    if (matches.length > 0) {
      const entry = matches[0]!;
      invariant(
        matches.length === 1 &&
          entry.id === id &&
          entry.name === name &&
          isUnexpired(entry.expired),
        'Unexpected native upload in the run artifact list',
      );
      return;
    }
    invariant(poll < 5, 'Native upload is still unavailable after six reads');
    await pause(500 * 2 ** poll);
  }
}

// A validation runner can finish setup before the producer. Wait only for
// the exact job. Artifact selection below performs a fresh provenance check.
export async function waitForNativeBuild(
  tuple: string,
  readJobs: () => Promise<ApiJob[]>,
  pause: (ms: number) => Promise<void> = delay,
): Promise<void> {
  const name = jobName(nativeJob, tuple);
  for (let poll = 1; ; poll++) {
    const jobs = (await readJobs()).filter((job) => job.name === name);
    invariant(jobs.length <= 1, 'Ambiguous native producer');
    const job = jobs[0];
    if (job?.status === 'completed') {
      invariant(
        job.conclusion === 'success',
        'Own native producer did not succeed',
      );
      return;
    }
    if (!job && poll >= 4) throw new Error('Missing native producer');
    invariant(
      poll < 60,
      'Native producer did not finish within the polling budget',
    );
    if (poll === 1) process.stdout.write('Waiting for ' + name + '\n');
    await pause(Math.min(60_000, 5000 * poll));
  }
}
export async function selectArtifact(
  api: GitHub,
  plan: Plan,
  kind: ArtifactManifest['kind'],
  tuple: string,
): Promise<void> {
  const run = await api.run(plan.runId);
  const attempts = new Map<number, ApiJob[]>();
  // A new full Plan starts a new provenance window. Older partial reruns can
  // fail closed, but a bounded history must never permanently prevent rerun-all.
  for (
    let attempt = Math.max(plan.originAttempt, run.run_attempt - 29);
    attempt <= run.run_attempt;
    attempt++
  )
    attempts.set(attempt, await api.jobs(run.id, attempt));
  const matches = attempts
    .get(run.run_attempt)!
    .filter((job) => job.name === jobName(nativeJob, tuple));
  invariant(
    matches.length === 1 && matches[0]!.conclusion === 'success',
    'Own native producer did not succeed',
  );
  const origin = executionOrigin(matches[0]!, attempts);
  const prefix = artifactName(kind, origin.attempt, tuple) + '-';
  const artifacts = (await api.artifacts(run.id)).filter(
    (entry) =>
      isUnexpired(entry.expired) && isExpectedUploadName(entry.name, prefix),
  );
  invariant(artifacts.length === 1, 'Missing or ambiguous native artifact');
  const artifact = artifacts[0]!;
  // API IDs must already be numeric. Do not coerce a string or boolean
  // into a download target when crossing the API boundary.
  invariant(typeof artifact.id === 'number', 'Invalid artifact ID');
  const source = nativeSource(
    positiveInteger(artifact.id, 'artifact ID'),
    artifact.name,
    origin.attempt,
    tuple,
  );
  writeJson('.reports/ci/artifact-source.json', source);
  outputs({ artifact_id: String(source.id) });
}

export function verifyArtifactSelection(
  source: ArtifactSource,
  manifest: ArtifactManifest,
): void {
  invariant(
    manifest.digest === hashObject({ ...manifest, digest: '' }),
    'Manifest digest mismatch',
  );
  invariant(
    source.selectionHash ===
      hashObject({ id: source.id, name: uploadName(manifest) }),
    'Artifact selection mismatch',
  );
}

export function restoreArtifact(
  plan: Plan,
  source: ArtifactSource,
  directory = files.restored,
): ArtifactManifest {
  assertHead(plan.targetSha);
  const manifest = readJson<ArtifactManifest>(
    path.join(directory, 'manifest.json'),
  );
  invariant(
    manifest.schema === 1 &&
      manifest.kind === 'native' &&
      manifest.kind === source.kind &&
      manifest.producerAttempt === source.producerAttempt &&
      manifest.producerJob === nativeJob &&
      manifest.producerJob === source.producerJob &&
      manifest.tuple === source.tuple,
    'Artifact producer mismatch',
  );
  invariant(
    manifest.repository === plan.repository &&
      manifest.runId === plan.runId &&
      manifest.planHash === plan.planHash &&
      manifest.contractHash === plan.contractHash &&
      manifest.targetSha === plan.targetSha,
    'Artifact plan identity mismatch',
  );
  const tuple = plan.nativeTuples.find((item) => item.key === source.tuple);
  invariant(
    tuple && manifest.node === tuple.node && manifest.os === tuple.platform,
    'Artifact planned tuple mismatch',
  );
  invariant(
    manifest.os === process.platform &&
      manifest.arch === process.arch &&
      manifest.node === process.versions.node &&
      manifest.pnpm === pnpmVersion() &&
      manifest.lockHash === lockHash(),
    'Artifact runtime mismatch',
  );
  verifyArtifactSelection(source, manifest);
  invariant(
    manifest.files.length > 0 &&
      new Set(manifest.files.map((entry) => entry.path)).size ===
        manifest.files.length &&
      manifest.files.every(
        (entry) =>
          isAllowed(entry.path) &&
          Number.isSafeInteger(entry.mode) &&
          entry.mode >= 0 &&
          entry.mode <= 0o777,
      ),
    'Unsafe artifact inventory',
  );
  const actual = inventory(directory).filter(
    (entry) => entry.path !== 'manifest.json',
  );
  invariant(
    hashObject(
      actual
        .map(({ path: name, hash }) => [name, hash])
        .sort((left, right) =>
          String(left) < String(right)
            ? -1
            : Number(String(left) > String(right)),
        ),
    ) ===
      hashObject(
        manifest.files
          .map(({ path: name, hash }) => [name, hash])
          .sort((left, right) =>
            String(left) < String(right)
              ? -1
              : Number(String(left) > String(right)),
          ),
      ),
    'Artifact files or digest mismatch',
  );
  // Download permissions are not authoritative. Restore the recorded producer modes.
  const packages = new Set(
    manifest.files.map((entry) => entry.path.split('/', 2)[1]),
  );
  for (const package_ of packages)
    rmSync(path.join('packages', package_!, 'dist'), {
      recursive: true,
      force: true,
    });
  copy(directory, '.', manifest.files);
  const previous = existsSync('.reports/ci/consumed.json')
    ? readJson<ArtifactManifest[]>('.reports/ci/consumed.json')
    : [];
  writeJson('.reports/ci/consumed.json', [...previous, manifest]);
  return manifest;
}
