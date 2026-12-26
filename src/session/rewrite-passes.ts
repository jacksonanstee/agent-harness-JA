// The session's tool-output rewrite passes (issues #84, #145, #205): the
// model-facing redaction, the withhold, the in-band verifier and the
// stream-end flush, over one run's pending entries. Internal to the session.

import { sanitizeControlChars as sanitizeText, truncateWellFormed } from '../internal/sanitize.js';
import type { RedactResult } from '../security/index.js';
import { describeError } from './describe-error.js';
import { judgeLeakedByHookTimeoutWarning, withholdKeySurvivesWarning, withholdLeakedWarning, withholdSkippedWarning, withholdUnrewrittenWarning } from './judged-scan.js';
import { isMcpBlockTypeLeaf, MAX_REWRITE_DEPTH, MAX_REWRITE_NODES, rewriteContentLeaves } from './rewrite-leaves.js';
import {
  decideRewriteOutcome,
  droppedTailLine,
  NOTICE_TOOL_NAME_MAX,
  OVERSIZED_REDACTION_MARKER,
  REDACTION_FAILED,
  ruleIdsFromMarkers,
  stringifyForScan,
} from './rewrite.js';
import type { PendingRewrite, RewriteUnobservedReason } from './rewrite.js';
import { cleanSdkToken } from './sdk-refusal.js';
import type { OutputRewriteKind, OutputRewriteOutcome, SdkUserMessage, SessionDeps } from './types.js';
import { hasContentKey, MIN_SPAN_LINE, WITHHOLD_NONCE_HEX, WITHHOLD_SPAN_LINES_MAX, withholdPlaceholder, withholdSpanLine, withholdToken } from './withhold.js';

/** Validates the withhold nonce (8 lowercase hex); the value never enters the message. */
function assertValidWithholdNonce(value: string): string {
  if (!new RegExp(`^[0-9a-f]{${WITHHOLD_NONCE_HEX}}$`).test(value)) {
    throw new Error(`generateWithholdNonce() must return exactly ${WITHHOLD_NONCE_HEX} lowercase hex characters`);
  }
  return value;
}

export interface RewritePassesOptions {
  /** `redactSecrets` is read at each call, as it was inside `createSession`. */
  deps: Pick<SessionDeps, 'redactSecrets'>;
  warn: (message: string) => void;
  generateWithholdNonce: () => string;
  judgeRun: { hookWasCancelled: (toolUseId: string | null) => boolean } | null;
  recordRewriteOutcome: (
    tool: string,
    toolUseId: string | null,
    findings: number,
    truncated: boolean,
    outcome: OutputRewriteOutcome,
    kind: OutputRewriteKind,
    reason?: RewriteUnobservedReason,
  ) => void;
}

/** One per run(): the pending entries are never shared between runs (G-11). */
export function createRewritePasses({ deps, warn, generateWithholdNonce, judgeRun, recordRewriteOutcome }: RewritePassesOptions) {
  const pendingRewrites: PendingRewrite[] = [];

  // Pass 2 (D1): the model-facing rewrite. Returns the rewritten value when a
  // rewrite is warranted (findings, a failed-closed leaf, or an oversized
  // leaf), else null. Records `skipped`/`unrewritten` outcomes immediately and
  // enrols a returned rewrite in `pendingRewrites` for the verifier. It does
  // not throw: the redactor calls are wrapped and fail closed, and the walk is
  // wrapped so even a hostile-proxy `tool_response` whose traps throw (S-1)
  // becomes an observable `skipped` outcome rather than a lost rewrite. The
  // annotation and telemetry rows are recorded before it returns.
  function buildModelRewrite(
    tool: string,
    toolUseId: string | null,
    toolResponse: unknown,
    pass1FindingsCount: number,
  ): { value: unknown; pending: PendingRewrite } | null {
    if (deps.redactSecrets === undefined) return null;
    const redactor = deps.redactSecrets;
    let totalFindings = 0;
    let anyFailedClosed = false;
    let anyTruncated = false;
    const markers: string[] = [];
    const spanLines: string[] = [];
    // A leaf that fails closed had its WHOLE content blacked out, so the
    // thing to watch for in the model's copy is the original leaf's own first
    // line (A-1): if it survives, the blackout leaked; if the sentinel
    // survives, it was delivered. Held only in the pending map (G-11).
    const recordFailedSpan = (leaf: string): void => {
      const firstLine = leaf.split('\n')[0] ?? '';
      if (firstLine.length >= MIN_SPAN_LINE) spanLines.push(firstLine);
    };
    const leafFn = (leaf: string): string => {
      let result: RedactResult;
      try {
        result = redactor(leaf);
      } catch {
        anyFailedClosed = true;
        recordFailedSpan(leaf);
        return REDACTION_FAILED;
      }
      if (typeof result.redacted !== 'string') {
        anyFailedClosed = true;
        recordFailedSpan(leaf);
        return REDACTION_FAILED;
      }
      const findings = Array.isArray(result.findings) ? result.findings : [];
      for (const f of findings) {
        totalFindings += 1;
        const span = leaf.slice(f.start, f.end);
        const firstLine = span.split('\n')[0] ?? '';
        if (firstLine.length >= MIN_SPAN_LINE) spanLines.push(firstLine);
        // #207 review (F4): the markers to watch for come from the redactor's own findings, never from a pattern over the
        // redacted text, which still holds any `[REDACTED:...]` string the tool output carried (attacker-chosen ids, newlines).
        const marker = typeof f.rule_id === 'string' ? `[REDACTED:${f.rule_id}]` : null;
        if (marker !== null && result.redacted.includes(marker)) markers.push(marker);
      }
      if (result.redacted.includes(OVERSIZED_REDACTION_MARKER)) {
        anyTruncated = true;
        markers.push(OVERSIZED_REDACTION_MARKER);
        // #207 review: the marker alone is public text, so record a line of the dropped tail to watch for (one absent from the
        // rewrite), or a landed truncation with no finding would read `no-content-span`, never `applied`.
        const tail = droppedTailLine(leaf, result.redacted);
        if (tail !== null) spanLines.push(tail);
      }
      return result.redacted;
    };
    let walk: { value: unknown; skipped: boolean };
    try {
      walk = rewriteContentLeaves(tool, toolResponse, leafFn);
    } catch (error: unknown) {
      // rewriteContentLeaves rethrows anything that is not a RewriteSkip so a
      // genuine bug surfaces; a hostile-proxy `tool_response` whose traps throw
      // (S-1, unreachable from the SDK's JSON) would otherwise propagate out of
      // the callback and lose the rewrite with no row, the issue #83 no-op
      // shape. Contain it here as an observable `skipped` outcome.
      recordRewriteOutcome(tool, toolUseId, 0, false, 'skipped', 'redact');
      warn(`model-facing rewrite skipped for ${tool} output: the walk threw (${describeError(error)}); the raw output reached the model (#84)`);
      return null;
    }
    if (walk.skipped) {
      recordRewriteOutcome(tool, toolUseId, 0, false, 'skipped', 'redact');
      warn(
        `model-facing rewrite skipped for ${tool} output: not JSON, or beyond ` +
          `${MAX_REWRITE_NODES} nodes / depth ${MAX_REWRITE_DEPTH}; the raw output reached the model (#84)`,
      );
      return null;
    }
    if (totalFindings > 0 || anyFailedClosed || anyTruncated) {
      const dedupMarkers = [...new Set(markers)];
      const pending: PendingRewrite = {
        tool,
        toolUseId,
        findings: totalFindings,
        truncated: anyTruncated,
        failedClosed: anyFailedClosed,
        kind: 'redact',
        markers: dedupMarkers,
        spanLines,
        resolved: false,
      };
      pendingRewrites.push(pending);
      if (totalFindings > 0) {
        warn(
          `secrets redacted from the ${tool} output shown to the model ` +
            `(${totalFindings}, rules: ${ruleIdsFromMarkers(dedupMarkers).join(', ') || 'unknown'})`,
        );
      }
      if (anyTruncated) {
        warn(
          `the ${tool} output shown to the model was truncated at the redactor's size cap; ` +
            `the unscanned tail was withheld (#84)`,
        );
      }
      if (anyFailedClosed && totalFindings === 0) {
        warn(`a leaf of the ${tool} output failed redaction closed; the model received the blackout sentinel (#84)`);
      }
      return { value: walk.value, pending };
    }
    // No leaf-pass rewrite. The telemetry (JSON-text) pass may still have
    // found a secret the per-leaf pass cannot (a secret used as a JSON key,
    // A1): leave a row and a warning every time the blind spot is hit (G-9).
    if (pass1FindingsCount > 0) {
      recordRewriteOutcome(tool, toolUseId, 0, false, 'unrewritten', 'redact');
      warn(
        `the ${tool} output redaction telemetry pass found a secret the per-leaf model ` +
          `pass did not rewrite (e.g. a secret used as a JSON key); the model may have received it (#84)`,
      );
    }
    return null;
  }

  // Issue #145 B2a (spec D1, D4): replace every non-empty string leaf of the
  // model's copy, except an SDK-declared literal leaf (isShapeLeaf, #203) or an MCP block type, with the
  // placeholder and RE-OWN (or enrol) the verifier's pending entry. `source` is the copy the judge judged, by reference: the
  // redaction rewrite when one applied, else the raw response (D1; the custom
  // hook received the raw object at step 4 and could, as operator code, have
  // mutated it in between, S9). Null means nothing was withheld: a walk that
  // could not run (`skipped`) or that replaced no leaf (`unrewritten`, review
  // S3); each leaves its own `kind: 'withhold'` row and warning, and the
  // caller keeps today's note. A withhold that leaves an object key able to
  // carry content (`hasContentKey`) goes out, with an extra `unrewritten` row
  // and a warning. Never throws: the walk is wrapped like pass 2.
  function applyWithhold(
    tool: string,
    toolUseId: string | null,
    source: unknown,
    redaction: PendingRewrite | null,
  ): { value: unknown } | null {
    // Per-CALL nonce (review3 fold 3): a token disclosed for call N verifies only call N's entry, never a later call's. Memory only, like spans.
    // A seam that throws or returns a malformed value is a SKIPPED withhold (row + warning, today's note), never a rejected hook: caught here
    // rather than probed at run start, because a probe call would consume a nonce and shift an injected sequence (differential review L1).
    let withholdNonce: string;
    try {
      withholdNonce = assertValidWithholdNonce(generateWithholdNonce());
    } catch {
      recordRewriteOutcome(tool, toolUseId, 0, false, 'skipped', 'withhold');
      warn(withholdSkippedWarning(tool));
      return null;
    }
    const placeholder = withholdPlaceholder(truncateWellFormed(cleanSdkToken(tool), NOTICE_TOOL_NAME_MAX), withholdNonce);
    let replaced = 0;
    const contentSpans: string[] = [];
    let walk: { value: unknown; skipped: boolean };
    try {
      walk = rewriteContentLeaves(tool, source, (leaf, key) => {
        if (leaf === '') return leaf;
        // CLI vocabulary, not content: a kept leaf is no content span and not counted.
        if (isMcpBlockTypeLeaf(tool, key, leaf)) return leaf;
        replaced += 1;
        // The failed-closed sentinel is what the redaction pass put in the walked copy, never content the model could receive raw (review3 M1).
        const span = leaf === REDACTION_FAILED ? null : withholdSpanLine(leaf, placeholder);
        if (span !== null && contentSpans.length < WITHHOLD_SPAN_LINES_MAX && !contentSpans.includes(span)) contentSpans.push(span);
        return placeholder;
      });
    } catch {
      // A hostile-proxy `tool_response` whose traps throw (#84 S-1): an observable skipped outcome, never a lost hook.
      walk = { value: source, skipped: true };
    }
    if (walk.skipped) {
      recordRewriteOutcome(tool, toolUseId, 0, false, 'skipped', 'withhold');
      warn(withholdSkippedWarning(tool));
      return null;
    }
    if (replaced === 0) {
      recordRewriteOutcome(tool, toolUseId, 0, false, 'unrewritten', 'withhold');
      warn(withholdUnrewrittenWarning(tool));
      return null;
    }
    if (hasContentKey(walk.value)) {
      recordRewriteOutcome(tool, toolUseId, 0, false, 'unrewritten', 'withhold');
      warn(withholdKeySurvivesWarning(tool));
    }
    // The re-owned entry (spec D4): the withhold marker is the only marker; the
    // secret spans are KEPT (a surviving secret is still a leak) and the content
    // first lines added; failedClosed is false because the placeholder replaced
    // the sentinel too (S8). A new object replaces the redaction entry in place
    // (immutability: the old object is never mutated).
    // The redaction pass's span lines, kept so a surviving secret still reads leaked.
    const keptSpans = redaction?.spanLines ?? [];
    const entry: PendingRewrite = {
      tool,
      toolUseId,
      findings: redaction?.findings ?? 0,
      truncated: redaction?.truncated ?? false,
      failedClosed: false,
      kind: 'withhold',
      markers: [withholdToken(withholdNonce)],
      spanLines: [...keptSpans, ...contentSpans.filter((s) => !keptSpans.includes(s))],
      resolved: false,
    };
    const at = redaction === null ? -1 : pendingRewrites.indexOf(redaction);
    if (at >= 0) pendingRewrites[at] = entry;
    else pendingRewrites.push(entry);
    return { value: walk.value };
  }

  // D4 verifier: reads the stream's `user` tool_result blocks and decides the
  // three-state outcome for each matching pending rewrite. Wrapped so it warns
  // and never throws into the loop (G-11); no secret bytes escape (G-5).
  function verifyUserMessage(message: SdkUserMessage): void {
    try {
      const content = message.message?.content;
      const blocks = Array.isArray(content) ? content : [];
      for (const block of blocks) {
        if (typeof block !== 'object' || block === null) continue;
        const b = block as { type?: unknown; tool_use_id?: unknown; content?: unknown };
        if (b.type !== 'tool_result') continue;
        const id = typeof b.tool_use_id === 'string' ? sanitizeText(b.tool_use_id) : null;
        if (id === null) continue;
        const p = pendingRewrites.find((x) => !x.resolved && x.toolUseId === id);
        if (p === undefined) continue;
        let rendered: string | null;
        try {
          rendered = stringifyForScan(b.content);
        } catch {
          rendered = null;
        }
        p.resolved = true;
        const decided = decideRewriteOutcome(p, rendered);
        if (decided.outcome === 'leaked') {
          warn(judgeRun?.hookWasCancelled(p.toolUseId) === true
            ? judgeLeakedByHookTimeoutWarning(p.tool)
            : p.kind === 'withhold'
              ? withholdLeakedWarning(p.tool)
              : `the ${p.tool} output rewrite LEAKED: a redacted secret survived into the model's copy (#84)`);
        }
        recordRewriteOutcome(p.tool, p.toolUseId, p.findings, p.truncated, decided.outcome, p.kind, decided.reason);
      }
    } catch (error: unknown) {
      warn(`rewrite verifier error: ${describeError(error)}`);
    }
  }

  function flushUnobserved(): void {
    try {
      for (const p of pendingRewrites) {
        if (p.resolved) continue;
        p.resolved = true;
        // Guard PER pending (V-3): recordTelemetry already swallows a throwing
        // sink, so this is defence in depth, but a per-iteration guard means a
        // throw on one pending cannot skip the rows for the rest.
        try {
          recordRewriteOutcome(p.tool, p.toolUseId, p.findings, p.truncated, 'unobserved', p.kind, 'no-user-message');
        } catch (error: unknown) {
          warn(`rewrite flush error for ${p.tool}: ${describeError(error)}`);
        }
      }
    } catch (error: unknown) {
      warn(`rewrite flush error: ${describeError(error)}`);
    }
  }

  return { buildModelRewrite, applyWithhold, verifyUserMessage, flushUnobserved };
}
