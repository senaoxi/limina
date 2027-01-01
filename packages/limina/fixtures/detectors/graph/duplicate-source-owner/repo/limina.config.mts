export default {
  regions: {
    checkers: {
      tsc: {
        include: ['alpha/tsconfig.json', 'beta/tsconfig.json'],
      },
    },
  },
  pipelines: {
    detector: ['graph:prepare'],
  },
};
