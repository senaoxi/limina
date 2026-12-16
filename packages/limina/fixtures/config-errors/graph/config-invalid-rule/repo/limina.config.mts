export default {
  regions: {},
  graph: {
    rules: {
      runtime: {
        experimental: true,
      },
    },
  },
  pipelines: {
    detector: ['graph:check'],
  },
};
