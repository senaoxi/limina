import codspeedPlugin from '@codspeed/vitest-plugin';
import { defineConfig, type ViteUserConfig } from 'vitest/config';

const config: ViteUserConfig = defineConfig({
  plugins: [codspeedPlugin()],
  test: {
    environment: 'node',
    testTimeout: 0,
    hookTimeout: 0,
    benchmark: {
      include: ['bench/**/*.bench.ts'],
    },
  },
});

export default config;
