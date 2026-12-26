# ADR-0024: Router model tiers, and what happens when new models ship

- **Status:** Accepted
- **Date:** 2026-07-27
- **Requirements:** The tier decision PR #10 explicitly deferred ("new-tier additions (Sonnet 5 / Fable) deliberately out of scope, that's a semantics change deserving its own ADR-level decision"), plus the drift that accumulated while it stayed deferred
- **Relates to:** [ADR-0007](./0007-task-descriptor-schema.md) (owns the `Model` union and the default table; amended by this ADR), [ADR-0023](./0023-public-api-surface.md) (put `Model` in the locked public surface, which is what makes this timing-sensitive), [ADR-0010](./0010-sdk-session-adapter.md) (the seam where a model ID stops being a label and becomes an API argument)

## Context

The router's `Model` union had drifted a full generation: `claude-haiku-4-5 | claude-sonnet-4-6 | claude-opus-4-8`, pinned while Opus 5, Sonnet 5, and Fable 5 all shipped. Every one of those IDs is still served, so nothing was broken. The problem was that the decision about *what to do next* had never been made, so each new model release re-opened the same unanswered question.

Three facts shape the decision.

**The strings are load-bearing.** `src/session/session.ts` passes `modelChoice.model` straight to the SDK as `options.model`. A `Model` member is not a tier label, it is an API argument. A member that is wrong, retired, or unavailable to the caller's organisation is a runtime failure, not a documentation nit.

**The window is closing.** ADR-0023 pulled `Model` into the locked public surface via the root barrel and the `exports` map. Nothing is on npm yet, so changing the union is free exactly once more. Adding a union member is additive for consumers who *produce* a `Model` (writing a custom rule) but breaking for consumers who *consume* one exhaustively, and renaming a member is breaking for both.

**The recurring question needs an answer, not a re-litigation.** PR #10 drew the right line (mechanical refresh versus semantics change) in a PR body, where it is invisible six months later. This ADR promotes that line to a policy.

## Decisions

**1. The union names four models; the default table selects three of them.**

```ts
type Model =
  | 'claude-haiku-4-5'
  | 'claude-sonnet-5'
  | 'claude-opus-5'
  | 'claude-fable-5';
```

The default table keeps the shape ADR-0007 set, refreshed to the current generation: `sensitivity: 'high'`, `shape: 'research'`, and the implicit fallthrough go to `claude-opus-5`; small review and small build go to `claude-sonnet-5`; `shape: 'lookup'` stays on `claude-haiku-4-5`. The rule IDs, thresholds, and `reason` strings are unchanged, because the `reason` strings were written at tier level (`'sensitivity=high → opus'`) rather than pinned to a version.

**`claude-fable-5` is nameable but never defaulted.** It is in the union so a consumer can target it from a custom table without waiting on a release of this package. No shipped rule selects it, for three reasons that are properties of the model rather than preferences. All three were read from the vendor's model and migration documentation on **2026-07-27**, and all four union members were confirmed served on that date (`GET /v1/models/{id}` returned 200 for each). Per the sourcing rule below, treat these as dated facts, not standing ones:

- **Cost.** Fable is $10/$50 per MTok against Opus 5 at $5/$25. Three of the six default rules (high sensitivity, research, fallthrough) resolve to the top tier, so defaulting them to Fable roughly doubles baseline spend for a harness whose stated purpose includes routing work to the cheapest model that can do it.
- **Availability.** Fable requires 30-day data retention and is not available under zero data retention. An organisation configured for ZDR receives `400 invalid_request_error` on *every* Fable request. A default that hard-fails an entire class of consumer is not a default.
- **Unhandled response shape.** Fable can return `stop_reason: "refusal"` from its safety classifiers. `src/session/session.ts` does not currently branch on that, so a refusal would surface as an empty or partial result rather than a handled outcome. Shipping Fable as a default before that seam exists would be shipping a known gap into the happy path.
  > **Amendment 2026-07-28 ([ADR-0025](./0025-refusal-handling.md)):** this ground no longer holds. The session layer surfaces a refusal on `SessionResult.refusal` / `stopReason`, for every model. The paragraph above is kept as the record of why Fable was not defaulted on 2026-07-27; the cost and availability grounds are unaffected and are sufficient on their own.

Naming it without defaulting to it separates "the harness knows this model exists" from "the harness will spend your money on it". The split is enforced by tests, not just by this prose: `route.test.ts` asserts that no `DEFAULT_ROUTING_TABLE` rule and not `FALLTHROUGH_MODEL` selects Fable, and that a custom rule can.

**Scope of "cannot get there by accident".** The union is a compile-time constraint. `route()` copies `rule.model` through without a runtime membership check, and the session layer passes it verbatim to the SDK, so a JavaScript consumer or a `as Model` cast can put any string on the wire. The guarantee is over the shipped defaults and over type-checked consumers, which is what the tests pin. It is not a runtime allowlist and is not claimed as one. *(12/10/2026, issue #123: `TASK_SHAPES`, `TASK_SENSITIVITIES` and `DEFAULT_ROUTING_TABLE` are now `Object.freeze`d at runtime, each table rule included, so assigning `DEFAULT_ROUTING_TABLE[0].model` or pushing onto either array throws in strict mode instead of silently re-routing. This is hardening of the shipped defaults only: the closed union is still a compile-time constraint, a custom table can still name any string, and none of this is a runtime allowlist.)*

**2. The union stays closed.**

No `(string & {})` escape hatch. A closed union means every refresh is a compiler-enforced event: the `SessionResult`-typed fixtures in `src/cli/init-templates.test.ts` and `src/eval/golden/runner.test.ts` fail to compile when a member is renamed, which is exactly the blast-radius guard ADR-0021's review pass deliberately introduced. The cost is that each refresh is a semver-relevant change to a published type, which is a cost worth paying for a harness whose value proposition is that its failure modes are loud.

Note that the telemetry and eval layers deliberately type their model fields as plain `string` (`adversaryModelId`, `ScorecardMeta.models`, the telemetry event payload). They record what ran; they do not constrain what may run. That decoupling is intentional and is not changed here.

**3. Model refresh is classified, and the classification decides the process.**

| Class | What it is | Process |
|---|---|---|
| **A, mechanical** | Same tier, newer version (for example Opus 5 to a later Opus) | Swap the literal in `types.ts`, `table.ts`, and the pinned tests. No ADR. **After v1.0 this is a major bump**, not a footnote: renaming a union member breaks consumers who produce that literal *and* consumers who switch on it exhaustively. Pre-1.0 it is a minor. Budget for this at vendor cadence; it is the standing cost of decision 2. |
| **B, semantic** | Adding or removing a tier, or retargeting a rule to a different tier | Requires an ADR. It changes what the harness means by a tier, not just which build serves it. |

Either class, three sourcing rules:

- Read the current IDs from the live model list or the vendor migration guide at the time of the change. Never from memory, and never from this file, which is a record of what was true on its date.
- Use the exact published alias. **Never append a date suffix** to an alias.
- A union member must be a currently-served model. Retired IDs come out under Class B.

## Consequences

- The default routing profile is current-generation with no change in cost posture: the tier each rule targets is identical to what ADR-0007 specified, so a consumer's spend shape is unchanged apart from the vendor's own pricing.
- Consumers can opt into Fable in one line of a custom table, and cannot get there by accident.
- The v0.1.0 publish freezes a union that is current rather than a generation behind, which was the point of doing this before the release tag.
- Anyone who does route to Fable inherits the refusal, retention, and cost properties listed above. That is a documented consequence of an explicit opt-in, not a silent one.
- ADR-0007 remains the owner of the descriptor schema and the routing-table structure. This ADR supersedes only its `Model` union and the model column of its default-table listing.

## Alternatives considered

1. **Tier slugs with late resolution.** Route to `'haiku' | 'sonnet' | 'opus' | 'fable'` and resolve a slug to a concrete model ID at one point, the ADR-0010 session seam. This is the design that makes Class A churn vanish: a vendor version bump touches one resolution map instead of the public union, the pinned tests, and a major version. The pull is real, and the `reason` strings are already written at tier level (`'sensitivity=high → opus'`), so the vocabulary half-exists.

   Rejected for v1 on three grounds. It moves a routing concern into the session adapter, whose job under ADR-0010 is SDK translation, and the router's whole claim is that a routing decision is a pure function of `(descriptor, table)` with no hidden lookup. It makes `ModelChoice.model` a slug rather than the thing that actually went on the wire, which degrades the telemetry record that ADR-0011 exists to keep honest, and the debugging question is almost always "which model actually ran", not "which tier did we mean". And it adds a second place where a model can be wrong: the slug can be right while the resolution map is stale, which is a quieter failure than the one it prevents.

   Revisit this if Class A refreshes actually become frequent enough to hurt, which is a measurable trigger rather than a taste judgement. Recording it here so the next person who asks "why isn't this a tier enum?" gets an answer instead of re-opening the question.

2. **Leave Fable out of the union entirely.** Rejected because the union gates nothing at runtime. A consumer wanting Fable would write `model: 'claude-fable-5' as Model`, the cast reaches the SDK identically, and the package has bought nominal friction rather than prevention while pushing an unsound cast into consumer code. Naming it and refusing to default to it is the honest version of the same posture.

3. **An open union (`Model | (string & {})`).** Rejected as decision 2. It would keep autocomplete while making every refresh silent, which is the exact failure this ADR was written in response to.

## Revisit if

- ~~**`stop_reason: "refusal"` gets handled in the session layer.**~~ That removes the third objection to defaulting high-sensitivity work to Fable, at which point the cost and retention trade-offs can be weighed on their own. **Discharged 2026-07-28 by [ADR-0025](./0025-refusal-handling.md)**: the session layer now surfaces a refusal as a distinguishable outcome for every model. The third objection in decision 1 is spent; the cost and availability objections stand unchanged, so the nameable-not-defaulted split holds on those two grounds alone.
- **A tier is retired upstream.** Removal is Class B and forces a decision about what the vacated rules target.
- **A real consumer needs a model the closed union does not name.** The cheap fix is adding the member; reopening the closed-union decision should require the additive fix having actually failed them.
- **The tier count stops matching the routing thesis.** The three defaulted tiers exist because they map onto cheap-lookup, routine-work, and hard-reasoning. If the vendor's line-up stops supporting that split, the table needs rethinking rather than renumbering.

## Amendment (2026-11-12, issue #242): Class A refresh to Haiku 5.5, Sonnet 5.5, Opus 5.5 and Fable 5.2

This is the first refresh run under decision 3. All four swaps are Class A (same tier, newer version), so the body above is unchanged and stays the record of its date. What changed in code:

```ts
type Model =
  | 'claude-haiku-5-5'
  | 'claude-sonnet-5-5'
  | 'claude-opus-5-5'
  | 'claude-fable-5-2';
```

Each default rule and `FALLTHROUGH_MODEL` targets the same tier as before, at its new id. The rule ids, thresholds and `reason` strings are unchanged. The four previous ids (`claude-haiku-4-5`, `claude-sonnet-5`, `claude-opus-5`, `claude-fable-5`) are no longer union members.

**Sourcing (decision 3's rules).** The ids and prices were read from the vendor's pages on 2026-11-12, not from memory or from the issue:

- Ids, from the "Claude API ID" row of <https://platform.claude.com/docs/en/about-claude/models/overview>: `claude-fable-5-2`, `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`.
- Prices, from the "Model pricing" table of <https://platform.claude.com/docs/en/about-claude/pricing>, in USD per MTok:

| Model | Input | Output | 5m cache write | 1h cache write | Cache hit |
|---|---|---|---|---|---|
| Claude Fable 5.2 | $8 | $40 | $10 | $16 | $0.20 |
| Claude Opus 5.5 | $4 | $20 | $5 | $8 | $0.20 |
| Claude Sonnet 5.5 | $2 | $10 | $2.50 | $4 | $0.10 |
| Claude Haiku 5.5, prompts up to 100,000 tokens | $0.10 | $0.50 | $0.125 | $0.20 | $0.01 |
| Claude Haiku 5.5, prompts over 100,000 tokens | $0.50 | $2.50 | $0.625 | $1 | $0.05 |

`PRICE_TABLE` (`src/internal/pricing.ts`) carries the input, output, 5-minute cache write and cache hit figures, and since 23/12/2026 (#227) the 1-hour cache write. The cache hit is not a fixed fraction of input any more: the same page gives 0.025x for Fable 5.2 and 0.05x for Opus 5.5 and Sonnet 5.5, against 0.1x for every other row in `PRICE_TABLE`, Haiku 5.5 included, so each rate is the page's own figure rather than a derived one. The rows for the four previous ids were re-read on the same day and are unchanged.

**Not confirmed by this change: that each id is served.** Decision 1 recorded `GET /v1/models/{id}` returning 200 for every member. That call needs an API key, and this change was made without one. The ids above are the vendor's published ones; the served check is the keyed `run` per default id that issue #242 lists, and it had not been run when this amendment was written. Also not confirmed: that SDK 0.3.312 accepts each new id, and how its `total_cost_usd`, the figure the dollar cap checks, prices them. Both are that keyed run's job, so the cap's accuracy on the three new default ids is unmeasured until it happens.

**Keyed run, 2026-11-12 10:36 local time (observed, after the paragraph above was written).** One `run` per default route on this branch, SDK 0.3.312, prompt "Reply with the single word ok.", `--max-budget-usd 0.50`, isolated `--db`. Each exited 0 and answered "ok":

| Route | Model reported | Harness-priced `cost=` | SDK `sdk-cost=` |
|---|---|---|---|
| `shape-lookup` | `claude-haiku-5-5` | $0.0019 | $0.0019 |
| `shape-build-small` | `claude-sonnet-5-5` | $0.0372 | $0.0372 |
| `shape-research` | `claude-opus-5-5` | $0.0744 | $0.0744 |

So the three default ids are served and accepted by SDK 0.3.312, and its `total_cost_usd` equals the harness's list price on these runs: no budget line printed. Scope: one short single-turn run each. Neither the Haiku 5.5 long-context step nor `claude-fable-5-2` (not on a default route) was exercised; Fable was measured separately (below).

**Fable is still nameable and still never defaulted**, on the two grounds that survived the 2026-07-28 amendment, restated against the 5.2 figures:

- **Cost.** Fable 5.2 is $8/$40 per MTok against Opus 5.5 at $4/$20: twice the input, output and cache-write price, and the same $0.20 per MTok cache-hit price. Three of the default rules' targets (high sensitivity, research, fallthrough) resolve to the top tier, so defaulting them to Fable would still roughly double that spend, by less on a cache-heavy run.
- **Availability.** The Fable 5.2 model page (<https://platform.claude.com/docs/en/models/fable-5-2/overview>, read 2026-11-12) says: "Claude Fable 5.2 requires 30-day data retention and isn't available under zero data retention unless expressly authorized by Anthropic." Decision 1's 2026-07-27 paraphrase of the vendor's Fable 5 documentation has no such qualifier: an organisation with that express authorisation is not hard-failed. Without it the ground holds as before. This amendment did not re-read what status code a ZDR organisation receives.

The guard tests in `src/router/route.test.ts` now name `claude-fable-5-2`, and two more were added: one pins `MODELS` to exactly the four ids above, and one asserts that every shipped default and the fallthrough is a member of `MODELS` that is not a Fable id.

**Previous ids keep their price rows.** The rows are for a live run, not for stored telemetry. `priceModelUsage` prices a run when it ends, from the SDK's `modelUsage`, and a run can still name a previous id: a custom table built with a cast, or an untyped JavaScript consumer. Without the row that run would be unpriced. Stored telemetry does not depend on them, because `telemetry cost` reads the figure already on each row and never re-prices it. The `claude-sonnet-5` row is also the one the judge pin checks. `RETIRED_ROUTER_MODELS` (`src/internal/pricing.ts`) lists the four, and `src/cli/pricing-coverage.test.ts` allows a row only for a member of `MODELS`, `CLI_SIDE_CALL_MODELS` or that list, and keeps the three lists disjoint. "Retired" here means retired from this router's union. It is not a claim about the vendor's lifecycle: all four still appear on the pricing page. `CLI_SIDE_CALL_MODELS` is empty, because Haiku 5.5 is now a router model.

**The judge did not move, so it is no longer tied to the router table.** `JUDGE_MODEL` stays `claude-sonnet-5`, because moving it means re-measuring it ([ADR-0036](./0036-s5-judge-implemented-and-measured.md) D8). The consequences for `--judge-model` and the S-18 pin are recorded in ADR-0036's amendment of the same date.

**Fable 5.2, measured (#243, SDK 0.3.312).** This replaces a binary reading that the cap would stop a Fable run early; the runs refuted it.

- **Cost figure.** On 12/11/2026 the SDK priced Fable 5.2 at 0.50-0.57x list, with `costBasis: "unknown"`. On 23/12/2026 the same CLI priced it at list, with `costBasis: "list"`. The second time the CLI had stored a price list from the server with Fable 5.2 in it. By a reading of the binary, that list is what it uses for a model it has no built-in price for; without it, the runs were charged at Opus 5.5's rates. The cap then stops at about 1.75 to 2 times its value. The budget gap line (ADR-0043) prints when the two figures differ by more than 5%.
- **Id.** `modelUsage` reports `claude-fable-5-2`.
- **Thinking.** One keyed run (23/12/2026) thought, had a Read result redacted, and carried on. The thinking from before the redaction was sent back (the cached token counts match), and the API reported no failed or dropped block (`input_transformations: []`) on any reply. So the redaction dropped no thinking.
- **Effort.** The CLI sent `high` with adaptive thinking on every Fable request of 23/12/2026.
- **Budget and time.** The three golden tasks passed on Fable 5.2 for $0.12 in total at list, under the $1.00 cap (12/11/2026). No harness timeout applies to the main agent's turn.

**A consequence of `lookup` moving to Haiku 5.5.** That row is the only one with a long-context step, and a run whose cumulative prompt is over 100,000 tokens is left unpriced by design (ADR-0043, amended for #219). On such a run there is no harness figure to compare the SDK's against. `run` now prints one stderr line saying the cost could not be cross-checked and the cap relies on the SDK's figure alone, and prints the same line for any other unpriced run. The cap itself is unchanged.

Routing thresholds and rule targets are out of scope (issue #98).
