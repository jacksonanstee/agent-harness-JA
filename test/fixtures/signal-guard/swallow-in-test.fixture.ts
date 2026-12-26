import { expect, it } from 'vitest';

import { endStranger, startStranger } from './stranger.js';

// Meant to FAIL: the code under test swallows the guard's EPERM, and the after-each check must still fail the test.
it('swallows a refused signal', () => {
  const stranger = startStranger();
  try {
    try { process.kill(stranger, 'SIGCONT'); } catch { /* swallowed, as careless code would */ }
    expect(true).toBe(true);
  } finally {
    endStranger(stranger);
  }
});

it('passes on its own', () => {
  expect(true).toBe(true);
});
