export default {
  regions: {
    checkers: {
      tsc: {
        include: ['packages/pkg/config/tsconfig.json'],
      },
    },
  },
  proof: {
    requireAncestorEntry: true,
    allowlist: [
      { file: 'limina.config.mts', reason: 'Detector harness configuration' },
    ],
  },
  pipelines: {
    detector: ['proof:check'],
  },
};
