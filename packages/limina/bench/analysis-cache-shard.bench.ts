import assert from 'node:assert/strict';
import { afterAll, bench } from 'vitest';
import type {
  AnalysisInput,
  ImporterRecord,
  InputDependency,
  NativeContextRecord,
  ProjectRecord,
  ResolutionRecord,
} from '../src/core/analysis-cache/contracts';
import {
  packRecordTable,
  unpackRecordTable,
} from '../src/core/analysis-cache/record-table';
import {
  decodeShardPayload,
  encodeShardPayload,
} from '../src/core/analysis-cache/shard-codec';
import {
  decodeShardContainer,
  encodeShardContainer,
} from '../src/core/analysis-cache/shard-container';

const WORKSPACE_ROOT = '/workspace';
const PROJECT_COUNT = 24;
const QUERIES_PER_PROJECT = 8;
const IMPORTERS_PER_PROJECT = 4;
const SHARED_INPUT_COUNT = 64;

function buildShardRecords() {
  const inputs: Record<string, AnalysisInput> = {};
  const sharedDependencies: InputDependency[] = [];

  for (let index = 0; index < SHARED_INPUT_COUNT; index++) {
    const inputId = `shared-input-${index}`;
    const version = `sha256:shared-${index}-v1`;
    inputs[inputId] = {
      kind: 'content',
      path: `${WORKSPACE_ROOT}/packages/shared/src/mod-${index}.ts`,
      version,
    };
    sharedDependencies.push({ expectedVersion: version, inputId });
  }

  const projects: Record<string, ProjectRecord> = {};
  const contexts: Record<string, NativeContextRecord> = {};
  const queries: Record<string, ResolutionRecord> = {};
  const importers: Record<string, ImporterRecord> = {};

  for (let projectIndex = 0; projectIndex < PROJECT_COUNT; projectIndex++) {
    const contextId = `ctx-${projectIndex}`;
    const packageDirectory = `${WORKSPACE_ROOT}/packages/feature-${projectIndex}`;
    const configPath = `${packageDirectory}/tsconfig.json`;
    const fileNames: string[] = [];
    const queryIds: string[] = [];
    const localDependencies: InputDependency[] = [];

    for (let fileIndex = 0; fileIndex < IMPORTERS_PER_PROJECT; fileIndex++) {
      const filePath = `${packageDirectory}/src/file-${fileIndex}.ts`;
      const inputId = `file-input-${projectIndex}-${fileIndex}`;
      const version = `sha256:file-${projectIndex}-${fileIndex}`;
      fileNames.push(filePath);
      inputs[inputId] = { kind: 'content', path: filePath, version };
      localDependencies.push({ expectedVersion: version, inputId });
    }

    for (let queryIndex = 0; queryIndex < QUERIES_PER_PROJECT; queryIndex++) {
      const queryId = `${contextId}:q-${queryIndex}`;
      const importerPath = fileNames[queryIndex % fileNames.length]!;
      queryIds.push(queryId);
      queries[queryId] = {
        contextId,
        coverage: 'complete',
        dependencies: [
          sharedDependencies[queryIndex % sharedDependencies.length]!,
          localDependencies[queryIndex % localDependencies.length]!,
        ],
        file: importerPath,
        request: ['module', `@bench/shared/mod-${queryIndex}`],
        result: {
          resolvedFileName: `${WORKSPACE_ROOT}/packages/shared/src/mod-${queryIndex}.ts`,
        },
      };
    }

    for (let fileIndex = 0; fileIndex < IMPORTERS_PER_PROJECT; fileIndex++) {
      const filePath = fileNames[fileIndex]!;
      const importerId = `${contextId}:imp-${fileIndex}`;
      importers[importerId] = {
        contextId,
        coverage: 'complete',
        dependencies: [localDependencies[fileIndex]!],
        environmentVersion: 'env-v1',
        facts: {},
        filePath,
        membershipVersion: 'mem-v1',
        occurrences: [],
        queryIds: queryIds.slice(fileIndex * 2, fileIndex * 2 + 2),
        sourceVersion: `src-${projectIndex}-${fileIndex}`,
      };
    }

    projects[contextId] = {
      environment: [`${WORKSPACE_ROOT}/node_modules/@types/node`],
      members: fileNames,
      references: [],
      roots: fileNames,
    };

    contexts[contextId] = {
      boundary: fileNames.map((file): [string, boolean] => [file, true]),
      complete: true,
      dependencies: localDependencies,
      environment: {
        dependencies: [],
        effectiveTypeRoots: [`${WORKSPACE_ROOT}/node_modules/@types`],
        evidence: 'observed',
        policy: 'physical-type-roots-v1',
        typeRootsHash: 'types-v1',
      },
      project: {
        admissionMode: 'full-program',
        analysisBinding: { checker: 'tsc', phase: 'locked' },
        configPath,
        fileNames,
        options: { composite: true, declaration: true, strict: true },
      },
      queryIds,
      sharedEnvironment: {
        dependencies: sharedDependencies.slice(0, 8),
        queryIds: [],
        version: 'shared-env-v1',
      },
      sources: Object.fromEntries(
        fileNames.map((file, index) => [file, `src-${projectIndex}-${index}`]),
      ),
      typeEntries: [],
    };
  }

  return { contexts, importers, inputs, projects, queries };
}

function buildRecordTableInput() {
  const sharedConditions = ['import', 'types', 'node', 'default'];
  const sharedOptions = {
    conditions: sharedConditions,
    moduleResolution: 'NodeNext',
    strict: true,
  };
  return Array.from({ length: 160 }, (_, index) => ({
    context: `ctx-${index % PROJECT_COUNT}`,
    importer: `${WORKSPACE_ROOT}/packages/feature-${index % PROJECT_COUNT}/src/file-${index % 4}.ts`,
    options: sharedOptions,
    resolution: {
      extension: '.ts',
      isExternalLibraryImport: false,
      packageId: `@bench/shared@${(index % 4) + 1}.0.0`,
      resolvedFileName: `${WORKSPACE_ROOT}/packages/shared/src/mod-${index % 16}.ts`,
    },
    specifier: `@bench/shared/mod-${index % 16}`,
  }));
}

const shardRecords = buildShardRecords();
const recordTableInput = buildRecordTableInput();
const prepackedTable = packRecordTable(recordTableInput);

const shardResult: {
  containerBytes?: number;
  decodedContexts?: number;
  decodedImporters?: number;
  decodedQueries?: number;
} = {};

const tableResult: {
  packedEntryCount?: number;
  unpacked?: unknown;
} = {};

bench('encode and decode v6 analysis shard container', () => {
  const payload = encodeShardPayload(
    `${WORKSPACE_ROOT}/packages/feature-0/tsconfig.json`,
    'proj',
    shardRecords,
  );
  const bytes = encodeShardContainer(payload);
  const unpackedPayload = decodeShardContainer(bytes);
  const decoded = decodeShardPayload(unpackedPayload, {
    kind: 'proj',
    scope: `${WORKSPACE_ROOT}/packages/feature-0/tsconfig.json`,
  });
  shardResult.containerBytes = bytes.byteLength;
  shardResult.decodedContexts = Object.keys(decoded.contexts).length;
  shardResult.decodedImporters = Object.keys(decoded.importers).length;
  shardResult.decodedQueries = Object.keys(decoded.queries).length;
});

bench('pack and unpack deduplicated analysis record table', () => {
  const packed = packRecordTable(recordTableInput);
  tableResult.packedEntryCount = packed.entries.length;
  tableResult.unpacked = unpackRecordTable(packed);
});

afterAll(() => {
  assert.ok((shardResult.containerBytes ?? 0) > 45);
  assert.equal(shardResult.decodedContexts, PROJECT_COUNT);
  assert.equal(
    shardResult.decodedImporters,
    PROJECT_COUNT * IMPORTERS_PER_PROJECT,
  );
  assert.equal(shardResult.decodedQueries, PROJECT_COUNT * QUERIES_PER_PROJECT);
  assert.equal(tableResult.packedEntryCount, prepackedTable.entries.length);
  assert.deepStrictEqual(tableResult.unpacked, recordTableInput);
});
