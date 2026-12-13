import { defineConfig, type ViteUserConfig } from 'vitest/config';

const config: ViteUserConfig = defineConfig({
  test: {
    environment: 'node',
    testTimeout: 0,
    hookTimeout: 0,
    globals: true,
    include: ['src/**/__tests__/**/*.spec.ts'],
    setupFiles: ['src/__tests__/helpers/checker-host-cleanup.ts'],
    // Suites also launch CLI/compiler processes; bound their combined fan-out.
    maxWorkers: 2,
    clearMocks: true,
    restoreMocks: true,
    watch: false,
  },
});

export default config;
