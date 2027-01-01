export default {
  regions: {},
  package: {
    entries: [
      {
        checks: [],
        name: '@fixture/release-workspace',
        outDir: 'packages/root/dist',
      },
    ],
  },
  pipelines: {
    detector: ['release:check'],
  },
};
