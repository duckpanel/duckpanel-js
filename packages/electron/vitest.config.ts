import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // After npm ci, concurrent first requires can race to extract the Electron binary.
    fileParallelism: false,
  },
});
