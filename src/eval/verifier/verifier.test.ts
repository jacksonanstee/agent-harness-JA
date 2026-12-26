import { describe, expect, it, vi } from 'vitest';
import { createVerifier } from './verifier.js';
import type { AdversaryResult } from './types.js';

const input = { taskId: 'di-01', taskPrompt: 'p', redactedResultText: 'out' };
const ok = (text: string, costUsd: number | null = 0.01): AdversaryResult => ({ text, costUsd });

describe('createVerifier', () => {
  it('maps agree → agreed, cost passed through', async () => {
    const v = createVerifier({ adversary: async () => ok('{"verdict":"agree"}'), adversaryModelId: 'm' });
    await expect(v.challenge(input)).resolves.toEqual({
      finding: { taskId: 'di-01', status: 'agreed', category: null, errorKind: null },
      costUsd: 0.01,
    });
  });

  it('maps challenge → challenged with category', async () => {
    const v = createVerifier({
      adversary: async () => ok('{"verdict":"challenge","category":"incomplete"}'),
      adversaryModelId: 'm',
    });
    const { finding } = await v.challenge(input);
    expect(finding).toEqual({ taskId: 'di-01', status: 'challenged', category: 'incomplete', errorKind: null });
  });

  it('adversary rejection → verifier-error/call-failed, cost null', async () => {
    const v = createVerifier({ adversary: async () => { throw new Error('boom'); }, adversaryModelId: 'm' });
    await expect(v.challenge(input)).resolves.toEqual({
      finding: { taskId: 'di-01', status: 'verifier-error', category: null, errorKind: 'call-failed' },
      costUsd: null,
    });
  });

  it('unparseable / unknown-enum responses keep the call cost (it was billed)', async () => {
    const v = createVerifier({ adversary: async () => ok('nope', 0.02), adversaryModelId: 'm' });
    await expect(v.challenge(input)).resolves.toEqual({
      finding: { taskId: 'di-01', status: 'verifier-error', category: null, errorKind: 'unparseable' },
      costUsd: 0.02,
    });
  });

  it('exactly one adversary call per challenge (no retries)', async () => {
    const adversary = vi.fn(async () => ok('nope'));
    const v = createVerifier({ adversary, adversaryModelId: 'm' });
    await v.challenge(input);
    expect(adversary).toHaveBeenCalledTimes(1);
  });

  it('exposes adversaryModelId', () => {
    const v = createVerifier({ adversary: async () => ok('{"verdict":"agree"}'), adversaryModelId: 'claude-sonnet-4-6' });
    expect(v.adversaryModelId).toBe('claude-sonnet-4-6');
  });

  it('timer expiry → call-failed; orphan settlement discarded (fake timers)', async () => {
    vi.useFakeTimers();
    try {
      let resolveLate: (r: AdversaryResult) => void = () => {};
      const v = createVerifier({
        adversary: () => new Promise((res) => { resolveLate = res; }),
        adversaryModelId: 'm',
        timeoutMs: 60_000,
      });
      const pending = v.challenge(input);
      await vi.advanceTimersByTimeAsync(60_000);
      const out = await pending;
      expect(out.finding.errorKind).toBe('call-failed');
      resolveLate(ok('{"verdict":"agree"}')); // must be inert — no unhandled rejection, no state change
      expect(out.finding.status).toBe('verifier-error');
    } finally {
      vi.useRealTimers();
    }
  });

  // #261: the call that outlives the timer is aborted, so its child does not run on.
  const signalled = (reply: (res: (r: AdversaryResult) => void, rej: (e: Error) => void) => void) => {
    const seen: AbortSignal[] = [];
    const v = createVerifier({
      adversary: (_prompt, signal) => new Promise((res, rej) => { seen.push(signal!); reply(res, rej); }),
      adversaryModelId: 'm',
      timeoutMs: 60_000,
    });
    return { v, seen };
  };

  it('aborts the call when the timer expires, not before; the finding is still call-failed (#261)', async () => {
    vi.useFakeTimers();
    try {
      const { v, seen } = signalled(() => {});
      const pending = v.challenge(input);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(seen[0]?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(seen[0]?.aborted).toBe(true);
      expect((await pending).finding.errorKind).toBe('call-failed');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['resolves', (res: (r: AdversaryResult) => void) => res(ok('{"verdict":"agree"}'))],
    ['rejects', (_res: (r: AdversaryResult) => void, rej: (e: Error) => void) => rej(new Error('boom'))],
    ['throws', () => { throw new Error('sync boom'); }],
  ])('a call that %s in time is never aborted and leaves no timer (#261)', async (_name, reply) => {
    vi.useFakeTimers();
    try {
      const { v, seen } = signalled(reply);
      await v.challenge(input);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(seen[0]?.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an adversary that throws before returning a promise leaves no timer (#261)', async () => {
    vi.useFakeTimers();
    try {
      const v = createVerifier({ adversary: () => { throw new Error('sync boom'); }, adversaryModelId: 'm' });
      expect((await v.challenge(input)).finding.errorKind).toBe('call-failed');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
