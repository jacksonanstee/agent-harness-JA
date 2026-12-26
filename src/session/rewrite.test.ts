// Direct tests for the pure rewrite verdict (issue #138). The walk is covered
// by rewrite-leaves.sdk-parity.test.ts and the session tests.
import { describe, expect, it } from 'vitest';

import { decideRewriteOutcome, REDACTION_FAILED } from './rewrite.js';
import type { PendingRewrite } from './rewrite.js';

const SPAN = 'original-secret-line';
const MARKER = '[REDACTED:test-rule]';

const pending = (over: Partial<PendingRewrite> = {}): PendingRewrite => ({
  tool: 'Bash',
  toolUseId: 'toolu_1',
  findings: 1,
  truncated: false,
  failedClosed: false,
  kind: 'redact',
  markers: [MARKER],
  spanLines: [SPAN],
  resolved: false,
  ...over,
});

describe('decideRewriteOutcome', () => {
  it.each<[string, Partial<PendingRewrite>, string | null, ReturnType<typeof decideRewriteOutcome>]>([
    ['an unwalkable copy', {}, null, { outcome: 'unobserved', reason: 'unwalkable' }],
    ['marker, no span: applied', {}, `a ${MARKER} b`, { outcome: 'applied' }],
    ['span, no marker: leaked', {}, `a ${SPAN} b`, { outcome: 'leaked' }],
    ['both', {}, `${SPAN} ${MARKER}`, { outcome: 'unobserved', reason: 'both-present' }],
    ['neither', {}, 'nothing', { outcome: 'unobserved', reason: 'neither-token' }],
    ['marker with no span recorded', { spanLines: [] }, MARKER, { outcome: 'unobserved', reason: 'no-content-span' }],
    ['a JSON-escaped span', { spanLines: ['a"b'] }, JSON.stringify({ x: 'a"b' }), { outcome: 'leaked' }],
    ['failed closed, span survived', { failedClosed: true }, `${SPAN} ${REDACTION_FAILED}`, { outcome: 'leaked' }],
    ['failed closed, sentinel delivered', { failedClosed: true }, REDACTION_FAILED, { outcome: 'failed-closed' }],
    ['failed closed, neither', { failedClosed: true }, MARKER, { outcome: 'unobserved', reason: 'neither-token' }],
  ])('%s', (_name, over, rendered, expected) => {
    expect(decideRewriteOutcome(pending(over), rendered)).toEqual(expected);
  });
});
