import assert from 'node:assert/strict';
import { afterAll, bench } from 'vitest';
import {
  affectedConsumers,
  affectedProjects,
  type FactSignature,
  type ImpactIndex,
  indexConsumers,
  type ProjectBoundary,
} from '../src/governance/impact';

function project(name: string): ProjectBoundary {
  const directory = `/workspace/packages/${name}`;
  return {
    path: `${directory}/tsconfig.json`,
    files: Array.from(
      { length: 8 },
      (_, slot) => `${directory}/src/mod-${slot}.ts`,
    ),
  };
}

const sharedTypes = '/workspace/node_modules/@types/shared/index.d.ts';
const libraries = Array.from({ length: 64 }, (_, slot) =>
  project(`lib-${slot}`),
);
const features = Array.from({ length: 320 }, (_, slot) =>
  project(`feature-${slot}`),
);
const projects = [...libraries, ...features];
const implementations = new Set(projects.flatMap((item) => item.files));
const previous = new Map<string, FactSignature>();
const collected = new Map<string, FactSignature>();

for (const [slot, library] of libraries.entries()) {
  const targets = [sharedTypes, library.files[1]!];
  const outgoing = `public-${slot}`;
  previous.set(library.path, { digest: `before-${slot}`, targets, outgoing });
  collected.set(library.path, {
    digest: `after-${slot}`,
    targets,
    outgoing: slot % 4 === 0 ? `changed-${slot}` : outgoing,
  });
}
for (const [slot, feature] of features.entries()) {
  previous.set(feature.path, {
    digest: `feature-${slot}`,
    targets: [
      libraries[slot % libraries.length]!.files[0]!,
      libraries[(slot + 1) % libraries.length]!.files[0]!,
    ],
    outgoing: `imports-${slot}`,
  });
}

const index = indexConsumers(projects, previous, implementations);
const changes = [sharedTypes];
const result: {
  rebuilt?: ImpactIndex;
  direct?: Set<string>;
  consumers?: Set<string>;
} = {};

bench('index governance inputs and dependents for 384 projects', () => {
  result.rebuilt = indexConsumers(projects, previous, implementations);
});

bench('propagate a shared declaration edit past changed signatures', () => {
  const direct = affectedProjects(index, changes);
  result.direct = direct;
  result.consumers = affectedConsumers(index, direct!, previous, collected);
});

afterAll(() => {
  const { rebuilt, direct, consumers } = result;
  assert.ok(rebuilt);
  const libraryPaths = new Set(libraries.map((item) => item.path));
  assert.deepStrictEqual(rebuilt.consumers.get(sharedTypes), libraryPaths);
  assert.deepStrictEqual(
    rebuilt.consumers.get(libraries[0]!.files[0]!),
    new Set([libraries[0]!.path]),
  );
  assert.deepStrictEqual(
    rebuilt.dependents.get(libraries[0]!.path),
    new Set(
      features
        .filter((_, slot) => [0, 63].includes(slot % 64))
        .map((item) => item.path),
    ),
  );
  assert.deepStrictEqual(direct, libraryPaths);
  assert.deepStrictEqual(
    consumers,
    new Set(
      features
        .filter((_, slot) => slot % 4 === 0 || slot % 4 === 3)
        .map((item) => item.path),
    ),
  );
});
