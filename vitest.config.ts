import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Tests must never reach the live engines; see test/support/fake-engines.ts.
    restoreMocks: true,
  },
});
