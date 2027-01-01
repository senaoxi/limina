export default {
  regions: {},
  graph: {
    rules: [
      {
        from: 'tsconfig.json',
        experimental: true,
      },
    ],
  },
  pipelines: {
    detector: ['graph:check'],
  },
};
