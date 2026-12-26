export default {
  regions: {},
  graph: {
    rules: [{ from: ' ', deny: { refs: [] } }],
  },
  pipelines: {
    detector: ['graph:check'],
  },
};
