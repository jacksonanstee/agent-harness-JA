// The pure, state-free parts of the model-facing tool-output rewrite (issues
// #84, #138): constants, the verifier's verdict and its helpers. The walk is in
// `rewrite-leaves.ts`. Internal to the session, not on any barrel.

import type { OutputRewriteKind, OutputRewriteOutcome } from './types.js';
import { MIN_SPAN_LINE } from './withhold.js';

/** Telemetry sentinel when the secret redactor throws (fail-closed — never raw). */
export const REDACTION_FAILED = '[REDACTION FAILED]';

/**
 * Cap on rule ids interpolated into the injection notice (issue #84, D2, G-6).
 * The notice is a bounded, charset-restricted, verdict-word-free sentence; a
 * hostile scanner cannot blow it up or smuggle a payload through it.
 */
export const NOTICE_RULE_IDS_MAX = 5;

/** Rule ids kept verbatim in the notice; anything else becomes `unknown-rule`. */
export const NOTICE_RULE_ID_RE = /^[a-z0-9-]{1,64}$/;
// Each rule id is capped BELOW the base64-blob rule's 60-char floor before it
// enters the model-facing notice, so the harness's own note can never trip a
// downstream re-scan even if a custom scanner returns a long id (S-3).
export const NOTICE_RULE_ID_MAX = 48;

/**
 * The tool name is bounded HARDER than `cleanSdkToken`'s general 100 for the
 * notice (G-6): a hostile 100-character tool name is itself a >=60-char base64
 * run and would trip the `base64-blob` rule if a downstream scanner re-read the
 * notice, turning the harness's own note into a flag. 40 sits well below the
 * rule's 60-char floor and above any real tool name (`Bash`, `mcp__srv__tool`).
 */
export const NOTICE_TOOL_NAME_MAX = 40;

/** How many tail lines `droppedTailLine` tries, so a huge leaf of repeated lines costs a bounded scan. */
const TAIL_SPAN_CANDIDATES = 64;
/** A tail span keeps at most this many trailing characters of its line: any part of the dropped tail is equally good evidence. */
const TAIL_SPAN_MAX = 256;

/**
 * A line of an oversized leaf, near its end, to watch for in the model's copy
 * (#207): searching back over the leaf's last lines, the first whose last
 * TAIL_SPAN_MAX characters hold at least MIN_SPAN_LINE non-blank characters
 * and are not in the rewrite. Null when none qualifies, so the entry stays
 * span-less and reads `no-content-span`.
 */
export function droppedTailLine(leaf: string, redacted: string): string | null {
  const lines = leaf.split('\n');
  const stop = Math.max(0, lines.length - TAIL_SPAN_CANDIDATES);
  for (let i = lines.length - 1; i >= stop; i -= 1) {
    const line = lines[i] ?? '';
    const span = line.length > TAIL_SPAN_MAX ? line.slice(-TAIL_SPAN_MAX) : line;
    if (span.trim().length >= MIN_SPAN_LINE && !redacted.includes(span)) return span;
  }
  return null;
}

/**
 * The redactor's oversized-tail marker (redact.ts). Shaped like a finding on
 * purpose (S-4): a leaf longer than the redactor's cap comes back carrying it,
 * which is how the session detects a truncated leaf without importing the
 * redactor's private `MAX_INPUT`.
 */
export const OVERSIZED_REDACTION_MARKER = '[REDACTED:oversized-input]';

/**
 * Exhaustive BY CONSTRUCTION over `OutputRewriteOutcome` — the origin of the
 * union telemetry MIRRORS as `ToolRewriteOutcome` (src/telemetry/types.ts).
 * Layering forbids telemetry importing session, so nothing derives one from the
 * other; `session.test.ts` re-derives the equality (G-10). Member order is not
 * observable here, but keeping it in sync with the mirror reads better.
 */
const OUTPUT_REWRITE_OUTCOME_PRESENCE: Record<OutputRewriteOutcome, true> = {
  applied: true,
  leaked: true,
  unobserved: true,
  unrewritten: true,
  skipped: true,
  'failed-closed': true,
};

// Session-side origin of the `unobserved` reasons; the telemetry mirror
// `TOOL_REWRITE_REASONS` is drift-tested against this (A-2). Layering forbids
// importing the telemetry type here, so the two lists are kept equal by test.
export const REWRITE_UNOBSERVED_REASONS = [
  'no-user-message',
  'both-present',
  'unwalkable',
  'neither-token',
  'no-content-span',
] as const;
export type RewriteUnobservedReason = (typeof REWRITE_UNOBSERVED_REASONS)[number];

export const OUTPUT_REWRITE_OUTCOMES = Object.keys(
  OUTPUT_REWRITE_OUTCOME_PRESENCE,
) as readonly OutputRewriteOutcome[];

/**
 * Exhaustive BY CONSTRUCTION over `OutputRewriteKind` (issue #145 B2a, spec
 * D5), the origin of telemetry's `ToolRewriteKind` mirror; `session.test.ts`
 * re-derives the equality (G-10).
 */
const OUTPUT_REWRITE_KIND_PRESENCE: Record<OutputRewriteKind, true> = { redact: true, withhold: true };
export const OUTPUT_REWRITE_KINDS = Object.keys(OUTPUT_REWRITE_KIND_PRESENCE) as readonly OutputRewriteKind[];

export interface PendingRewrite {
  tool: string;
  toolUseId: string | null;
  findings: number;
  truncated: boolean;
  failedClosed: boolean;
  /** Which pass owns the entry; a withhold RE-OWNS a redaction entry (#145 B2a, spec D4). */
  kind: OutputRewriteKind;
  /** `[REDACTED:<id>]` tokens present in the rewritten leaves (deduped). */
  markers: string[];
  /** First line (>= MIN_SPAN_LINE chars) of each original secret span. */
  spanLines: string[];
  resolved: boolean;
}

export function stringifyForScan(output: unknown): string {
  if (typeof output === 'string') return output;
  // Cycle-safe: a tool returning a live object with a circular reference
  // must not collapse to "[object Object]" and hide its payload from the
  // scanner. Drop repeated references rather than throwing.
  const seen = new WeakSet<object>();
  try {
    return (
      JSON.stringify(output, (_key, value: unknown) => {
        if (typeof value === 'object' && value !== null) {
          if (seen.has(value)) return '[Circular]';
          seen.add(value);
        }
        return value;
      }) ?? ''
    );
  } catch {
    return String(output);
  }
}

// Bounds and charset-restricts rule ids for the notice (G-6): kebab-case
// kept verbatim, anything else replaced by `unknown-rule`, capped.
export function boundNoticeRuleIds(ruleIds: unknown): string[] {
  const ids = Array.isArray(ruleIds) ? ruleIds : [];
  return ids
    .slice(0, NOTICE_RULE_IDS_MAX)
    .map((id) =>
      typeof id === 'string' && NOTICE_RULE_ID_RE.test(id)
        ? id.slice(0, NOTICE_RULE_ID_MAX)
        : 'unknown-rule',
    );
}

// Unique rule ids from a leaf pass's markers, for the U-12 success warning.
// `oversized-input` is a truncation marker, not a rule.
export function ruleIdsFromMarkers(markers: string[]): string[] {
  const ids = new Set<string>();
  for (const m of markers) {
    const inner = m.slice('[REDACTED:'.length, -1);
    if (inner !== 'oversized-input') ids.add(inner);
  }
  return [...ids];
}

export function decideRewriteOutcome(
  p: PendingRewrite,
  rendered: string | null,
): {
  outcome: OutputRewriteOutcome;
  reason?: RewriteUnobservedReason;
} {
  if (rendered === null) return { outcome: 'unobserved', reason: 'unwalkable' };
  const spanIn = (r: string, s: string): boolean =>
    r.includes(s) || r.includes(JSON.stringify(s).slice(1, -1));
  const hasSpan = p.spanLines.some((s) => spanIn(rendered, s));
  if (p.failedClosed) {
    // A DELIVERED blackout stays failed-closed, never applied (A-1).
    if (hasSpan) return { outcome: 'leaked' };
    if (rendered.includes(REDACTION_FAILED)) return { outcome: 'failed-closed' };
    return { outcome: 'unobserved', reason: 'neither-token' };
  }
  const hasMarker = p.markers.some((m) => rendered.includes(m));
  if (hasSpan && hasMarker) return { outcome: 'unobserved', reason: 'both-present' };
  if (hasSpan) return { outcome: 'leaked' };
  // Issue #145 review3 H1, widened to redaction by #207: a marker (the withhold placeholder or a `[REDACTED:<id>]` token) is public text,
  // so it proves a landed rewrite ONLY when a span was recorded to watch for the raw content. With none, content shaped to carry the
  // marker is indistinguishable from the rewrite: never `applied`, whichever pass owns the entry.
  if (hasMarker && p.spanLines.length === 0) return { outcome: 'unobserved', reason: 'no-content-span' };
  if (hasMarker) return { outcome: 'applied' };
  return { outcome: 'unobserved', reason: 'neither-token' };
}
