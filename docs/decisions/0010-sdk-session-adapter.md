# ADR-0010: SDK session adapter — injected `query`, structural SDK types, hook bridging

- **Date:** 2026-07-06
- **Status:** Accepted
- **Deciders:** the maintainer
- **Related requirements:** H-1
- **Related ADRs:** 0003 (Claude SDK first), 0008 (hook runtime), 0009 (memory store)

## Context

H-1 wires the four Week-1 modules (router, skills, hooks, memory) into a Claude
Agent SDK session so `agent-harness-ja run "<prompt>"` executes an agent
end-to-end (architecture data-flow steps 2–15; security steps 8–11 are Week 2).
Three design questions:

1. How does the session module depend on the SDK so tests never touch the
   network or the bundled Claude Code binary?
2. Which types does the harness use for SDK messages and hook callbacks?
3. How do the SDK's hook events map onto the harness `HookRuntime` events?

## Decision

1. **Injected `query`.** `createSession(deps, config)` takes the SDK's `query`
   function as `deps.query` — the same injected-seam pattern as hooks
   (ADR-0008 sink) and memory (ADR-0009 connection). The CLI is the only place
   the real SDK is imported (dynamically, after arg/env validation). Tests
   inject fake async generators.

2. **Structural SDK types, not SDK imports.** `src/session/types.ts` declares
   minimal structural views (`SdkMessage`, `SdkHookCallback`, `QueryOptions`)
   containing only the fields the harness reads. The real `query` is cast to
   `QueryFn` at the CLI boundary. Rationale: the SDK's type surface is large
   and moving; depending only on observed fields keeps the session module
   testable with plain objects and shrinks the migration cost if the SDK
   changes (ADR-0003's named risk).

3. **Hook event mapping.** Harness events fire at the architecture's numbered
   steps; only the two tool events bridge through SDK hooks:

   | Architecture step | Harness event   | Fired by                                | SDK surface |
   |---|---|---|---|
   | 4  | `session-start` | session module, before `query()` starts | none |
   | 7  | `pre-tool`      | adapter callback                        | `options.hooks.PreToolUse` |
   | 12 | `post-tool`     | adapter callback                        | `options.hooks.PostToolUse` |
   | 15 | `stop`          | session module, in `finally` after the stream ends | none |

   `session-start`/`stop` are fired directly rather than via the SDK's
   `SessionStart`/`Stop` hooks so they fire exactly once, deterministically,
   even when the stream throws — and so their payloads (harness session id,
   injected clock) stay under harness control.

4. **Deny bridging.** A `pre-tool` denial (`FireResult.denied`) is translated
   to the SDK's `permissionDecision: "deny"` output with the sanitized harness
   reason; the tool never runs and the denial is recorded on the
   `SessionResult`. Non-deny hook errors are isolated (per ADR-0008) and
   surfaced as warnings, never thrown.

5. **Persistence boundary (post-review).** The per-session memory entry holds
   a sanitized, truncated summary (prompt/result capped at 200 chars, control
   chars stripped, 30-day `staleAfter` decay) and records denials and the
   result subtype. Cost/usage/turn metrics are returned to the caller but
   **not** persisted — those belong to the Week-2 telemetry module (ADR-0004).
   The write happens on the error path too, so failed runs leave a trace.

6. **Session identity.** The harness generates its own session id for the
   `session-start` payload (the SDK id is unknown until `system/init`); the
   SDK id, once seen, is used for `stop`, the memory entry
   (`session-<id>`), and the returned `SessionResult.sessionId`.

## Consequences

### Positive
- Session logic is fully unit-testable offline; the live SDK is exercised only
  in the manual E2E smoke.
- The harness compiles against zero SDK types — SDK upgrades break at the CLI
  cast, one file, not across the module.
- The hook mapping table makes steps 4/7/12/15 auditable against
  `docs/architecture.md`.

### Negative
- Structural types can drift from the real SDK silently (a renamed field would
  type-check but read `undefined` at runtime). Mitigated by the E2E smoke in
  the Week-1 checkpoint and by guarding every optional read.
- `session-start` fires with the harness id, `stop` with the SDK id — a
  consumer correlating the two must treat the memory entry as the join point.

## Known limitations (flagged by the H-1 review gate)

- **Week-2 redaction needs a result-rewrite surface.** `postToolCallback` is
  observe-only; data-flow step 13 ("SDK receives the scanned, redacted tool
  result") cannot be expressed through it. Week 2 must either use the SDK's
  `updatedToolOutput` hook output or rework this seam — do not assume drop-in.
  **(2026-08-25, ADR-0032: this note was right and was not acted on; the seam
  shipped reading a `tool_output` field the SDK never sends, blinding the
  post-tool data plane for seven weeks — issue #83. security-model R-4's later
  "no rewrite channel exists" statement contradicted this very paragraph.)**
  *(2026-09-08, ADR-0035: closed. The seam now uses `updatedToolOutput` on a
  successful call, exactly as this note called for; the redactor rewrites the
  model-facing copy in place, data-flow step 13 is expressible, and a
  wrong-shaped rewrite the SDK would otherwise drop with no signal is caught by
  an in-band verifier. A FAILED call still has no rewrite surface, which is the
  named residual R-22.)*
- **SDK hook-timeout semantics are unverified.** The deny path is fail-closed
  on the harness side (any pre-tool throw denies, including `fire()` itself
  failing), but whether the SDK fails open on a hook *timeout* is SDK-defined.
  Verify against the live SDK before relying on slow security hooks.

## Revisit if
- The SDK exposes a stable, versioned public type package worth depending on.
- Week 2's security layer needs richer tool metadata than the structural
  `SdkHookInput` carries.
- Multi-turn interactive sessions (v1.x) need `resume` — the adapter currently
  models one `run()` per session.
- The seam needs to carry an SDK option the harness does not pass today.
  **Added 2026-09-07 (issue #101):** `QueryOptions` passes `model`,
  `systemPrompt`, `maxTurns` and `hooks` and nothing else, while the locked SDK
  (0.3.201) also declares `abortController`, `maxBudgetUsd` and an alpha
  `taskBudget` on its `query()` options. Requirements H-7 and H-8 record the
  ceilings, cancellation and retry policy that would ride on them, and
  `src/session/sdk-types.test.ts` pins the seam at exactly those four keys, so
  landing H-7 means widening decision 2 from "the fields the harness reads" to
  the options it passes, and moving that pin in the same change. One more
  limit of decision 3 belongs here: `stop` fires in `finally`, which a signal
  death skips; the harness installs no signal handler, so a Ctrl-C ends the
  process without the stop hook or the turn-cost row (security-model R-21).

  **Added 2026-09-11 (issue #96, ADR-0036):** `QueryOptions` now mirrors nine SDK
  keys. The five new ones (`settingSources`, `strictMcpConfig`, `tools`, `skills`,
  `persistSession`) are the judge's isolation keys, passed only by `buildJudge`;
  the session still passes its four, and `systemPrompt` is not new. The exact-keys
  pin moved to nine in the same change; the session's own `settingSources` is
  issue #140's decision.

  **Added 2026-10-01 (issue #96 PR-B1, ADR-0037):** `QueryOptions` now mirrors
  ten SDK keys. `abortController` joined, passed by `buildJudge` on every judge
  request and aborted by the scanner's timer, so the judge call the harness
  gives up on is no longer merely abandoned; the session's primary query still
  passes its four and cannot be cancelled through the harness (H-7 stays
  deferred for the run). `SdkHookMatcher` gains the SDK's per-matcher `timeout`
  in seconds, set on the two tool matchers only when a judge is configured, to
  600 s. The exact-keys pin moved to ten and both new keys are mirror-pinned
  against the SDK's types (`src/session/sdk-types.test.ts`). The hook-timeout
  limitation above stands: the bundled CLI carries a 600 s literal whose reach
  over SDK callback hooks is unresolved keylessly, which is why the judge path
  sets the matcher timeout explicitly rather than inheriting it, and the CLI's
  fail-open on a hook timeout is recorded in ADR-0037 as a negative.

  **Added 22/10/2026 (issue #140, ADR-0040):** the session's primary query now
  passes six keys: `model`, `systemPrompt`, `maxTurns`, `hooks`, and the two
  isolation keys `settingSources` and `strictMcpConfig`, both built by
  `buildSessionIsolation` in `src/session/session.ts` (default `[]` and
  `true`). It still passes none of `tools`, `skills` or `persistSession`.
  `QueryOptions` mirrors the same ten keys and the exact-keys pin is
  unchanged, so the earlier "passes its four" sentences were true when written
  and are left as they were.

  **Added 29/10/2026 (issue #187, ADR-0041):** the primary query now passes
  eight keys: the six above plus `maxBudgetUsd` (default USD 1.00) and an
  `abortController` linked to `SessionConfig.signal`. `QueryOptions` mirrors
  eleven SDK keys and the exact-keys pin moved to eleven. `run` now installs a
  one-shot SIGINT handler, so the first Ctrl-C reaches decision 3's `finally`:
  the stop hook fires and the turn-cost row is written. A second Ctrl-C is
  still a signal death that skips whatever cleanup has not yet run. The sentences above that say the
  harness installs no signal handler were true when written and are left as
  they were.

  **Added 23/12/2026 (issue #260):** all three children pass `verbatimPrompts`,
  and the exact-keys pin moved to fifteen.
