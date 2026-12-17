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
        from: 'tsconfig.json',
        deny: [
          {
            dep: 'node:*',
            reason:
              'solution config cannot be selected as a literal source config',
          },
        ],
      },
    ],
  },
  pipelines: {
    detector: ['source:check'],
  },
};
