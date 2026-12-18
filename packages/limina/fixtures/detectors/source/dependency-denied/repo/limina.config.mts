export default {
  regions: {
    checkers: {
      tsc: {
        include: ['tsconfig.json', '**/tsconfig.json'],
      },
    },
  },
  source: {
    knip: false,
    rules: [
      {
        from: 'packages/app/tsconfig.json',
        deny: [
          {
            dep: 'node:*',
            reason: 'browser-facing runtime code must not import Node builtins',
          },
        ],
      },
    ],
  },
  pipelines: {
    detector: ['source:check'],
  },
};
