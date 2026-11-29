import assert from 'node:assert/strict';
import { afterAll, bench } from 'vitest';
import {
  type DataNode,
  decodeData,
  encodeData,
} from '../src/core/analysis-cache/data-codec';

function cacheFixture(index: number) {
  const directory = `packages/feature-${index}`;
  const configPath = `${directory}/tsconfig.json`;
  const profiles = [
    [`${directory}/src/View.vue`, 'vue-sfc'],
    [`${directory}/docs/Guide.md`, 'vitepress-markdown'],
  ] as const;
  const extensions = ['.vue', '.md'];
  const input = {
    configPath,
    profiles: new Map(profiles),
    extensions: new Set(extensions),
    projectReferences: undefined,
    rootSelectors: [[directory, null, null, null, null]],
  };
  const selector: DataNode = [
    'array',
    [['string', directory], ['null'], ['null'], ['null'], ['null']],
  ];
  const tag: DataNode = [
    'object',
    [
      ['configPath', ['string', configPath]],
      [
        'profiles',
        [
          'map',
          profiles.map(([file, profile]): [string, DataNode] => [
            file,
            ['string', profile],
          ]),
        ],
      ],
      [
        'extensions',
        ['set', extensions.map((extension) => ['string', extension])],
      ],
      ['projectReferences', ['undefined']],
      ['rootSelectors', ['array', [selector]]],
    ],
  ];
  return { input, tag };
}

const fixtures = Array.from({ length: 48 }, (_, index) => cacheFixture(index));
const input = fixtures.map((fixture) => fixture.input);
const expected: DataNode = ['array', fixtures.map((fixture) => fixture.tag)];

const result: { encoded?: DataNode; decoded?: unknown } = {};

bench('encode and decode tagged analysis cache data', () => {
  const encoded = encodeData(input);
  result.encoded = encoded;
  result.decoded = decodeData(encoded);
});

afterAll(() => {
  assert.deepStrictEqual(result.encoded, expected);
  const { decoded } = result;
  assert.deepStrictEqual(decoded, input);
  for (const [index, record] of decoded.entries()) {
    assert.deepStrictEqual([...record.profiles], [...input[index].profiles]);
    assert.deepStrictEqual(
      [...record.extensions],
      [...input[index].extensions],
    );
  }
});
