import { defineConfig, type ViteUserConfig } from 'vitest/config';

const config: ViteUserConfig = defineConfig({
  test: {
    environment: 'node',
    testTimeout: 0,
    hookTimeout: 0,
    globals: true,
    include: ['src/**/__tests__/**/*.spec.ts'],
    // Admission and ESLint suites each start substantial parser services.
    maxWorkers: 2,
    clearMocks: true,
    restoreMocks: true,
    watch: false,
  },
});

export default config;
