export default {
  regions: {
    checkers: {
      tsc: {
        include: ['tsconfig.json', '**/tsconfig.json'],
      },
    },
  },
  graph: {
    rules: [
      {
        from: 'packages/app/tsconfig.json',
        deny: {
          deps: [
            {
              name: 'node:*',
              reason:
                'browser-facing runtime code must not import Node builtins',
            },
          ],
        },
      },
    ],
  },
  pipelines: {
    detector: ['graph:check'],
  },
};
