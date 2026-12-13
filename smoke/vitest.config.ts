import { defineConfig, type ViteUserConfig } from 'vitest/config';

const config: ViteUserConfig = defineConfig({
  test: {
    environment: 'node',
    testTimeout: 0,
    hookTimeout: 0,
    include: ['*.spec.ts'],
    // Packed consumers start independent package managers and semantic checkers.
    maxWorkers: 2,
    clearMocks: true,
    restoreMocks: true,
    watch: false,
  },
});

export default config;
