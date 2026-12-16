export default {
  regions: {
    checkers: {
      'vue-tsc': {
        include: ['cases/*/tsconfig.json'],
      },
    },
    source: {
      include: ['cases/**/*.{ts,vue}'],
    },
  },
};
