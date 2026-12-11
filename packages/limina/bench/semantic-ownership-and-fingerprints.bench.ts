import assert from 'node:assert/strict';
import { afterAll, bench } from 'vitest';
import {
  type FileOwnerInput,
  FileOwnerLookup,
} from '../src/core/build-graph/file-owner-lookup';
import {
  nativeFingerprint,
  withNativeFingerprintRecords,
} from '../src/core/typescript-semantic/native-file-identity';

const WORKSPACE_ROOT = '/workspace';
const CONFIG_COUNT = 120;
const FILES_PER_CONFIG = 20;
const PAYLOAD_COUNT = 240;

function createFileOwnerInputs(): {
  readonly inputs: readonly FileOwnerInput[];
  readonly queryPaths: readonly string[];
} {
  const inputs: FileOwnerInput[] = [];
  const queryPaths: string[] = [];

  for (let configIndex = 0; configIndex < CONFIG_COUNT; configIndex++) {
    const packageDirectory = `${WORKSPACE_ROOT}/packages/pkg-${String(configIndex).padStart(3, '0')}`;
    const configPath = `${packageDirectory}/tsconfig.json`;
    const fileNames: string[] = [];
    for (let fileIndex = 0; fileIndex < FILES_PER_CONFIG; fileIndex++) {
      const filePath = `${packageDirectory}/src/mod-${String(fileIndex).padStart(2, '0')}.ts`;
      fileNames.push(filePath);
      queryPaths.push(filePath);
    }
    inputs.push({ configPath, fileNames });
  }

  return { inputs, queryPaths };
}

function createProofPayloads() {
  const sharedResolutionSubtrees = Array.from({ length: 16 }, (_, index) =>
    Object.freeze({
      resolvedFileName: `${WORKSPACE_ROOT}/packages/core/src/entry-${index}.ts`,
      extension: '.ts',
      conditions: Object.freeze(['types', 'import', 'node']),
      external: false,
    }),
  );

  return Array.from({ length: PAYLOAD_COUNT }, (_, index) => ({
    zetaVersion: `v${index % 5}`,
    specifier: `@bench/core/entry-${index % 16}`,
    resolution: sharedResolutionSubtrees[index % 16]!,
    importer: `${WORKSPACE_ROOT}/packages/pkg-${index % 40}/src/index.ts`,
    alphaFlags: {
      typeOnly: index % 2 === 0,
      hasDeclarationObligation: true,
      mode: 'esm',
    },
    dependencies: [
      { expectedVersion: `sha256:dep-a-${index % 32}`, inputId: 'a' },
      { expectedVersion: `sha256:dep-b-${index % 32}`, inputId: 'b' },
    ],
  }));
}

const { inputs: ownerInputs, queryPaths } = createFileOwnerInputs();
const proofPayloads = createProofPayloads();
const posixKey = (filePath: string) => filePath;

const ownerResult: {
  matchedFiles?: number;
  sampleOwners?: string[] | undefined;
} = {};

const fingerprintResult: {
  digests?: string[];
} = {};

bench('build FileOwnerLookup and resolve ownership for 2400 files', () => {
  const lookup = new FileOwnerLookup(ownerInputs, posixKey);
  let matchedFiles = 0;
  for (const queryPath of queryPaths) {
    const owners = lookup.get(queryPath);
    if (owners !== undefined && owners.length === 1) matchedFiles++;
  }
  ownerResult.matchedFiles = matchedFiles;
  ownerResult.sampleOwners = lookup.get(queryPaths[0]!);
});

bench('fingerprint nested proof payloads with canonical serialization', () => {
  fingerprintResult.digests = withNativeFingerprintRecords(() =>
    proofPayloads.map((payload) => nativeFingerprint(payload)),
  );
});

afterAll(() => {
  assert.equal(ownerResult.matchedFiles, CONFIG_COUNT * FILES_PER_CONFIG);
  assert.deepStrictEqual(ownerResult.sampleOwners, [
    `${WORKSPACE_ROOT}/packages/pkg-000/tsconfig.json`,
  ]);
  assert.equal(fingerprintResult.digests?.length, PAYLOAD_COUNT);
  const firstDigest = fingerprintResult.digests![0]!;
  assert.match(firstDigest, /^[a-f0-9]{64}$/u);
  assert.equal(
    firstDigest,
    withNativeFingerprintRecords(() => nativeFingerprint(proofPayloads[0]!)),
  );
});
