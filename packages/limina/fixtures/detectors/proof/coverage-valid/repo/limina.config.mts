export default {
  regions: {
    checkers: {
      tsc: {
        include: ['tsconfig.json', '**/tsconfig.json'],
      },
    },
  },
  proof: {
    allowlist: [
      { file: 'limina.config.mts', reason: 'Detector harness configuration' },
    ],
  },
  pipelines: {
    detector: ['proof:check'],
  },
};
