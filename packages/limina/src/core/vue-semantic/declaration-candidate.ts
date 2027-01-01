import type { VueProjectSemanticIdentity } from '#checkers';
import {
  readAnalysisFileDigest,
  readAnalysisInput,
} from '#utils/analysis-input';
import { compareCodeUnits } from '#utils/collections';
import {
  availableEvidenceMemoryBytes,
  EvidenceBudgetError,
  type EvidenceReservation,
  reserveEvidenceBytes,
} from '#utils/evidence-budget';
import {
  hasActivePathBindingReplay,
  PathBindingReplay,
} from '#utils/path-binding';
import { requestSignal, requireCallerEnvironment } from '#utils/request-signal';
import { isPlainRecord } from '#utils/values';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { z } from 'zod';
import { currentIncrementalTrace } from '../../application/analysis/incremental-trace';
import { currentProfile } from '../../application/analysis/observability';
import { resolveVueSemanticToolchain } from '../../checker/vue-semantic-toolchain';
import type { NativeFileIdentity } from '../../domain/analysis/native-coverage';
import { isPublishedNativeData } from '../../domain/analysis/native-evidence-freeze';
import {
  type EpochInputReplay,
  EpochInputs,
} from '../analysis-cache/epoch-inputs';
import {
  DirectoryChildrenReplay,
  hasActiveDirectoryChildrenReplay,
} from '../analysis-cache/negative-probe';
import {
  type VueCandidateCache,
  vueCandidateHistory,
} from '../analysis-cache/vue-candidate';
import {
  observeAsyncWork,
  observeWork,
  profileContextScope,
} from '../analysis-profile';
import {
  type DeclarationCandidateInput,
  type DeclarationCandidateObservation,
  declarationCandidateRequests,
  DeclarationObservationUnavailable,
} from '../declaration-governance/candidate';
import { declarationCandidateRequestSchema } from '../declaration-governance/schema';
import { compilerPathPolicy } from '../typescript-semantic/compiler-path-key';
import {
  hasSameNativeFileBinding,
  nativeFingerprint,
  observeNativeFileIdentity,
} from '../typescript-semantic/native-file-identity';
import { observedResolutionHost } from '../typescript-semantic/observed-resolution-host';
import { reserveProgram } from '../typescript-semantic/program-budget';
import { withVirtualResolutionFiles } from '../typescript-semantic/virtual-resolution-host';
import {
  pluginResolutionsSchema,
  retainVuePluginResolutions,
} from './candidate-plugin-modules';
import { runPooledVueCandidateJob } from './candidate-pool';
import {
  vueCandidateWorkerBootstrap,
  vueCandidateWorkerRequest,
} from './candidate-worker';

const text = z.string();
const readSchema = z.tuple([text, text]);
const sourceSchema = z.object({ file: text, defaultLibrary: z.boolean() });
const mappingSchema = z.object({
  file: text,
  referenceConfig: text.nullable(),
  declarationOutput: text.nullable(),
  qualified: z.boolean(),
});
const checkSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('file'), file: text, value: z.boolean() }),
  z.object({ kind: z.literal('directory'), file: text, value: z.boolean() }),
  z.object({ kind: z.literal('realpath'), file: text, value: text }),
  z.object({
    kind: z.literal('directories'),
    file: text,
    value: z.array(text),
  }),
]);
const observationSchema = z.object({
  overlayReads: z.array(text).optional(),
  checks: z.array(checkSchema),
  pluginResolutions: pluginResolutionsSchema,
  reads: z.array(readSchema),
  compilerVersion: text,
  contextId: text,
  sources: z.array(sourceSchema),
  mappings: z.array(mappingSchema),
  requests: z.array(declarationCandidateRequestSchema),
});
const programWorkSchema = z
  .object({
    attempts: z.number().int().nonnegative(),
    created: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    elapsedUs: z.number().int().nonnegative(),
  })
  .refine(({ attempts, created, failed }) => attempts === created + failed);

function recordCandidateProgramWork(
  config: string,
  prepared: ReturnType<typeof prepareVueCompilerContext>,
  result: VueWorkerProcessResult,
  durationMs: number,
): void {
  const { observer, purpose } = prepared;
  const trace = currentIncrementalTrace();
  if (!trace && !observer) return;
  let decoded: unknown;
  try {
    decoded = JSON.parse(result.stderr);
  } catch {
    decoded = undefined;
  }
  const work = programWorkSchema.safeParse(decoded);
  // A worker can attempt zero, one or several Programs. The process timer
  // includes compiler time. Never derive a Program count from a launch.
  trace?.emit({
    kind: 'vue-worker',
    config: trace.path(config),
    purpose,
    outcome: result.error || result.status !== 0 ? 'failed' : 'completed',
    durationUs: Math.round(durationMs * 1000),
    programs: work.success ? work.data : null,
  });
  if (!observer) return;
  const scope = prepared.scope ?? observer.currentScope;
  if (!work.success) {
    observer.metric(
      'vue-declaration-candidate-program-observation-unavailable',
      scope,
      'calls',
      1,
    );
    return;
  }
  const { attempts, created, failed, elapsedUs } = work.data;
  observer.metric(
    'vue-declaration-candidate-program-attempts',
    scope,
    'calls',
    attempts,
  );
  observer.metric(
    'vue-declaration-candidate-program-created',
    scope,
    'calls',
    created,
  );
  observer.metric(
    'vue-declaration-candidate-program-failed',
    scope,
    'calls',
    failed,
  );
  observer.metric(
    'vue-declaration-candidate-program-elapsed',
    scope,
    'us',
    elapsedUs,
  );
}

function buildDeclarationCandidateObservation(
  input: DeclarationCandidateInput,
  observed: ObservedVueCompilerResult,
): DeclarationCandidateObservation {
  const { data, executionEntry, toolchain } = observed;
  const fileKey = compilerPathPolicy(toolchain.tsModule, {
    getCurrentDirectory: () => path.dirname(input.sourceConfig),
    getCanonicalFileName: toolchain.tsModule.createCompilerHost(
      input.parsed.options,
    ).getCanonicalFileName,
  }).key;
  const requests = declarationCandidateRequests(
    input.declarations,
    data.requests,
    fileKey,
  );
  if (requests.some((request) => request.resolutionState === 'unavailable'))
    throw new DeclarationObservationUnavailable(
      'Vue declaration candidate has an unavailable compiler request.',
    );
  return {
    ...data,
    authority: {
      checker: input.checker,
      adapter: 'vue-cli-declaration-candidate-v1',
      executionEntry,
      toolchain: nativeFingerprint([toolchain.paths, toolchain.versions]),
    },
    requests,
  };
}

export function observeVueDeclarationCandidate(
  input: DeclarationCandidateInput,
  executionInputs?: EpochInputs,
): DeclarationCandidateObservation {
  return buildDeclarationCandidateObservation(
    input,
    observeVueCompiler(input, 'declaration-candidate', executionInputs),
  );
}

type VueCompilerInput = Pick<
  DeclarationCandidateInput,
  | 'checker'
  | 'sourceConfig'
  | 'generatedConfig'
  | 'executionRoot'
  | 'executionIdentity'
  | 'parsed'
  | 'files'
  | 'coverage'
  | 'configs'
  | 'metrics'
>;

export async function observeVueProducerOutputMappings(
  input: Omit<VueCompilerInput, 'executionIdentity' | 'metrics'> & {
    referenceInputs: readonly string[];
  },
  cache?: VueCandidateCache,
): Promise<DeclarationCandidateObservation['mappings']> {
  // Only pre-build planning can supply a qualified history. Receipt issue
  // after the checker runs always observes a new compiler mapping.
  const job = prepareVueCompilerJob(
    { ...input, declarations: [], requiresDelegationProof: false },
    'producer-output-mapping',
    undefined,
    cache,
  );
  return job.finalize(await job.runProcess()).data.mappings;
}

type VueCompilerRequestInput = VueCompilerInput &
  Pick<
    DeclarationCandidateInput,
    | 'declarations'
    | 'admissibleDeclarations'
    | 'referenceInputs'
    | 'requiresDelegationProof'
  >;

type VueCompilerPurpose =
  | 'declaration-candidate'
  | 'generated-execution-input'
  | 'producer-output-mapping';

interface VueWorkerProcessResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly status: number | null;
  readonly error?: Error;
}

interface ObservedVueCompilerResult {
  readonly data: z.infer<typeof observationSchema>;
  readonly executionEntry: string;
  readonly toolchain: ReturnType<typeof resolveVueSemanticToolchain>;
}

export interface VueCandidateProcessJob<TResult> {
  runProcess(): Promise<VueWorkerProcessResult>;
  finalize(
    result: VueWorkerProcessResult,
    members?: VueMemberBindingReplay,
  ): TResult;
}

const VUE_CANDIDATE_MAX_BUFFER = 32 * 1024 * 1024;

export function prepareVueDeclarationCandidateJob(
  input: DeclarationCandidateInput,
  executionInputs?: EpochInputs,
  cache?: VueCandidateCache,
): VueCandidateProcessJob<DeclarationCandidateObservation> {
  const job = prepareVueCompilerJob(
    input,
    'declaration-candidate',
    executionInputs,
    cache,
  );
  return {
    runProcess: job.runProcess,
    finalize: (result, members) =>
      buildDeclarationCandidateObservation(
        input,
        job.finalize(result, members),
      ),
  };
}

export function prepareVueGeneratedExecutionInputsJob(
  input: VueCompilerInput,
  inputs: EpochInputs,
): VueCandidateProcessJob<void> {
  const job = prepareVueCompilerJob(
    { ...input, declarations: [], requiresDelegationProof: false },
    'generated-execution-input',
    inputs,
  );
  return {
    runProcess: job.runProcess,
    finalize: (result, members) => {
      job.finalize(result, members);
    },
  };
}

type VueWorkerOutcome =
  | { readonly kind: 'ok'; readonly value: VueWorkerProcessResult }
  | { readonly kind: 'error'; readonly error: unknown };

function vueCandidateConcurrency(jobCount: number): number {
  const budgetSlots = Math.floor(
    availableEvidenceMemoryBytes() / (256 * 1024 ** 2),
  );
  // A warm pooled worker completes each follow-up job in ~60-150ms while a
  // second cold worker pays ~2s+ of Node/vue-tsc/lib.dom startup cost. Keep
  // moderate batches on one warm worker and scale to two for larger batches.
  const targetWorkers = jobCount > 12 ? 2 : 1;
  return Math.max(1, Math.min(targetWorkers, jobCount, budgetSlots));
}

export async function runVueCandidateJobsConcurrently(
  jobs: readonly VueCandidateProcessJob<unknown>[],
): Promise<VueWorkerOutcome[]> {
  const results: VueWorkerOutcome[] = Array.from({ length: jobs.length });
  if (jobs.length === 0) return results;
  const signal = requestSignal();
  signal?.throwIfAborted();
  const maxConcurrency = vueCandidateConcurrency(jobs.length);
  let nextIndex = 0;
  let inFlight = 0;
  const retrySequential: number[] = [];
  const worker = async () => {
    while (nextIndex < jobs.length) {
      if (signal?.aborted) break;
      const index = nextIndex;
      nextIndex += 1;
      inFlight += 1;
      try {
        results[index] = {
          kind: 'ok',
          value: await jobs[index]!.runProcess(),
        };
      } catch (error) {
        if (
          !signal?.aborted &&
          error instanceof EvidenceBudgetError &&
          inFlight > 1
        ) {
          retrySequential.push(index);
        } else {
          results[index] = { kind: 'error', error };
        }
      } finally {
        inFlight -= 1;
      }
    }
  };
  await Promise.all(Array.from({ length: maxConcurrency }, () => worker()));
  signal?.throwIfAborted();
  for (const index of retrySequential) {
    signal?.throwIfAborted();
    try {
      results[index] = {
        kind: 'ok',
        value: await jobs[index]!.runProcess(),
      };
    } catch (error) {
      results[index] = { kind: 'error', error };
    }
  }
  signal?.throwIfAborted();
  return results;
}

function toAbortError(reason: unknown): Error {
  return reason instanceof Error
    ? reason
    : new Error(String(reason ?? 'Aborted'));
}

function spawnVueCandidateProcessAsync(options: {
  cwd: string;
  payload: string;
  maxBuffer: number;
}): Promise<VueWorkerProcessResult> {
  const signal = requestSignal();
  if (signal?.aborted) {
    return Promise.resolve({
      stdout: '',
      stderr: '',
      status: null,
      error: toAbortError(signal.reason),
    });
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', vueCandidateWorkerBootstrap], {
      cwd: options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let failure: Error | undefined;
    let isSettled = false;

    const fail = (error: Error) => {
      failure ??= error;
      if (!child.killed) child.kill();
    };

    const onAbort = () => {
      fail(toAbortError(signal?.reason));
    };

    const finish = (status: number | null) => {
      if (isSettled) return;
      isSettled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        status,
        error: failure,
      });
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > options.maxBuffer) {
        fail(new Error('stdout maxBuffer length exceeded'));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > options.maxBuffer) {
        fail(new Error('stderr maxBuffer length exceeded'));
        return;
      }
      stderrChunks.push(chunk);
    });
    child.stdin.on('error', () => {
      // Ignore EPIPE if the child exits before consuming all stdin.
    });
    child.on('error', (error) => {
      failure ??= error;
      finish(null);
    });
    child.on('close', (code) => {
      finish(code);
    });
    child.stdin.end(vueCandidateWorkerRequest(options.payload), 'utf8');
  });
}

function prepareVueCompilerContext(
  input: VueCompilerRequestInput,
  purpose: VueCompilerPurpose,
  executionInputs?: EpochInputs,
) {
  const toolchain = resolveVueSemanticToolchain(
    input.executionRoot ?? path.dirname(input.sourceConfig),
  );
  if (toolchain.adapter.kind !== 'supported')
    throw new DeclarationObservationUnavailable(toolchain.adapter.reason);
  if (input.requiresDelegationProof)
    assertVueDeclarationDelegationQualified(input.executionIdentity);
  const plugins =
    input.executionIdentity === undefined
      ? []
      : configuredPluginRequests(input.executionIdentity);
  if (plugins.length > 0) requireCallerEnvironment();
  const referenceInputs = input.referenceInputs ?? [];
  const isMappingOnly =
    input.declarations.length === 0 &&
    referenceInputs.length > 0 &&
    (executionInputs === undefined || plugins.length === 0);
  const executionEntry = createRequire(toolchain.paths.vueTsc).resolve(
    'vue-tsc/bin/vue-tsc.js',
  );
  const observer = currentProfile();
  const scope =
    purpose === 'producer-output-mapping'
      ? undefined
      : profileContextScope(observer, {
          instance: input,
          configPath: input.sourceConfig,
          checker: input.checker,
          provider: 'vue',
          role: purpose,
        });
  const isTrackOverlay = purpose === 'producer-output-mapping' && isMappingOnly;
  const cacheRequest = {
    trackOverlay: isTrackOverlay,
    vueTsc: toolchain.paths.vueTsc,
    pluginRequests: plugins,
    expectPlugin:
      isPlainRecord(input.executionIdentity?.vueOptions) &&
      Array.isArray(input.executionIdentity.vueOptions.plugins) &&
      input.executionIdentity.vueOptions.plugins.length > 0,
    generatedConfig: input.generatedConfig,
    sourceConfig: input.sourceConfig,
    buildInfoFile: input.parsed.options.tsBuildInfoFile,
    // Parallel staging may finish in a different order for identical files.
    // Stabilize only the overlay. Reference and root order remain significant.
    files:
      (purpose === 'declaration-candidate' ||
        purpose === 'producer-output-mapping') &&
      plugins.length === 0
        ? [...input.files].sort(([a], [b]) => compareCodeUnits(a, b))
        : [...input.files],
    declarations: input.declarations,
    admissibleDeclarations: input.admissibleDeclarations,
    referenceInputs,
    configs:
      purpose === 'producer-output-mapping'
        ? [...input.configs].sort(compareCodeUnits)
        : input.configs,
    // The mapping-only Program reads configurations. The parent still
    // rechecks member bindings at the observation handoff.
    coverage: isMappingOnly ? undefined : input.coverage,
  };
  // `profile` only toggles stderr program-timing output and never changes the
  // worker's compiler observation on stdout; keep it out of the cache identity.
  const request = {
    ...cacheRequest,
    profile: observer !== undefined || currentIncrementalTrace() !== undefined,
  };
  return {
    canPool:
      !cacheRequest.expectPlugin && cacheRequest.pluginRequests.length === 0,
    cwd: path.dirname(input.sourceConfig),
    executionEntry,
    identityPayload: JSON.stringify(cacheRequest),
    isMappingOnly,
    observer,
    payload: JSON.stringify(request),
    purpose,
    // The mapping worker observes the whole namespace, but reads only
    // some of its contents. The manifest carries a new receipt every run.
    overlay: isTrackOverlay
      ? {
          files: input.files,
          namespace: JSON.stringify({
            ...cacheRequest,
            files: cacheRequest.files.map(([file]) => file),
          }),
        }
      : undefined,
    scope,
    toolchain,
  };
}

function finalizeVueCompilerObservation(
  input: VueCompilerRequestInput,
  prepared: ReturnType<typeof prepareVueCompilerContext>,
  result: VueWorkerProcessResult,
  executionInputs?: EpochInputs,
  workerReads?: EpochInputs,
  replay?: EpochInputReplay,
  members?: VueMemberBindingReplay,
): ObservedVueCompilerResult {
  const { executionEntry, toolchain } = prepared;
  let decoded: unknown;
  try {
    decoded = JSON.parse(result.stdout);
  } catch {
    throw new DeclarationObservationUnavailable(
      'Vue candidate returned invalid JSON.',
    );
  }
  const parsed = observationSchema.safeParse(decoded);
  if (!parsed.success)
    throw new DeclarationObservationUnavailable(
      'Invalid Vue declaration candidate observation.',
    );
  if (parsed.data.compilerVersion !== toolchain.tsModule.version)
    throw new DeclarationObservationUnavailable(
      `Vue compiler version changed during observation: expected ${toolchain.tsModule.version}, observed ${parsed.data.compilerVersion}.`,
    );
  if (executionInputs !== undefined) {
    retainVuePluginResolutions(
      executionInputs,
      input.generatedConfig,
      input.sourceConfig,
      parsed.data.pluginResolutions,
    );
  }
  const verifyWorker = () => {
    for (const [file, expected] of parsed.data.reads) {
      const read = () =>
        replay?.observeVerifiedDigest(file) ?? readAnalysisFileDigest(file);
      const digest =
        executionInputs === undefined ? read() : executionInputs.collect(read);
      if (digest !== expected)
        throw new DeclarationObservationUnavailable(
          `Vue candidate input changed during observation: ${file}`,
        );
    }
    const host = withVirtualResolutionFiles(
      observedResolutionHost(toolchain.tsModule, input.generatedConfig),
      input.files,
    );
    for (const check of parsed.data.checks) {
      const readLookup = () => {
        switch (check.kind) {
          case 'file': {
            return host.fileExists(check.file);
          }
          case 'directory': {
            return host.directoryExists!(check.file);
          }
          case 'realpath': {
            return host.realpath!(check.file);
          }
          case 'directories': {
            return host.getDirectories!(check.file);
          }
          default: {
            throw new DeclarationObservationUnavailable(
              'Unknown candidate lookup.',
            );
          }
        }
      };
      const actual =
        executionInputs === undefined
          ? readLookup()
          : executionInputs.collect(readLookup);
      if (JSON.stringify(actual) !== JSON.stringify(check.value))
        throw new DeclarationObservationUnavailable(
          `Vue candidate lookup changed: ${check.file}`,
        );
    }
  };
  const verifyObservations = () => {
    if (workerReads) workerReads.collect(verifyWorker);
    else verifyWorker();
    // The current member inventory is checked for each handoff. It is not
    // input to the worker replay and can cover thousands of unrelated roots.
    if (members) members.verify(input.coverage);
    else assertCurrentMemberBindings(input.coverage);
  };
  const inBindings = () =>
    hasActivePathBindingReplay(true)
      ? verifyObservations()
      : new PathBindingReplay({ reuseLeafBindings: true }).run(
          verifyObservations,
        );
  if (hasActiveDirectoryChildrenReplay()) inBindings();
  else new DirectoryChildrenReplay().run(inBindings);
  return { data: parsed.data, executionEntry, toolchain };
}

function recordVueWorkerResult(
  input: VueCompilerRequestInput,
  prepared: ReturnType<typeof prepareVueCompilerContext>,
  result: VueWorkerProcessResult,
  start: number,
): VueWorkerProcessResult {
  const durationMs = performance.now() - start;
  recordCandidateProgramWork(input.sourceConfig, prepared, result, durationMs);
  input.metrics?.record({
    name: 'bounded-program-create',
    count: 1,
    durationMs,
  });
  requestSignal()?.throwIfAborted();
  if (result.error || result.status !== 0)
    throw new DeclarationObservationUnavailable(
      `Vue declaration candidate failed: ${result.error?.message ?? result.stdout ?? result.stderr}`,
    );
  return result;
}

function prepareVueCompilerJob(
  input: VueCompilerRequestInput,
  purpose: VueCompilerPurpose,
  executionInputs?: EpochInputs,
  cache?: VueCandidateCache,
): VueCandidateProcessJob<ObservedVueCompilerResult> {
  const prepared = prepareVueCompilerContext(input, purpose, executionInputs);
  const history =
    cache &&
    ((purpose === 'producer-output-mapping' && prepared.isMappingOnly) ||
      (input.executionIdentity &&
        !hasVueCandidatePlugins(input.executionIdentity)))
      ? vueCandidateHistory(cache, prepared, input.generatedConfig)
      : undefined;
  let isReused = false;
  return {
    async runProcess() {
      const stdout =
        history &&
        observeWork(
          prepared.observer,
          purpose === 'producer-output-mapping'
            ? 'vue-producer-output-mapping-replay'
            : 'vue-declaration-candidate-replay',
          () => history.read(),
        );
      isReused = stdout !== undefined;
      if (stdout !== undefined) return { stdout, stderr: '', status: 0 };
      const start = performance.now();
      const program = reserveProgram(
        input.parsed.fileNames,
        input.files,
        prepared.isMappingOnly,
      );
      let worker: EvidenceReservation | undefined;
      let output: EvidenceReservation | undefined;
      try {
        if (program !== undefined) {
          worker = reserveEvidenceBytes('process', 512 * 1024 ** 2);
          output = reserveEvidenceBytes('buffer', 4 * VUE_CANDIDATE_MAX_BUFFER);
        }
        const result = await observeAsyncWork(
          prepared.observer,
          `vue-${purpose}-process`,
          async () =>
            recordVueWorkerResult(
              input,
              prepared,
              await (prepared.canPool
                ? runPooledVueCandidateJob({
                    vueTscPath: prepared.toolchain.paths.vueTsc,
                    cwd: prepared.cwd,
                    payload: prepared.payload,
                    maxBuffer: VUE_CANDIDATE_MAX_BUFFER,
                  })
                : spawnVueCandidateProcessAsync({
                    cwd: prepared.cwd,
                    payload: prepared.payload,
                    maxBuffer: VUE_CANDIDATE_MAX_BUFFER,
                  })),
              start,
            ),
          undefined,
          prepared.scope,
        );
        output?.resize(12 * result.stdout.length + 2 * result.stderr.length);
        return result;
      } finally {
        output?.release();
        worker?.release();
        program?.release();
      }
    },
    finalize(result, members) {
      const reads = history && !isReused ? new EpochInputs() : undefined;
      const observed = finalizeVueCompilerObservation(
        input,
        prepared,
        result,
        executionInputs,
        reads,
        isReused ? cache?.replay : undefined,
        members,
      );
      if (reads && observed.data.pluginResolutions.length === 0)
        history?.retain(result.stdout, reads, observed.data.overlayReads);
      return observed;
    },
  };
}

function observeVueCompiler(
  input: VueCompilerRequestInput,
  purpose: VueCompilerPurpose,
  executionInputs?: EpochInputs,
): ObservedVueCompilerResult {
  const prepared = prepareVueCompilerContext(input, purpose, executionInputs);
  const start = performance.now();
  const program = reserveProgram(
    input.parsed.fileNames,
    input.files,
    prepared.isMappingOnly,
  );
  let worker: EvidenceReservation | undefined;
  let output: EvidenceReservation | undefined;
  try {
    if (program !== undefined) {
      worker = reserveEvidenceBytes('process', 512 * 1024 ** 2);
      output = reserveEvidenceBytes('buffer', 4 * VUE_CANDIDATE_MAX_BUFFER);
    }
    const result = observeWork(
      prepared.observer,
      `vue-${purpose}-process`,
      () => {
        const spawned = spawnSync(
          process.execPath,
          ['-e', vueCandidateWorkerBootstrap],
          {
            cwd: prepared.cwd,
            input: vueCandidateWorkerRequest(prepared.payload),
            encoding: 'utf8',
            maxBuffer: VUE_CANDIDATE_MAX_BUFFER,
          },
        );
        return recordVueWorkerResult(input, prepared, spawned, start);
      },
      prepared.scope,
    );
    output?.resize(12 * result.stdout.length + 2 * result.stderr.length);
    return finalizeVueCompilerObservation(
      input,
      prepared,
      result,
      executionInputs,
    );
  } finally {
    output?.release();
    worker?.release();
    program?.release();
  }
}

// One synchronous batch of completed workers can share an immutable Coverage
// inventory. Each candidate still receives the complete set of physical reads.
export class VueMemberBindingReplay {
  readonly #verified = new WeakMap<
    DeclarationCandidateInput['coverage'],
    EpochInputs
  >();

  verify(coverage: DeclarationCandidateInput['coverage']): void {
    if (!isPublishedNativeData(coverage)) {
      assertCurrentMemberBindings(coverage);
      return;
    }
    const previous = this.#verified.get(coverage);
    if (previous) {
      previous.publish();
      return;
    }
    const reads = new EpochInputs();
    reads.collect(() => assertCurrentMemberBindings(coverage));
    this.#verified.set(coverage, reads);
  }
}

function assertCurrentMemberBindings(
  coverage: DeclarationCandidateInput['coverage'],
): void {
  const verify = () => {
    const checked = new Map<string, NativeFileIdentity>();
    for (const config of coverage.configurations) {
      if (config.state !== 'enumerated') continue;
      for (const member of config.members) {
        if (member.physical.state !== 'verified') continue;
        let current = checked.get(member.lexicalPath);
        if (current === undefined) {
          current = observeNativeFileIdentity(
            member.lexicalPath,
            coverage.inputVersion,
          );
          checked.set(member.lexicalPath, current);
        }
        if (
          member.physical.inputVersion !== coverage.inputVersion ||
          current.physical.state !== 'verified' ||
          !hasSameNativeFileBinding(member, current)
        )
          throw new DeclarationObservationUnavailable(
            `Vue candidate binding changed: ${member.lexicalPath}`,
          );
      }
    }
  };
  if (hasActivePathBindingReplay(true)) verify();
  else new PathBindingReplay({ reuseLeafBindings: true }).run(verify);
}

function configPlugins(
  identity: VueProjectSemanticIdentity,
  filePath: string,
): unknown {
  const content =
    identity.virtualFiles.get(filePath) ??
    readAnalysisInput(filePath, () => readFileSync(filePath, 'utf8'));
  const parsed = identity.toolchain.tsModule.parseConfigFileTextToJson(
    filePath,
    content,
  );
  return parsed.error === undefined
    ? parsed.config?.vueCompilerOptions?.plugins
    : null;
}

function configuredPluginRequests(
  identity: VueProjectSemanticIdentity,
): [string, string][] {
  const result: [string, string][] = [];
  for (const { filePath } of identity.configClosure) {
    const plugins = configPlugins(identity, filePath);
    if (!Array.isArray(plugins)) continue;
    for (const plugin of plugins) {
      const name = typeof plugin === 'string' ? plugin : plugin?.name;
      if (typeof name === 'string') result.push([path.dirname(filePath), name]);
    }
  }
  return result;
}

export function hasVueCandidatePlugins(
  identity: VueProjectSemanticIdentity | undefined,
): boolean {
  if (identity === undefined) return false;
  const hasPlugins = (plugins: unknown) =>
    plugins !== undefined && (!Array.isArray(plugins) || plugins.length > 0);
  return (
    !isPlainRecord(identity.vueOptions) ||
    hasPlugins(identity.vueOptions.plugins) ||
    identity.configClosure.some(({ filePath }) =>
      hasPlugins(configPlugins(identity, filePath)),
    )
  );
}

export function assertVueDeclarationDelegationQualified(
  identity: VueProjectSemanticIdentity | undefined,
): void {
  if (identity === undefined || hasVueCandidatePlugins(identity))
    // Arbitrary plugin filesystem/environment reads have no qualified input
    // receipt yet. Preserve local plugin analysis, but do not delegate its
    // checking responsibility using only the CompilerHost observation fence.
    throw new DeclarationObservationUnavailable(
      'Vue declaration delegation with custom plugins lacks input provenance qualification.',
    );
}
