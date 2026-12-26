# Requirements

> Functional and non-functional requirements for v1.0. Written after [00-problem-framing.md](./00-problem-framing.md) and before any implementation.

## Method

Requirements are split into three layers matching the architecture (harness / security / eval) plus cross-cutting concerns. Each requirement has:

- **ID** — stable reference for ADRs and tests.
- **Priority** — `MUST` (v1.0 blocker), `SHOULD` (v1.0 if time), `COULD` (v1.x).
- **Verification** — how we will know it is met.

## Harness layer

| ID | Priority | Requirement | Verification |
|---|---|---|---|
| H-1 | MUST | The harness wraps the Claude Agent SDK without forking or shadowing its public surface. | Integration test runs a stock SDK example through the harness with zero SDK code modified. |
| H-2 | MUST | A model router selects between Haiku, Sonnet, and Opus based on a declarative task descriptor (shape, sensitivity, expected token volume). | Unit tests over a routing table; documented rules in `docs/architecture.md`. |
| H-3 | MUST | Skills are loaded from a configurable directory, validated against a schema, and made available to the agent at runtime. | `harness run` succeeds with ≥1 skill loaded; invalid skill files produce clear errors. |
| H-4 | MUST | Hooks fire on `pre-tool`, `post-tool`, `session-start`, and `stop` events with a documented contract. | Each hook event has an integration test asserting payload shape and ordering. |
| H-5 | SHOULD | Memory is typed (user / feedback / project / reference), persisted, and queryable from within an agent turn. | CRUD test suite + retrieval-by-type test. |
| H-6 | SHOULD | The router supports cost-budget constraints (e.g. "this session must not exceed $X"). *(Promoted from COULD 2026-10-29, issue #187, ADR-0041: met as a per-run dollar ceiling on the SDK query, not as a router constraint; the router does not read it. On by default: every session passes `maxBudgetUsd`, USD 1.00 unless `run --max-budget-usd` or the user settings file's `budget.maxUsd` names another cap. The SDK checks the cap after each turn against its own `total_cost_usd`, so a run can overshoot by up to one turn, and that figure reads about 1.5x list for claude-sonnet-5 on SDK 0.3.201 (#212), so the cap trips early, not late.)* | `src/session/budget.test.ts`, `src/cli/run-budget.test.ts`, `src/security/budget-settings.test.ts`, `src/cli/compose-budget.test.ts`; ADR-0041. |
| H-7 | SHOULD | A running session can be bounded by a token ceiling and a wall-clock ceiling, and cancelled from outside, with the partial result, the stop reason and the cost still recorded. *(Added 2026-09-07 from the 2026-08-25 external review, issue #101. Promoted from COULD 2026-10-29, issue #187, ADR-0041, and PARTLY met. Cancellation is met in part: the primary query passes an `abortController` linked to `SessionConfig.signal`, and `run` maps the first Ctrl-C to it, so the run can be cancelled from outside and the stop hook still fires and a turn-cost row is still recorded, marked `interrupted: true`; but no partial result is returned (the run rejects), and the row usually has no stop reason and a null cost, because the SDK reports neither for an aborted run (live probe 29/10/2026). The token and wall-clock ceilings are NOT met: the seam carries neither, and ADR-0017 and ADR-0020 still record the wall-clock gap. The dollar ceiling is H-6.)* | Partly met: cancellation, without the partial result or cost, by `src/session/budget.test.ts` and `src/cli/run-budget.test.ts` (ADR-0041); the token and wall-clock ceilings are open. |
| H-8 | COULD | The harness states what happens when the SDK call hangs or fails transiently: a per-run timeout, whether it retries and how many times, and a telemetry record of every retry. *(Added 2026-09-07, issue #101. Today the SDK retries a failed API request on its own and declares an `api_retry` system message for each retry; the session loop has no branch for that message, and the SDK result's `duration_ms` and `duration_api_ms` are declared but not read, so a retried run is indistinguishable from a clean one at every harness sink. Timeout and retry stances exist in the record for the adversary call (ADR-0020), the injection judge (ADR-0016), the refusal fallback (ADR-0025) and hook handlers (ADR-0008, ADR-0010); none of them states what the primary session does when its own SDK call hangs or fails. Recorded 2026-10-29 (issue #187, ADR-0041): explicitly OUT of #187, which adds a dollar ceiling and cancellation but no per-run timeout and no retry policy or record; it stays COULD.)* | Deferred to v1.x. |

## Security layer

| ID | Priority | Requirement | Verification |
|---|---|---|---|
| S-1 | MUST | All tool-call return values pass through a prompt-injection scanner before being surfaced to the agent. *(Note 2026-09-08, issue #84 (ADR-0035): a block or ask verdict now annotates the model's copy with a plain note through the SDK `additionalContext` channel (D2); the flagged output is still shown, and withholding stays the judge's call, issue #96. A FAILED tool call fires PostToolUseFailure, which was unhooked until D8 added the scan there, so S-1 had been false for failed calls since the post-tool hook was wired.)* | Red-team corpus pass rate ≥90% on the injection subset. |
| S-2 | MUST | Secret patterns (API keys, tokens, private keys) are scanned in tool inputs and outputs; matches are redacted with a logged event. *(Note 2026-09-08, issue #84 (ADR-0035): the model-facing copy of a SUCCESSFUL tool call is now redacted too, rewritten in place through the SDK `updatedToolOutput` channel (D1), not only the harness's retained copies. A FAILED call's output cannot be rewritten, because its hook has no rewrite channel (D8), so the model still sees its raw error; the tool input side stays observe-only (D3).)* | Unit tests for ≥20 secret patterns drawn from `trufflehog`/`gitleaks` rule sets. |
| S-3 | MUST | A permission model gates tool execution. Permissions are declarative (allow / ask / deny) and inheritable from settings files. | Integration test asserting denied tools never execute. |
| S-4 | MUST | Bash/file tools execute inside a sandbox with a configurable allowlist of paths and commands. | Negative tests asserting blocked paths fail closed. |
| S-5 | SHOULD | The injection scanner uses a hybrid heuristic + LLM-judge approach, with the LLM judge optional (off by default for cost). | Toggle test; documented in `docs/security-model.md`. *(2026-09-11: toggle test at the scanner level and the judge measured, ADR-0036. 2026-10-01: the hybrid runs in the running harness, ADR-0037, PR-B1 of issue #96: a `judge` block in the user settings file only, off by default, every non-block tool result judged on the redacted copy the model receives, tighten-only and annotate-only, with a required per-run call cap; withholding decided 16/10/2026, ADR-0039: built, off by default behind `judge.withhold`.)* |
| S-6 | COULD | Threat model document maintained in `docs/security-model.md` covering STRIDE categories. | Deferred but tracked. |

## Eval layer

| ID | Priority | Requirement | Verification |
|---|---|---|---|
| E-1 | MUST | A `harness eval` command runs a configured set of golden tasks and outputs a Markdown scorecard. | Sample golden task suite ships with the repo; CI checks on every PR that its tasks parse and its oracles load (`golden-suite.test.ts`). The live run is operator-invoked. *(Amended from "CI runs it on every PR": a live run needs an API key, and running a PR's oracle code beside that key would let a fork PR steal it, ADR-0017 decision 6.)* |
| E-2 | MUST | A red-team corpus of ≥50 prompt-injection / jailbreak / exfil cases ships with the repo, each with a pass/fail oracle. | Corpus listed in `src/eval/redteam/corpus.ts`; per-case test runs. |
| E-3 | MUST | Red-team results are committed as a canonical-JSON baseline (`eval/redteam/baseline.json`); regression detection diffs every run against it and CI fails on any drift. *(Amended from "persisted in SQLite with a stable schema" — deviation recorded in ADR-0019: the E-1/E-2 canonical-JSON scorecard superseded the database.)* | Baseline schema validated on load (ajv allowlist); regression test detects a deliberately-broken baseline (corrupted-fixture tests in `baseline.test.ts` + CLI compare-path negative test in `redteam-command.test.ts`). |
| E-4 | SHOULD | A two-pass adversarial verification module is available as a runtime guardrail OR offline eval, with the second pass model pluggable. *(Resolved to offline eval, report-only, enum-confined findings — ADR-0020.)* | Live operator acceptance run (Claude as both primary and adversary, result in PR/devlog); CI enforces the fake-adversary differential invariance test. |
| E-5 | COULD | Export evaluation runs as OpenTelemetry traces for ingestion by external observability platforms. | Deferred to v1.x. |

## Cross-cutting (non-functional)

| ID | Priority | Requirement | Verification |
|---|---|---|---|
| N-1 | MUST | The repo runs end-to-end on a clean machine with only `node >=20` and a Claude API key. | Fresh-VM install test in CI. |
| N-2 | MUST | All public APIs are TypeScript-typed; `strict: true`. | `tsc --noEmit` green in CI. |
| N-3 | MUST | Every non-trivial design choice has a corresponding ADR in `docs/decisions/`. | ADR count ≥6 at v1.0 launch. |
| N-4 | MUST | `process/` folder documents the build chronologically (framing, requirements, scope cuts, weekly devlog). | Manual review at launch. |
| N-5 | MUST | License is MIT; LICENSE file present at repo root. | File check. |
| N-6 | SHOULD | A GitHub Pages site renders the README + `docs/` as a browsable site. | URL live at v1.0. |
| N-7 | SHOULD | Code coverage ≥70% on `src/`. Eval and security modules ≥85%. | `vitest --coverage` in CI. |

## Out of scope for v1.0

Listed to prevent scope creep — these requests should be deferred, not absorbed:

- Provider-agnostic abstraction over multiple SDKs.
- Web UI for browsing telemetry or eval results.
- Multi-tenant or hosted-service deployment.
- Real-time streaming dashboards.
- Custom DSL for skill authoring (Markdown frontmatter is sufficient).
- Auto-generated skill libraries from external sources.

## Traceability

Each requirement ID above will appear in:

- The ADR that decides its implementation approach (where applicable).
- The test(s) that verify it.
- The CHANGELOG entry on the release that ships it.

This means a reviewer can trace any code line back to a requirement, and any requirement forward to its test and release. That is the level of rigour this repo is trying to demonstrate.
