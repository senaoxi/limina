export default {
  regions: {},
  graph: {
    rules: {
      ' ': { deny: { refs: [] } },
    },
  },
  pipelines: {
    detector: ['graph:check'],
  },
};
