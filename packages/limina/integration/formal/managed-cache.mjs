import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { URL } from 'node:url';
import {
  readStoredAnalysisSnapshot,
  writeStoredAnalysisSnapshot,
} from '../../src/__tests__/helpers/analysis-snapshot.ts';
import { loadConfig } from '../../src/config/loader.ts';
import { analysisRecordEntries } from '../../src/core/analysis-cache/record-iteration.ts';
import { nativeAnalysisContexts } from '../../src/core/build-graph/native-analysis-payload.ts';
import { AnalysisCacheStore } from '../../src/preflight/analysis-cache-store.ts';
import { AnalysisCacheController } from '../../src/preflight/analysis-cache.ts';
import { LiminaPreflightManager } from '../../src/preflight/manager.ts';
import { ExecutionAdmission } from '../../src/typecheck/admission/execution-admission.ts';
import { ExecutionInputValidation } from '../../src/typecheck/admission/input-validation.ts';
import { executeCheckerBuildTargets } from '../../src/typecheck/checker/build-execution.ts';
import { createCheckerTarget } from '../../src/typecheck/targets.ts';
import { workflowMode } from '../../src/utils/workflow-mode.ts';

// A fresh caller-owned directory keeps even failed replays inspectable.
assert.ok(process.argv[2], 'provide a new output directory');
mkdirSync(process.argv[2]);
const out = realpathSync.native(process.argv[2]);
const temporary = mkdtempSync(path.join(tmpdir(), 'limina-bridge-'));
const fixture = realpathSync.native(temporary);

async function replayValidationPromotion() {
  const validation = new ExecutionInputValidation();
  return validation.run(async () => {
    const initial = validation.read();
    const completed = await validation.withFresh(async (replay) => replay);
    assert.notEqual(completed, initial);
    assert.equal(validation.read(), completed);

    let failed;
    await assert.rejects(
      validation.withFresh(async (replay) => {
        failed = replay;
        throw new Error('input validation failed');
      }),
      /input validation failed/u,
    );
    assert.ok(failed);
    assert.notEqual(validation.read(), failed);
    assert.notEqual(validation.read(), completed);

    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const pending = validation.withFresh(async (replay) => {
      started.resolve(replay);
      await resume.promise;
    });
    const overtaken = await started.promise;
    validation.invalidate();
    const next = validation.read();
    resume.resolve();
    await pending;
    assert.notEqual(next, overtaken);
    assert.equal(
      validation.read(),
      next,
      'a late pass displaced the current replay',
    );
    return {
      successfulPassPromoted: true,
      failedPassDiscarded: true,
      newerReplayPreserved: true,
    };
  });
}

function replayUnanalyzedRefresh(config, namespace, index, source) {
  const controller = new AnalysisCacheController(config, namespace);
  const previous = controller.cache.previous;
  assert.ok(previous, 'expected a previously published snapshot');
  const sourceInput = Array.from(analysisRecordEntries(previous.inputs)).find(
    ([, input]) => input.path === source && input.kind === 'content',
  );
  assert.ok(sourceInput, 'expected a stored source observation');
  const [inputId, { version: expectedVersion }] = sourceInput;
  const dependency = { inputId, expectedVersion };
  assert.equal(controller.cache.inputs.valid(dependency), true);

  const indexBytes = readFileSync(index);
  controller.refresh();
  assert.equal(controller.cache.previous, previous);
  const sourceBytes = readFileSync(source);
  try {
    appendFileSync(source, '\nexport const staleReplayControl = 1;\n');
    controller.refresh();
    assert.equal(controller.cache.previous, previous);
    assert.equal(controller.cache.inputs.valid(dependency), false);
    assert.deepEqual(readFileSync(index), indexBytes);
  } finally {
    writeFileSync(source, sourceBytes);
  }

  // Change the physical bytes without publishing a new semantic revision.
  const replacement = JSON.stringify(
    JSON.parse(indexBytes.toString('utf8')),
    null,
    2,
  );
  assert.notDeepEqual(Buffer.from(replacement), indexBytes);
  try {
    writeFileSync(index, replacement);
    controller.refresh();
    const reloaded = controller.cache.previous;
    assert.ok(reloaded, 'expected a valid replacement snapshot');
    assert.notEqual(reloaded, previous, 'refresh reused the replaced index');
    assert.equal(reloaded.header.revision, previous.header.revision);
    assert.equal(controller.cache.inputs.valid(dependency), true);
  } finally {
    writeFileSync(index, indexBytes);
  }
  return {
    unchangedIndexReused: true,
    staleSourceObservationRejected: true,
    sameRevisionReplacementReloaded: true,
  };
}

async function replayPermitAfterEvidenceLoss(manager, graph, target) {
  const admission = new ExecutionAdmission(manager, graph, [target]);
  const analysis = graph.dependencyAnalysis;
  const issuedEvidence = analysis.nativeEvidence;
  const remaining = issuedEvidence.filter((entry) =>
    nativeAnalysisContexts(entry).every(
      (context) => context.inputs.config !== target.sourceConfigPath,
    ),
  );
  assert.ok(
    remaining.length < issuedEvidence.length,
    'selected source evidence must be present',
  );
  let wasIssued = false;
  let didLaunch = false;
  try {
    const verdict = await admission.withAuthorizedTarget(
      target,
      'launch',
      async (permit) => {
        wasIssued = true;
        analysis.nativeEvidence = remaining;
        await admission.assertPermit(permit, target, 'launch');
        didLaunch = true;
      },
    );
    assert.equal(wasIssued, true);
    assert.equal(didLaunch, false);
    assert.equal(verdict.state, 'refused');
    assert.equal(verdict.rejection.decision, 'unavailable');
    assert.match(verdict.rejection.diagnostics[0].message, /compilation/iu);
    return {
      issued: wasIssued,
      launched: didLaunch,
      decision: verdict.rejection.decision,
    };
  } finally {
    analysis.nativeEvidence = issuedEvidence;
  }
}

async function replay() {
  cpSync(
    new URL(
      '../../fixtures/detectors/checker/admission-denied-reference/repo/',
      import.meta.url,
    ),
    fixture,
    { recursive: true },
  );
  const file = (n) => path.join(fixture, n);
  const portable = (n) => file(n).split(path.sep).join('/');
  writeFileSync(
    file('pnpm-lock.yaml'),
    "lockfileVersion: '9.0'\nimporters:\n  .: {}\n",
  );
  // The fixture config is plain ESM; avoid involving a TypeScript config loader in the cache oracle.
  renameSync(file('limina.config.mts'), file('limina.config.mjs'));
  const reports = [];
  async function launch(
    label,
    { cacheBlockReadFilter, shouldReplayPermit } = {},
  ) {
    const config = await loadConfig({ configPath: file('limina.config.mjs') });
    const events = [];
    const manager = new LiminaPreflightManager({
      config,
      analysisCache: true,
      cacheBlockReadFilter,
      metrics: {
        record: (event) => {
          events.push(event);
        },
      },
    });
    try {
      const { graph } = await manager.ensureGeneratedArtifactsMaterialized();
      const checker = graph.checkers.find((c) => c.name === 'tsc');
      const name = 'tsconfig.a.json';
      const projection = graph.sourceToBuild.get('tsc').get(portable(name));
      const declarationConfig = graph.sourceToDts
        .get('tsc')
        .get(portable(name));
      const references = JSON.parse(
        readFileSync(projection.path, 'utf8'),
      ).references;
      const metric = (kind) =>
        events.find((event) => event.kind === kind)?.count ?? 0;
      const target = createCheckerTarget({
        checker,
        configPath: projection.path,
        executionKind: 'build',
        projectRootDir: fixture,
        sourceConfigPath: portable(name),
      });
      const permitReplay =
        shouldReplayPermit && workflowMode() === 'active'
          ? await replayPermitAfterEvidenceLoss(manager, graph, target)
          : undefined;
      const launched = [];
      const result = await executeCheckerBuildTargets({
        allCheckers: graph.checkers,
        config,
        flowDepth: 0,
        generatedGraph: graph,
        label: 'formal replay',
        preflight: manager,
        projectRootDir: fixture,
        targets: [target],
        workspaceContext: await manager.ensureWorkspaceValidated(),
        runnerOptions: {
          config,
          report: { defer: true },
          runner: (t) => {
            launched.push(t.id);
            return { configPath: t.configPath, status: 0 };
          },
        },
      });
      await manager.publishAnalysisCache();
      const store = new AnalysisCacheStore({
        namespace: manager.artifactNamespace,
        configPath: config.configPath,
        identity: 'path only',
      });
      const refreshReplay = shouldReplayPermit
        ? replayUnanalyzedRefresh(
            config,
            manager.artifactNamespace,
            store.path,
            portable('a.ts'),
          )
        : undefined;
      const validationReplay = shouldReplayPermit
        ? await replayValidationPromotion()
        : undefined;
      const record = {
        label,
        owner: graph.manifest.ownership.configs.find((c) => c.config === name)
          ?.owner,
        refs: references,
        declarationRefs: JSON.parse(readFileSync(declarationConfig, 'utf8'))
          .references,
        graphBuilds: metric('graphBuilds'),
        restoredContexts: metric('restoredContexts'),
        semanticPrograms: metric('semanticPrograms'),
        launched,
        permitReplay,
        refreshReplay,
        validationReplay,
        failures: result.failedTargets.map((t) => ({
          stage: t.admission?.stage,
          decision: t.admission?.decision,
          diagnostics: t.admission?.diagnostics?.map((d) => d.code),
        })),
      };
      reports.push(record);
      writeFileSync(
        path.join(out, 'observations.json'),
        `${JSON.stringify(reports, null, 2)}\n`,
      );
      return { record, index: store.path, declarationConfig };
    } finally {
      manager.dispose();
    }
  }
  const { index, declarationConfig, record: cold } = await launch('cold');
  const { record: warm } = await launch('warm');
  assert.equal(cold.restoredContexts, 0);
  assert.ok(cold.semanticPrograms > 0);
  assert.ok(warm.restoredContexts > 0);
  assert.equal(warm.semanticPrograms, 0);

  const fullIndex = readFileSync(index);
  const snapshotBeforeFilter = readStoredAnalysisSnapshot(index);
  const scopes = new Set(
    Object.values(snapshotBeforeFilter.contexts).map(
      (context) => context.project.configPath,
    ),
  );
  const { record: included } = await launch('included-scopes', {
    cacheBlockReadFilter: { scopes },
  });
  assert.ok(included.restoredContexts > 0);
  assert.equal(included.semanticPrograms, 0);
  assert.deepEqual(readFileSync(index), fullIndex);
  const { record: excluded } = await launch('excluded-scopes', {
    cacheBlockReadFilter: { scopes: new Set() },
  });
  assert.equal(excluded.restoredContexts, 0);
  assert.ok(excluded.semanticPrograms > 0);
  assert.deepEqual(readFileSync(index), fullIndex);

  const bytes = readFileSync(declarationConfig, 'utf8');
  const declaration = JSON.parse(bytes);
  assert.equal(declaration.references.length, 1);
  declaration.references = [];
  writeFileSync(declarationConfig, JSON.stringify(declaration));
  const { record: repaired } = await launch('wrong-materialized-closure');
  assert.ok(repaired.restoredContexts > 0);
  assert.equal(repaired.semanticPrograms, 0);
  assert.equal(readFileSync(declarationConfig, 'utf8'), bytes);

  const snapshot = readStoredAnalysisSnapshot(index);
  const source = portable('a.ts');
  const contexts = Object.values(snapshot.contexts).filter(
    (context) =>
      context.project.configPath === portable('tsconfig.a.json') &&
      Object.hasOwn(context.sources, source),
  );
  assert.ok(contexts.length > 0, 'expected complete facts for the consumer');
  for (const context of contexts) delete context.sources[source];
  writeStoredAnalysisSnapshot(index, snapshot);
  const { record: recollected } = await launch('missing-source-facts');
  assert.ok(recollected.semanticPrograms > 0);
  const { record: reopened } = await launch('reopened');
  assert.ok(reopened.restoredContexts > 0);
  assert.equal(reopened.semanticPrograms, 0);
  for (const record of [
    cold,
    warm,
    included,
    excluded,
    repaired,
    recollected,
    reopened,
  ]) {
    assert.equal(record.graphBuilds, 1);
    assert.equal(record.owner, 'tsc');
    assert.equal(record.refs.length, 1);
    assert.deepEqual(record.refs, cold.refs);
    assert.deepEqual(record.declarationRefs, cold.declarationRefs);
    assert.deepEqual(record.launched, []);
    assert.deepEqual(record.failures, [
      {
        stage: 'mutation',
        decision: 'denied',
        diagnostics: ['LIMINA_GRAPH_ACCESS_DENIED'],
      },
    ]);
  }
  // Same target, real policy selection changed: proves the runner observer works.
  writeFileSync(
    file('limina.config.mjs'),
    `export default ${JSON.stringify({
      regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
      graph: { rules: [] },
      pipelines: { detector: ['checker:build'] },
    })};\n`,
  );
  const { record: allowed } = await launch('unselected-label', {
    shouldReplayPermit: true,
  });
  assert.equal(allowed.launched.length, 1);
  assert.deepEqual(allowed.failures, []);
  const beforeChange = readFileSync(index);
  appendFileSync(source, '\nexport const changed = 1;\n');
  const { record: partial } = await launch('changed-input-scoped', {
    cacheBlockReadFilter: { scopes: new Set() },
  });
  assert.ok(partial.semanticPrograms > 0);
  assert.equal(partial.launched.length, 1);
  assert.deepEqual(
    readFileSync(index),
    beforeChange,
    'partial restore replaced the full index',
  );
  const { record: full } = await launch('changed-input-full');
  assert.ok(full.semanticPrograms > 0);
  assert.equal(full.launched.length, 1);
  assert.notDeepEqual(
    readFileSync(index),
    beforeChange,
    'eligible full writer did not publish the change',
  );
}
try {
  await replay();
} finally {
  rmSync(fixture, { recursive: true, force: true });
}
