import { defineConfig } from 'vitest/config';

// Local-D1 suites each start a Miniflare/workerd instance. Starting several at once
// on Windows resets connections (ECONNRESET), so those files run one at a time.
const LOCAL_D1 = 'e2e/**/*.local-d1.test.ts';

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    projects: [
      {
        extends: true,
        test: { name: 'unit', include: ['**/*.test.ts'], exclude: ['node_modules/**', LOCAL_D1] },
      },
      {
        extends: true,
        test: { name: 'local-d1', include: [LOCAL_D1], fileParallelism: false },
      },
    ],
  },
});
