import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

// Run only by test/signal-guard.test.ts, in a vitest of its own, to show that a refusal a test swallows still fails
// it. The *.fixture.ts files are outside the main suite's *.test.ts pattern on purpose: they are meant to fail.
export default defineConfig({
  root: fileURLToPath(new URL('../../..', import.meta.url)),
  test: {
    pool: 'forks',
    include: ['test/fixtures/signal-guard/*.fixture.ts'],
    setupFiles: ['./test/signal-guard.setup.ts'],
  },
});
