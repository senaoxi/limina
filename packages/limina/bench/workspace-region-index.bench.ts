import assert from 'node:assert/strict';
import { afterAll, bench } from 'vitest';
import type { WorkspacePackage } from '../src/core/workspace/actions';
import type { WorkspaceRegionBoundary } from '../src/core/workspace/regions';
import {
  classifyGovernancePath,
  createGovernanceTrieNode,
  getGovernanceEvent,
  type GovernanceTrieEvents,
  type GovernanceTrieNode,
  insertGovernancePath,
  precomputeGovernanceState,
} from '../src/core/workspace/validated/governance-trie';
import type { WorkspacePackageIdentity } from '../src/core/workspace/validated/types';

const WORKSPACE_ROOT = '/workspace';
const PACKAGE_COUNT = 240;
const CUT_STRIDE = 12;
const REENTRY_STRIDE = 24;

interface SyntheticRegionModel {
  readonly activations: readonly WorkspacePackageIdentity[];
  readonly boundaries: readonly {
    readonly boundary: WorkspaceRegionBoundary;
    readonly ownerCanonicalDirectory: string;
  }[];
  readonly queries: readonly {
    readonly expectedKind: 'active' | 'boundary' | 'outside';
    readonly expectedPackageName: string | null;
    readonly path: string;
  }[];
}

function createIdentity(
  directory: string,
  name: string,
): WorkspacePackageIdentity {
  const workspacePackage: WorkspacePackage = {
    directory,
    manifest: { name, private: true },
    name,
  };
  return {
    canonicalDirectory: directory,
    displayDirectory: directory.slice(WORKSPACE_ROOT.length + 1),
    package: workspacePackage,
  };
}

function createSyntheticRegionModel(): SyntheticRegionModel {
  const activations: WorkspacePackageIdentity[] = [];
  const boundaries: {
    readonly boundary: WorkspaceRegionBoundary;
    readonly ownerCanonicalDirectory: string;
  }[] = [];
  const queries: {
    readonly expectedKind: 'active' | 'boundary' | 'outside';
    readonly expectedPackageName: string | null;
    readonly path: string;
  }[] = [];

  for (let index = 0; index < PACKAGE_COUNT; index++) {
    const group = `domain-${String(index % 16).padStart(2, '0')}`;
    const packageDirectory = `${WORKSPACE_ROOT}/packages/${group}/pkg-${String(index).padStart(3, '0')}`;
    const packageName = `@bench/pkg-${index}`;
    activations.push(createIdentity(packageDirectory, packageName));

    for (let depth = 0; depth < 3; depth++) {
      queries.push({
        expectedKind: 'active',
        expectedPackageName: packageName,
        path: `${packageDirectory}/src/features/layer-${depth}/handlers/module-${index}.ts`,
      });
    }

    if (index % CUT_STRIDE !== 0) continue;

    const cutDirectory = `${packageDirectory}/fixtures/isolated-subpkg`;
    boundaries.push({
      boundary: {
        excluded: true,
        kind: 'package-scope',
        packageJsonPath: `${cutDirectory}/package.json`,
        rootDir: cutDirectory,
      },
      ownerCanonicalDirectory: packageDirectory,
    });
    queries.push({
      expectedKind: 'boundary',
      expectedPackageName: null,
      path: `${cutDirectory}/src/nested/deep/fixture.ts`,
    });

    if (index % REENTRY_STRIDE !== 0) continue;

    const reentryDirectory = `${cutDirectory}/reentered-tool`;
    const reentryName = `@bench/reentry-${index}`;
    activations.push(createIdentity(reentryDirectory, reentryName));
    queries.push({
      expectedKind: 'active',
      expectedPackageName: reentryName,
      path: `${reentryDirectory}/src/index.ts`,
    });
  }

  for (let externalIndex = 0; externalIndex < 120; externalIndex++) {
    queries.push({
      expectedKind: 'outside',
      expectedPackageName: null,
      path: `/external/cache/node_modules/@vendor/lib-${externalIndex}/dist/index.d.ts`,
    });
  }

  return { activations, boundaries, queries };
}

function buildGovernanceTrie(model: SyntheticRegionModel): GovernanceTrieNode {
  const root = createGovernanceTrieNode('');
  const events: GovernanceTrieEvents = new Map();

  for (const identity of model.activations) {
    const node = insertGovernancePath(root, identity.canonicalDirectory);
    getGovernanceEvent(events, node).activation = identity;
  }

  for (const { boundary, ownerCanonicalDirectory } of model.boundaries) {
    const node = insertGovernancePath(root, boundary.rootDir);
    const event = getGovernanceEvent(events, node);
    event.cuts ??= new Map();
    event.cuts.set(ownerCanonicalDirectory, boundary);
  }

  precomputeGovernanceState(root, events);
  return root;
}

const model = createSyntheticRegionModel();
const prebuiltRoot = buildGovernanceTrie(model);

const buildResult: {
  activeSampleOwner?: string | null;
  boundarySampleExcluded?: boolean;
  reentrySampleOwner?: string | null;
} = {};

const queryResult: {
  activeHits: number;
  boundaryHits: number;
  outsideHits: number;
} = {
  activeHits: 0,
  boundaryHits: 0,
  outsideHits: 0,
};

bench('build and precompute governance trie for 240 workspace packages', () => {
  const root = buildGovernanceTrie(model);
  const active = classifyGovernancePath({
    canonicalPath: model.queries[0]!.path,
    root,
  });
  const boundary = classifyGovernancePath({
    canonicalPath: model.queries.find((q) => q.expectedKind === 'boundary')!
      .path,
    root,
  });
  const reentry = classifyGovernancePath({
    canonicalPath: model.queries.find((q) =>
      q.expectedPackageName?.startsWith('@bench/reentry-'),
    )!.path,
    root,
  });
  buildResult.activeSampleOwner = active.package?.name ?? null;
  buildResult.boundarySampleExcluded =
    boundary.boundary?.kind === 'package-scope' && boundary.boundary.excluded;
  buildResult.reentrySampleOwner = reentry.package?.name ?? null;
});

bench(
  'classify deep paths across 240-package governance trie with boundary cuts',
  () => {
    let activeHits = 0;
    let boundaryHits = 0;
    let outsideHits = 0;

    for (const query of model.queries) {
      const classification = classifyGovernancePath({
        canonicalPath: query.path,
        root: prebuiltRoot,
      });
      if (classification.package === null) {
        if (classification.boundary === null) outsideHits++;
        else boundaryHits++;
      } else {
        activeHits++;
      }
    }

    queryResult.activeHits = activeHits;
    queryResult.boundaryHits = boundaryHits;
    queryResult.outsideHits = outsideHits;
  },
);

afterAll(() => {
  const expectedActive = model.queries.filter(
    (q) => q.expectedKind === 'active',
  ).length;
  const expectedBoundary = model.queries.filter(
    (q) => q.expectedKind === 'boundary',
  ).length;
  const expectedOutside = model.queries.filter(
    (q) => q.expectedKind === 'outside',
  ).length;

  assert.equal(buildResult.activeSampleOwner, '@bench/pkg-0');
  assert.equal(buildResult.boundarySampleExcluded, true);
  assert.equal(buildResult.reentrySampleOwner, '@bench/reentry-0');
  assert.equal(queryResult.activeHits, expectedActive);
  assert.equal(queryResult.boundaryHits, expectedBoundary);
  assert.equal(queryResult.outsideHits, expectedOutside);
});
