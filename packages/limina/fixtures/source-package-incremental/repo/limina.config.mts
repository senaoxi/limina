export default {
  regions: {
    checkers: { tsc: { include: ['tsconfig.json'] } },
  },
  graph: { rules: [] },
  source: { knip: false },
  proof: {
    allowlist: [
      {
        file: 'limina.config.mts',
        reason: 'The fixture checks only the app and library projects.',
      },
    ],
  },
};
