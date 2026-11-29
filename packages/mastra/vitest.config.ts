import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 30_000,
    // Live tests (test/live*.test.ts) skip themselves unless KOSA8_API_KEY is set.
    fileParallelism: false,
  },
});
