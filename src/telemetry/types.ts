export type TelemetryEventType = 'turn-cost' | 'tool-trace' | 'hook-event' | 'skill-drop' | 'tool-rewrite' | 'judge-call' | 'init-check';

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number | null;
  cacheReadInputTokens: number | null;
}

/**
 * One model's share of a run, from the SDK result's `modelUsage` (#212). The
 * same shape as `ModelUsageRow` in src/internal/pricing.ts; restated here so
 * this file keeps no imports.
 */
export interface TurnModelUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  /** Cache writes by lifetime (#227); absent on older rows and when the SDK sent none. */
  cacheCreationEphemeral5mInputTokens?: number;
  cacheCreationEphemeral1hInputTokens?: number;
  webSearchRequests: number;
  /** The SDK's own figure for this model, or null when it sent none. */
  sdkCostUsd: number | null;
}

export interface TurnCostPayload {
  model: string;
  ruleId: string;
  costUsd: number | null;
  numTurns: number | null;
  usage: TurnUsage | null;
  /** SDK-reported session id when one arrived; telemetry keys on the harness id. */
  sdkSessionId: string | null;
  /** SDK result subtype ('success', 'error_max_turns', …), the harness's 'error_context_full' (#258), or null on stream error. */
  resultSubtype: string | null;
  /**
   * Refusal fields (ADR-0025). OPTIONAL, not because a writer may omit them —
   * the session layer always supplies all three — but because
   * `isTurnCostPayload` also validates on the READ path and throws on a
   * mismatch. Required fields here would make every turn-cost row written
   * before ADR-0025 unreadable, including `telemetry export` over an existing
   * database. See store.test.ts 'still reads a turn-cost row written before the
   * refusal fields existed'.
   */
  stopReason?: string | null;
  /**
   * Which channel detected a refusal, or null if none did. This is the ONLY
   * field that is non-null whenever a refusal was detected: the SDK documents
   * `api_refusal_category` as null "when neither source carried a category
   * (normal, not an error)", and a no-fallback banner can arrive on a result
   * whose `stop_reason` is not 'refusal'. Without this field such a row is
   * indistinguishable from a clean success, which is the exact defect ADR-0025
   * exists to remove.
   */
  refusalSource?: string | null;
  refusalCategory?: string | null;
  /** Non-null means the answering model was NOT `model` above (a fallback swap). */
  refusalFallbackModel?: string | null;
  /**
   * Pre-run cost estimate in USD (#192, `src/internal/pricing.ts`), stored so
   * `telemetry cost --estimate` can set it beside `costUsd`. OPTIONAL for the
   * same reason as the refusal fields: rows written before #192 carry no key
   * and must still validate on read. No schema migration is needed because the
   * payload is JSON (ADR-0011). Null means no estimate could be made (unpriced
   * model, or `maxTurns` unset); it is never zero.
   */
  estimateUsd?: number | null;
  /**
   * The estimate's inputs, so a stored figure can be re-derived and a later
   * price or default change does not silently re-mean old rows. All optional
   * for the same reason as `estimateUsd`.
   */
  estimateSystemPromptChars?: number | null;
  estimateTurns?: number | null;
  /** The operator's output-token guess, or null when the default was used. */
  estimateOutputCount?: number | null;
  /** True when `DEFAULT_EXPECTED_OUTPUT_TOKENS` stood in for a missing guess. */
  estimateOutputDefaulted?: boolean;
  /** The `checked` date of the price row used (`PriceRow.checked`). */
  estimatePriceChecked?: string | null;
  /**
   * The dollar ceiling the run passed the SDK (issue #187, ADR-0041). A run
   * the cap stopped has `resultSubtype` 'error_max_budget_usd'. OPTIONAL only
   * so rows written before #187 still validate on read; the session always
   * writes it.
   */
  maxBudgetUsd?: number;
  /**
   * True when the caller cancelled the run (Ctrl-C at the CLI, issue #187 D5).
   * Optional for the same reason; `costUsd` is usually null on such a row,
   * because the SDK reports no cost for an aborted run (probe 29/10/2026).
   */
  interrupted?: boolean;
  /**
   * Per-model usage from the SDK result (#212), or null when the result carried
   * none. OPTIONAL so rows written before #212 still validate on read.
   */
  modelUsage?: TurnModelUsage[] | null;
  /**
   * The run's cost priced by the harness's own table (`priceModelUsage`), or
   * null when it cannot be priced whole: no usage, an unpriced model, an
   * unusable count, an overflow, a set cut at MODEL_USAGE_MAX, a model whose
   * cumulative prompt is over its long-context step (#219), or per-model SDK costs
   * that do not cover the SDK total. `costUsd` stays the SDK's figure, which the
   * bundled CLI at 0.3.201 priced about 1.5x high for Sonnet 5 (0.3.312 prices it
   * at list, #219); `telemetry cost` leads with this one. Optional for the same reason.
   */
  pricedCostUsd?: number | null;
  /** The `checked` date of the price table used for `pricedCostUsd`. */
  pricedPriceChecked?: string | null;
}

/**
 * No success/failure flag: the SDK's PostToolUse `tool_response` carries
 * structured output (e.g. BashOutput's stdout/stderr/interrupted) but no single
 * outcome boolean, and a hardcoded value would assert something false into a
 * persisted, exported surface. Add one only when it can be derived truthfully
 * from `tool_response` (ADR-0032 made that field actually readable).
 */
/**
 * Structural MIRROR of the session layer's tool-trace phases and rewrite
 * outcomes (issue #84). Deliberately NOT imported from src/session — telemetry
 * is a leaf below harness (layering.test.ts), the same rule that makes
 * `HookEventKind` a mirror of hooks' kinds and `SkillDropReason` a mirror of
 * session's. The origin unions live in src/session/types.ts; a presence-record
 * drift test in src/session/session.test.ts (the `SkillDropReason` idiom, G-10)
 * proves the two stay equal, because nothing here can derive one from the other.
 */
export type ToolTracePhase = 'post-tool' | 'post-tool-failure';
export type ToolAnnotationVerdict = 'block' | 'ask';
export type ToolRewriteOutcome =
  | 'applied'
  | 'leaked'
  | 'unobserved'
  | 'unrewritten'
  | 'skipped'
  | 'failed-closed';
/**
 * Which pass wrote a `tool-rewrite` row (issue #145 B2a, spec D5): the #84
 * secret redaction (`redact`) or the judge-block withhold (`withhold`, a
 * shape-preserving placeholder, ADR-0039). Mirror of session's
 * `OutputRewriteKind`; a drift test in src/session/session.test.ts keeps them
 * equal. OPTIONAL on the READ path only: rows written before B2a carry no key,
 * and `isToolRewritePayload` validates on read too (the TurnCostPayload
 * refusal-field precedent); every row written since carries it.
 */
export type ToolRewriteKind = 'redact' | 'withhold';
/** Why an `unobserved` rewrite could not be confirmed in band (mirror, U-11). */
export type ToolRewriteUnobservedReason =
  | 'no-user-message'
  | 'both-present'
  | 'unwalkable'
  | 'neither-token'
  | 'no-content-span';

/**
 * Whether the row's text had the operator's home directory replaced by `~` before it was cut to length (issue #59;
 * ADR-0027 decision 3: a transform keyed on the home directory must say in the row whether it fired). `applied: false` is
 * not "no path here", and `applied: true` is not "no other path here". Absent on rows written before it existed. The
 * shape of `HomeElision` in src/internal/home-elision.ts, restated because this file keeps no imports.
 */
export interface HomeElisionSignal {
  applied: boolean;
  transform: string;
}

export interface ToolTracePayload {
  tool: string;
  /**
   * 'post-tool' for a successful call, 'post-tool-failure' for a failed one
   * (issue #84, D8). WIDENED from 'post-tool' only; `isToolTracePayload` and
   * store.test.ts were extended in the same change (G-4) — a validator that
   * still accepted 'post-tool' only would dead-letter every failure row.
   */
  phase: ToolTracePhase;
  resultSummary: string | null;
  /** The injection verdict when the scan flagged this result, else absent (D5). */
  annotation?: ToolAnnotationVerdict;
  /** For `resultSummary`. */
  homeElision?: HomeElisionSignal;
}

/**
 * Model-facing rewrite decision for one tool call (issue #84, D5). Written when
 * the outcome is decided (verifier), at stream end for each still-`unobserved`
 * rewrite, and once per `unrewritten` call — every path leaves a row.
 * `findings` is the per-leaf model-pass count; `truncated` marks an oversized
 * leaf carrying the redactor's marker. `reason` is present on `unobserved` rows.
 * A withheld call on the `unrewritten` or skipped redaction path carries TWO rows for one `tool_use_id`, pass 2's (no `kind` before B2a, `kind: 'redact'` since) and the withhold's (`kind: 'withhold'`); a reader joining to `judge-call` selects `kind = 'withhold'` (spec D4, S6). A withhold that left an object key able to carry content adds an `unrewritten` row before its landing row.
 */
export interface ToolRewritePayload {
  tool: string;
  tool_use_id: string | null;
  findings: number;
  truncated: boolean;
  outcome: ToolRewriteOutcome;
  reason?: ToolRewriteUnobservedReason;
  /** Which pass wrote the row (#145 B2a); absent only on rows written before it. */
  kind?: ToolRewriteKind;
}

/**
 * Structural MIRRORS of the session judge's state union and of security's
 * verdict and error-kind unions (issue #96 PR-B1, spec D6, A-8). Telemetry is
 * a leaf and may import neither session nor security, so nothing here derives
 * from the origins (`JudgeSessionState` in src/session/types.ts, `Verdict`
 * and `JudgeErrorKind` in src/security); drift tests in
 * src/session/judged-scan.test.ts prove each equal to its origin. Grow an
 * origin without its mirror and every row with the new value fails
 * validation and is lost to one stderr warning.
 */
export type JudgeCallState =
  | 'not-escalated'
  | 'oversized'
  | 'judged'
  | 'timed-out'
  | 'failed'
  | 'refused'
  | 'cap-reached'
  | 'hook-cancelled'
  | 'stopped'
  | 'queue-timed-out';
export type JudgeCallVerdict = 'pass' | 'ask' | 'block';
export type JudgeCallErrorKind = 'call-failed' | 'unparseable' | 'unknown-enum' | 'refused';

/**
 * One tool result that took the judge path (spec D6, K-6). CLOSED: the
 * validator rejects any key outside this set, so no tool output, excerpt or
 * reply text can ride on the row (the PR-A CG2 rule, G-4). `redacted` is D6's
 * one definition, measured on the copy the judge actually received (findings,
 * failed closed, or truncated). `errorKind` is the recorded call's kind when
 * `state` is `failed` or `refused`, else null (issue #152: a refused row
 * carries `state: 'refused'`, `judge: null`, `errorKind: 'refused'` and a
 * `composed` of at least `ask`; no verdict was given). `costUsd` is the
 * call's cost as of the row write; a call that settles after its row stays
 * null here.
 */
export interface JudgeCallPayload {
  tool: string;
  tool_use_id: string | null;
  phase: ToolTracePhase;
  state: JudgeCallState;
  heuristic: JudgeCallVerdict;
  judge: JudgeCallVerdict | null;
  composed: JudgeCallVerdict;
  errorKind: JudgeCallErrorKind | null;
  redacted: boolean;
  costUsd: number | null;
  durationMs: number;
  /**
   * Issue #145 B2a (spec D5): true when the harness DECIDED to withhold this
   * result and RETURNED the placeholder rewrite. A decision, never a landing:
   * whether the placeholder reached the model is the `tool-rewrite` row's
   * claim (`kind: 'withhold'`, joined on `tool_use_id`), and a reader must
   * never read this key as "the model did not see it". OPTIONAL on the READ
   * path only (the TurnCostPayload refusal-field precedent above): rows
   * written before B2a carry no key; every row written since carries a
   * boolean, `false` included.
   */
  withholdDecided?: boolean;
}

/**
 * Structural MIRRORS of security's `InitCheckState` and of its two caps,
 * `INIT_CHECK_LIST_MAX` and `INIT_CHECK_NAME_MAX` (src/security/init-check.ts;
 * issue #232). Telemetry is a leaf: lint forbids it importing session, and
 * by convention it imports nothing from security either (keeping the export
 * path off security's heavy barrel), so nothing here derives from the origin; drift tests in
 * src/session/init-check-row.test.ts prove each equal to it. Grow the origin
 * without its mirror and every row with the new value fails validation and is
 * lost to one stderr warning.
 */
export type InitCheckRowState = 'not-run' | 'clean' | 'found';
export const INIT_CHECK_ROW_LIST_MAX = 16;
export const INIT_CHECK_ROW_NAME_MAX = 64;

/**
 * The run's `system/init` check (issue #232, ADR-0046 D4), one row per run,
 * `not-run` included, so a reader can tell "checked and clean" from "never
 * checked". CLOSED: the validator rejects any key outside this set. Each list
 * holds at most INIT_CHECK_ROW_LIST_MAX distinct names, each at most
 * INIT_CHECK_ROW_NAME_MAX UTF-16 units, already cleaned of control and bidi
 * characters by the check; the counts are the distinct names before the cap,
 * so `list.length` is `min(count, INIT_CHECK_ROW_LIST_MAX)`. `clean` and
 * `not-run` carry empty lists and zero counts; `found` has a count above zero.
 */
export interface InitCheckPayload {
  state: InitCheckRowState;
  unruledTools: string[];
  unknownAgents: string[];
  unruledToolCount: number;
  unknownAgentCount: number;
  /** Paths of plugins that are not the CLI's own (ADR-0051), with their count: both or neither. Absent when none was found, and on every row from before 26/12/2026. */
  foreignPlugins?: string[];
  foreignPluginCount?: number;
}

/**
 * Structural mirror of hooks' HookEventRecord kinds. Deliberately NOT imported
 * from src/hooks — telemetry and hooks are peer leaf modules; the adapter that
 * maps one to the other lives in the composition root (src/cli/shared.ts, `hookRecordToTelemetryInput`).
 *
 * The union is read-compatible: `granted-by-rule` joined it with ADR-0040, so
 * rows written before that never carry it and every older row still validates.
 */
export type HookEventKind = 'denied-by-hook' | 'granted-by-rule' | 'hook-error' | 'hook-fired';

export interface HookEventPayload {
  kind: HookEventKind;
  event: string;
  tool?: string;
  reason?: string;
  handlerIndex?: number;
  handlersFired?: number;
  /** For `reason`; absent on a row without one. */
  homeElision?: HomeElisionSignal;
}

/**
 * Structural mirror of session's SkillDropReason. Deliberately NOT imported
 * from src/session — telemetry is a leaf below harness (layering.test.ts), the
 * same rule that makes HookEventKind a structural mirror of hooks' kinds.
 */
export type SkillDropReason = 'injection-block' | 'prompt-budget';

/**
 * These are the VALIDATION bound: `isSkillDropPayload` (src/telemetry/store.ts)
 * rejects any field longer (or, for the two `*_MAX` array caps, larger) than
 * its limit. They are shared by the CAPTURE site (session) and the READ-path
 * validator and must be the same constants, not two sets of literals:
 * assertValidInput runs BEFORE sanitizePayload on the write path, so a
 * capture site that capped differently would trip the store's own validator
 * and silently lose rows.
 *
 * `name` and `path` specifically must be bounded through `boundSkillDropName`
 * / `boundSkillDropPath` (src/telemetry/store.ts, re-exported from
 * src/telemetry/index.ts) rather than truncated manually — do not call
 * `truncateWellFormed`/`truncateTailWellFormed` directly against
 * SKILL_DROP_NAME_MAX/SKILL_DROP_PATH_MAX. The reason is the ⚠️ below.
 *
 * The four array caps have no helper, but they are NOT uniform, and the
 * difference is what the shipped capture site actually does:
 *   - CHANNELS_MAX / CHANNEL_MAX are pure limits. `channels` is harness-
 *     authored from a closed union, so the capture site passes it through
 *     whole — neither sliced nor element-truncated. Both are guarded from the
 *     session side, the only side that lints: cardinality by the drift guards,
 *     element length by session.test.ts's `every channel name fits` test.
 *   - RULE_IDS_MAX / RULE_ID_MAX DO carry truncation semantics at the capture
 *     site, because rule ids come from a caller-supplied `scanInjection` and
 *     are bounded by nothing. The array is sliced to RULE_IDS_MAX and each
 *     element truncated to RULE_ID_MAX **- 1**, per the ⚠️ below.
 * Do not "simplify" that to `truncateWellFormed(id, SKILL_DROP_RULE_ID_MAX)`:
 * the truncators append an ellipsis ON TOP of `max`, so that yields RULE_ID_MAX
 * + 1 units, fails isSkillDropPayload, throws in assertValidInput, and
 * recordTelemetry downgrades it to one stderr warning — the row is lost.
 *
 * `SKILL_DROP_CHANNELS_MAX` is not a free-standing budget: it is the
 * CARDINALITY of the `SkillDropChannel` union (src/session/types.ts), because
 * `DroppedSkill.channels` can name at most every channel once. Nothing here
 * derives it — layering forbids telemetry importing session — so it is
 * hand-copied by necessity and guarded from the other side instead, by the
 * drift test in src/session/session.test.ts. Grow the union without bumping
 * this and the widest drops fail `isSkillDropPayload`, get downgraded to a
 * warning by `recordTelemetry`, and vanish.
 *
 * ⚠️ SKILL_DROP_NAME_MAX/SKILL_DROP_PATH_MAX ARE TOTAL STORED LENGTH,
 * INCLUDING THE ELLIPSIS — this is why the two helpers exist rather than
 * "just pass the cap to the truncator." Truncators bound the CONTENT at `max`
 * and then append (or prepend) a U+2026, so a truncated value is `max + 1`
 * units — pinned behaviour, asserted at src/eval/scorecard/sanitize.test.ts.
 * `boundSkillDropName`/`boundSkillDropPath` own the resulting `CAP - 1`
 * arithmetic (and, for `path`, the truncated-flag derivation) so no caller
 * re-derives it by hand: getting that arithmetic backwards makes every
 * truncated row fail isSkillDropPayload, throw in assertValidInput, and get
 * downgraded to a warning by recordTelemetry — i.e. the pathological long
 * attacker-controlled paths, the rows most worth having, are exactly the ones
 * silently lost.
 */
export const SKILL_DROP_NAME_MAX = 200;
export const SKILL_DROP_PATH_MAX = 1024;
/**
 * TOTAL stored length of `HookEventPayload.reason`, INCLUDING the ellipsis
 * (same convention as the two caps above; `boundHookEventReason` owns the
 * `MAX - 1` arithmetic). A hook reason is ANY registered hook's throw message,
 * so it is attacker-influenced in principle (issue #75, ADR-0031 decision 4);
 * the capture seam (`hookRecordToTelemetryInput`, src/cli/shared.ts) redacts
 * first and then calls the bound helper. Chosen to match the memory summary's
 * SUMMARY_TEXT_LIMIT (src/session/session.ts) for the OTHER retained copy of
 * the same string, but that constant bounds CONTENT before its ellipsis, so
 * a truncated memory reason is 201 units where this row is 200. The parity
 * that matters is the order (redact before truncate) and the ceiling, not
 * byte-equal lengths; both seams pin their own value exactly. NOT enforced by
 * the read-path validator on purpose: `rowToEvent` denies a whole export on
 * one rejected row, and rows written before this cap existed may exceed it.
 */
export const HOOK_EVENT_REASON_MAX = 200;
/**
 * Length of `SkillDropPayload.pathDigest`, in lowercase hex characters (issue
 * #50). Each hex character carries 4 bits, so the value below is a 128-bit
 * digest.
 *
 * The width is set by the THREAT, not by taste. This field exists to survive a
 * DELIBERATE attacker: they author the skill pack, so they choose both paths,
 * and forcing two audit rows to collide defeats the field's only purpose. That
 * rules out a non-cryptographic hash (FNV-class collisions are constructible by
 * hand) — but it equally rules out a short truncation of a good one, because a
 * 64-bit digest has a birthday bound near 2^32 hashes, minutes of commodity GPU
 * time and well inside an attacker's budget. At 128 bits the bound is 2^64,
 * which is not reachable.
 *
 * NEITHER DIRECTION IS A FREE EDIT, and the guard lives elsewhere, so it is
 * named here the way `SKILL_DROP_CHANNELS_MAX` names its drift test above.
 * Narrowing restores the forceable collision. Widening is a BREAKING READ
 * CHANGE rather than an improvement: the validator's pattern is anchored at
 * exactly this width and `query()` throws on the first row that fails it, so
 * old rows would deny the whole trail. Raise the width by adding a NEW FIELD,
 * not by editing this number.
 *
 * BOTH directions are refused by one EXACT PIN in `src/telemetry/store.test.ts`
 * ('pins the digest at exactly 128 bits'). It was a one-way ratchet until issue
 * #55 — narrowing red, widening green — which is the state ADR-0011 decision 18
 * records and closes. Decision 16 carries the full width argument.
 */
export const SKILL_DROP_PATH_DIGEST_LEN = 32;
export const SKILL_DROP_CHANNELS_MAX = 3;
export const SKILL_DROP_CHANNEL_MAX = 64;
export const SKILL_DROP_RULE_IDS_MAX = 32;
export const SKILL_DROP_RULE_ID_MAX = 64;

/**
 * `path` is bounded TAIL-first (see truncateTailWellFormed): skill names are
 * not unique and only the path disambiguates, and a path's distinguishing part
 * is its filename. `ruleIds` is bounded in BOTH count and element length
 * because `SessionDeps.scanInjection` is caller-supplied code, not the shipped
 * rule table — the rule-table bound described in scan.ts does not apply here.
 */
/**
 * The `path`/`pathForm` pair (issue #59 round 2, ADR-0031 decision 6). A
 * union so the invalid pairings are unrepresentable: a null path may only
 * ever claim suppression, and a suppressed row may never carry a value.
 *
 * `pathForm` is OPTIONAL on the string arm because rows written before the
 * field existed carry a (then-absolute) path and no form — one required
 * field on legacy rows would deny the whole trail through `rowToEvent`,
 * exactly the pathDigest lesson below. The session write site ALWAYS sets it
 * ('root-relative'); absence means a legacy row, and that absence is what
 * distinguishes eras (the ADR-0011 item 16 argument for keeping the field
 * name, re-verified for this sink in ADR-0031).
 *
 * `path` itself is ROOT-RELATIVE to the skills root the loader scanned
 * (legacy rows are absolute), and ALREADY ESCAPED (not merely cleaned) by
 * the write site via `escapePathUnsafe` (src/internal/sanitize.ts). The
 * escape runs AFTER relativisation, on the string actually stored —
 * relativise, then escape, then bound — because escape tokens are not path
 * segments and the cap must bound the stored form, not a pre-image that
 * grows during escaping. Deleting an invisible character instead of
 * escaping it would be lossy in exactly the way `pathTruncated` exists to
 * prevent for truncation: a hostile `he<U+200B>lper.md` must not read back
 * byte-identical to a benign `helper.md` (round-1 fix, issue #46
 * Finding 1).
 *
 * TRUST BOUNDARY, stated for both properties: `isSkillDropPayload`
 * (store.ts) validates shape, not content. A direct writer that skips
 * escaping is not rejected there, and neither is one that stamps
 * `pathForm: 'root-relative'` on a string that is absolute or was never
 * derived from any root — the validator cannot know the root. Same
 * boundary as every other string field on this payload; consumers keying
 * on `pathForm` inherit it.
 */
export type SkillDropPathPair =
  | { path: string; pathForm?: 'root-relative' }
  | { path: null; pathForm: 'suppressed' };

export type SkillDropPayload = SkillDropPayloadFields & SkillDropPathPair;

export interface SkillDropPayloadFields {
  name: string;
  /**
   * OUT-OF-BAND truncation marker for `path`. The in-band ellipsis cannot be
   * trusted: U+2026 is a legal filename character and skill paths are
   * attacker-authored (a malicious cloned repo is in scope per the security
   * model), so a file literally named '…foo.md' is byte-identical to a
   * genuinely truncated path. That lets an attacker forge "the real path is
   * longer" and send an analyst to the wrong file, or collide a short path
   * with a truncated long one — defeating the single job `path` exists for.
   *
   * `name` deliberately does NOT get an equivalent flag: it is a display
   * label, is not unique, and is not the disambiguator. Scope choice, not
   * oversight.
   */
  pathTruncated: boolean;
  /**
   * OUT-OF-BAND marker mirroring `pathTruncated`, for the same reason: `path`
   * above went through `escapePathUnsafe` at capture, and whether it needed
   * to (i.e. whether the raw path carried a control/bidi/invisible
   * character) is itself a signal worth keeping structural rather than
   * requiring a consumer to re-derive it by scanning for `\u{` substrings —
   * which a legitimately named file could also contain (see
   * `escapePathUnsafe`'s anti-forgery doc comment).
   *
   * Being a property of the PRE-IMAGE, it deliberately survives truncation:
   * `boundSkillDropPath` drops a cut-straddling token whole, so a stored
   * `path` may contain no escape token at all while this flag is correctly
   * true. That is not a desync — re-deriving from the stored string is the
   * bug. Backslash-doubling alone never sets it (it neutralises nothing);
   * see DroppedSkill.pathHasEscapes for the full contract.
   */
  pathHasEscapes: boolean;
  /**
   * SHA-256 of the FULL RAW path, first `SKILL_DROP_PATH_DIGEST_LEN` hex
   * characters. Present only when `pathTruncated` is true, because a complete
   * path is already its own identity (issue #50).
   *
   * That coupling is ENFORCED as of issue #55, on read as well as on write
   * (`isPayloadForType` serves both): `isSkillDropPayload` rejects a payload
   * carrying a digest alongside `pathTruncated: false`.
   *
   * Read that for exactly what it is — COHERENCE between two fields, not the
   * truth of either. A writer that sets `pathTruncated: true` beside a
   * well-formed digest on a short, complete path is still admitted, so the
   * guard helps against an honest-but-buggy direct writer and against
   * read/write drift, not against a forger. The CONVERSE is deliberately NOT
   * enforced, and cannot be in this shared validator without denying legacy
   * reads — see the optionality warning below and ADR-0011 decision 18.
   *
   * WHY IT EXISTS: tail truncation keeps the filename and discards everything
   * before it, so two paths differing only BEFORE the cut store byte-
   * identically — and `path` exists precisely to disambiguate skills whose
   * names collide. `pathTruncated` tells an operator the path was cut; it does
   * not tell them a DISTINGUISHING character was lost. An attacker authoring a
   * cloned repo controls directory depth and naming, so the offset is
   * engineerable.
   *
   * ⚠️ OPTIONAL ON PURPOSE, and it must stay that way. Rows written before
   * this field existed carry no `pathDigest`. Requiring it would fail
   * `isSkillDropPayload` on READ, and `rowToEvent` throws rather than skipping
   * the row, so `query()` would throw on every call and deny the ENTIRE trail
   * — every unrelated event included — for anyone who had already run the
   * shipping build. Verified empirically before choosing optional: removing
   * one required field from one stored row made `telemetry export` exit 1 with
   * zero rows out of twenty-five.
   *
   * It also cannot be backfilled by a migration, because the digest is taken
   * over the full raw path and that is exactly what truncation discarded.
   *
   * Derive it from `boundSkillDropPath`, which returns it from the SAME call
   * that truncates, so the digest and `pathTruncated` cannot disagree. Do not
   * compute it from the STORED path: that collides exactly as the stored value
   * does, which is the bug this field exists to fix.
   */
  pathDigest?: string;
  reason: SkillDropReason;
  /** Scanned channels that blocked the skill; empty for 'prompt-budget'. */
  channels: string[];
  ruleIds: string[];
}

/**
 * Maximum length of `sessionId` / `turnId`, in UTF-16 code units (issue #51).
 * Comfortably above a UUID (36) and a prefixed ULID, and far below anything
 * that belongs in an indexed correlation column.
 *
 * Enforced with the charset by `isValidCorrelationId` (src/telemetry/store.ts),
 * which is the single definition used by BOTH the store's write gate and the
 * session layer's construction-time check. Two copies of this rule would drift,
 * and the drift would be invisible: the store's rejection is downgraded to a
 * warning by `recordTelemetry`, so the looser side would silently win.
 */
export const TELEMETRY_ID_MAX = 128;

/** Base shape, do not extend or construct directly; use the TelemetryEvent / TelemetryEventInput unions. */
export interface TelemetryEventBase {
  id: string;
  /**
   * Harness-generated session id — stable across hook/session/tool events.
   *
   * REJECTED, never sanitised, when it falls outside `isValidCorrelationId`
   * (issue #51). Every other attacker-influenced string in this module is
   * sanitised on write; these two are not, and the asymmetry is deliberate.
   * `sanitizeControlChars` maps every control character to a single space, so
   * sanitising would map two DISTINCT ids onto one value in the columns whose
   * only job is correlation, the same collision class issue #50 exists to
   * close for `path`. It would also not have closed the reported vector, since
   * it does not strip bidi at all. A correlation key is identity, so the only
   * safe response to a malformed one is refusal.
   */
  sessionId: string;
  /** Turn-scoped correlation id; with sessionId reconstructs a full trace. */
  turnId: string;
  /** epoch ms */
  ts: number;
}

export type TelemetryEvent =
  | (TelemetryEventBase & { type: 'turn-cost'; payload: TurnCostPayload })
  | (TelemetryEventBase & { type: 'tool-trace'; payload: ToolTracePayload })
  | (TelemetryEventBase & { type: 'hook-event'; payload: HookEventPayload })
  | (TelemetryEventBase & { type: 'skill-drop'; payload: SkillDropPayload })
  | (TelemetryEventBase & { type: 'tool-rewrite'; payload: ToolRewritePayload })
  | (TelemetryEventBase & { type: 'judge-call'; payload: JudgeCallPayload })
  | (TelemetryEventBase & { type: 'init-check'; payload: InitCheckPayload });

/** Base shape, do not extend or construct directly; use the TelemetryEvent / TelemetryEventInput unions. */
export interface TelemetryInputBase {
  sessionId: string;
  turnId: string;
  /** epoch ms; the store stamps Date.now() when omitted. */
  ts?: number;
}

/** What callers pass to `record`. The store fills `id` (and `ts` if omitted). */
export type TelemetryEventInput =
  | (TelemetryInputBase & { type: 'turn-cost'; payload: TurnCostPayload })
  | (TelemetryInputBase & { type: 'tool-trace'; payload: ToolTracePayload })
  | (TelemetryInputBase & { type: 'hook-event'; payload: HookEventPayload })
  | (TelemetryInputBase & { type: 'skill-drop'; payload: SkillDropPayload })
  | (TelemetryInputBase & { type: 'tool-rewrite'; payload: ToolRewritePayload })
  | (TelemetryInputBase & { type: 'judge-call'; payload: JudgeCallPayload })
  | (TelemetryInputBase & { type: 'init-check'; payload: InitCheckPayload });

export interface TelemetryFilter {
  sessionId?: string;
  turnId?: string;
  type?: TelemetryEventType;
  /** epoch ms, inclusive. */
  since?: number;
  /** epoch ms, exclusive. */
  until?: number;
  /** Non-negative integer cap on the number of rows returned. */
  limit?: number;
  /** Order by `ts` (rowid tiebreak); default 'asc' — trace order. */
  order?: 'asc' | 'desc';
}

export type TelemetryErrorKind = 'constraint' | 'db';

export interface TelemetryError {
  kind: TelemetryErrorKind;
  message: string;
}

export type RecordResult =
  | { ok: true; value: TelemetryEvent }
  | { ok: false; error: TelemetryError };

export interface TelemetryStore {
  record(event: TelemetryEventInput): RecordResult;
  query(filter?: TelemetryFilter): TelemetryEvent[];
}
