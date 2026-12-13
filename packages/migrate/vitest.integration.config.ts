import { defineConfig, type ViteUserConfig } from 'vitest/config';

const config: ViteUserConfig = defineConfig({
  test: {
    clearMocks: true,
    environment: 'node',
    testTimeout: 0,
    hookTimeout: 0,
    globals: true,
    include: ['integration/tests/**/*.spec.ts'],
    restoreMocks: true,
    watch: false,
  },
});

export default config;
