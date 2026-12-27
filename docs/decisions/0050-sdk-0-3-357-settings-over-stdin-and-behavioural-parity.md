# ADR-0050: on the SDK 0.3.357 bump, send the isolation settings over stdin, and check the CLI by running it

- **Status:** Proposed (the owner's items are listed at the end)
- **Date:** 2026-12-24
- **Requirements:** security-model R-9, R-24, R-26, R-27, R-29.
- **Amends:** ADR-0044 (D2, D3: binary needles are unquoted text, and REPL's is its own prompt text), ADR-0045 (D6: the count of tool definitions in the binary is gone; a pinned SDK version and a live check replace it), ADR-0046 (the bundled-name count and the frontmatter regex check are replaced by running the CLI). **Relates to:** ADR-0033 (the parity gate), ADR-0040 (settings isolation), ADR-0043 (the price table), ADR-0047 (the tools list).

## Context

The SDK moves from 0.3.312 (CLI 2.1.312) to 0.3.357 (CLI 2.1.357). Typecheck was clean. Eleven parity checks failed, and a twelfth did not show as a failure: `agent-definitions.sdk-parity.test.ts` crashed its test worker, which the runner reports as an unhandled error beside the count.

**Most failures have one cause.** The 0.3.312 binary carried its JavaScript as readable text, and many checks matched pieces of it. The 0.3.357 binary carries bytecode and one packed run of strings with no quotes and no separators (searched on the darwin-arm64 and linux-x64 builds, with the same counts for every needle used here). A quoted needle, or a line of code, can no longer match. So those checks could not say whether the surface had changed, and each question was asked again another way.

**What did change on the tool surface:**

| Change | Ruling |
|---|---|
| `ProposeGoal` is named `SetGoal` at run time; the declared type is still `ProposeGoalInput` | Refused. It installs a stop check that keeps the session going until an evaluator agrees, and a headless run does not need it. The old name stays refused by default. |
| `ClaudeDesign` and `SendFeedback` left `sdk-tools.d.ts` but are still in `BUILTIN_TOOL_NAMES` | Rulings unchanged: refused |
| `FileReadOutput` lost `file_unchanged` and `seeded`; new output literals on five fields | The table in `rewrite-leaves.ts` is re-derived |

Bash gained an `allowed_domains` field, which asks for network access for one call. Under `--os-sandbox` the CLI refuses such a call before the command runs, because the harness sets `strictAllowlist: true` (`src/session/os-sandbox.ts`, pinned by its test). This was checked with no setting source, and with the `user` source in five permission modes. Whether auto mode's classifier changes that was not tested, since the mock cannot reach it.

No tool is newly allowed. A plain headless session is offered the same 22 tools and 5 agents by both CLIs.

**The SDK now warns about how settings are sent.** The harness passes its isolation settings inline and supplies its own `spawnClaudeCodeProcess`. In that combination 0.3.357 prints `CLAUDE_SDK_SETTINGS_ARGV_DEPRECATED` unless `settingsDelivery` is set.

## Decision

**D1. `settingsDelivery: 'initialize'` wherever the harness starts the SDK:** the session, the judge, the eval adversary and the review-catch reviewer. The settings then travel over stdin in the first message and are no longer on the command line. A call-site test fails if one of the four drops it. Observed with the keyless loopback mock:

| Question | Result, in all four |
|---|---|
| Do the settings arrive? | On stdin, with all nine environment names, and not on the command line |
| What if they are lost on the way? (the probe removes them) | The CLI exits 1 and no request is sent: it fails closed |
| Do they still beat the operator's global config? | Yes for the judge, adversary and reviewer, on both channels, with a control where the global value wins when the harness sends none. `run` refuses such a config before it starts a child |

**D2. The harness hooks still refuse.** The judge, adversary and reviewer were each asked by the mock to read a file outside their folder, with Read switched on for the two that normally have no tools. Each was refused by its own hook, on both versions. With the hook taken out, each read went through, so the test can tell the difference.

**D3. Ask the CLI instead of reading it.** `cli-init.sdk-parity.test.ts` starts the installed CLI alone, with a made-up key, an unreachable endpoint and an empty home. It takes under a second. It checks that:
- every tool a plain session offers has a ruling, and every agent is bundled or planted by the test;
- the `tools` list still limits what is offered (ADR-0047), with a control;
- the CLI and the agent scan read the same frontmatter in eight files, the cases the scan's safety rests on: first `---` closes, text after the fence, exact key case, byte-order mark, CRLF.

For this bump only, the full corpus of ADR-0046 was also run through both CLIs, with the guarded keys renamed to `model` so the CLI reports what it read. Of 2,438 files both loaded the same 2,277 and reported the same value for each. In 1,747 the key was read, and there was no file where the CLI read a key the scan's corpus does not expect.

**D4. The SDK version is pinned in the parity test.** Text search can no longer show a new tool behind a feature flag. So `REVIEWED_SDK_VERSION` must equal the installed version, and any bump fails until someone repeats this review. The definition counts are pinned at 0, so a build that ships readable code again fails and gets a real count back.

**D5. Needles are whole names, not fragments.** `CLAUDE_CODE_REPL` was REPL's evidence. At 0.3.357 it still matches, but only as the front of `CLAUDE_CODE_REPLY_GATE_POLICY`: the variable itself is gone. REPL is now held by a sentence of its own prompt, and it stays denied. Every environment name the harness forces, keeps or strips is checked with a rule that a longer name cannot satisfy.

**D6. A pre-tool hook that throws blocks the call.** The SDK's default reports the failure and lets the tool run. An error planted at the start of the session's pre-tool callback showed it: the Read ran. All four children now set `onFailure: 'block'`, new in 0.3.357, and the same planted error blocks the Read. The call-site test fails if one of them drops it.

## What the re-run probes showed

59 scenarios of `scripts/mock-cli-probe.mjs` were run once on both versions, three of them for the macOS sandbox (ADR-0048), and 56 matched in exit code and in what reached the model. The settings-change scenarios were run twice more on the new version, with the same results. No planted hook ran in any of them.

- `hot-cp-userdir`, `hot-endpoint-move` and `hot-nosource-userdir` went from exit 2 (the harness stopped the run after a settings file changed) to exit 0. The 2.1.357 CLI refuses the shell write to its config directory itself, so the file never changes. The harness stop is still exercised by `hot-cp-userdir-bypass`, which exits 2 on both. *Amended 26/12/2026: the `hot-*` scenarios that copy into that directory now do it from a script (`./hot.sh`), which the CLI does not refuse, so all of them reach the harness stop again and exit 2.*
- **Scheduled jobs.** The CLI now reads `.claude/scheduled_tasks.json` only when `project` is a setting source; 2.1.312 read it with none. The harness passes no sources by default, so there are two layers now. The switch still matters to an operator who adds sources. `cron-plant` shows no job on either setting of the switch here, so its zero is not evidence about the switch.
- **Workflow and REPL (the bump check ADR-0040 asks for).** Called on each CLI alone, with no grant, Workflow is refused for want of approval; with `--allowedTools Workflow` it starts. REPL is answered "No such tool available" with and without a grant. Both versions are the same. What REPL's own check would answer if it were switched on was not seen.
- **Prices.** For one fixed usage, the CLI's figure equals `PRICE_TABLE` for all ten models. 2.1.312 did not know Fable 5.2, Opus 5.6 or Sonnet 5.6: it put Fable 5.2 at about half its price, so a dollar cap on a Fable run tripped late. It also gave those three a 200,000-token window; 2.1.357 gives 1,000,000.

- **Keyed smokes (24/12/2026, real model).** `smoke-rewrite-channel.mjs` passed. `smoke-judge-session.mjs` passed on every leg that gives a verdict; `failure-stdout` recorded nothing, because no failed Bash call reached the hook. Two legs first read UNCHECKED: the SDK now writes `--max-turns=1` and `--model=<m>`, and the script looked for a space. It takes both forms now.

## Consequences

- An SDK bump now always fails at least two checks (this version pin and the hook fixture's), even when nothing else changed. That is the intent.
- The packed strings show that a name exists, never what the code does with it. Two readings from 2.1.312 can no longer be repeated from the binary: that `DISABLE_TELEMETRY` only turns telemetry off, and the list of words that count as true for `CLAUDE_CODE_SIMPLE`. The second was checked by running both CLIs with a hook: `0`, empty and unset keep hooks on, `1` and `true` turn them off. At run time, a CLI that never calls the hook canary is stopped (R-30).
- A tool or agent behind a feature flag is not seen by D3. The default deny refuses it, and the run-time init check reports it.
- The parity suite now runs the vendor's binary. It gets its own environment, with no login and no reachable endpoint.

## Open, for the owner

1. New options left at their defaults: `mcpServersDelivery` and `askWhenAutoModeCannotCheck`.

## Revisit if

- The SDK version changes: redo the tool and agent rulings, the four-target settings and hook checks, the probe scenarios and the price comparison, then move `REVIEWED_SDK_VERSION`.
- `settingsDelivery` changes its default or `'initialize'` stops failing closed.
- The binary carries readable code again: the counts pinned at 0 fail, and the source checks of ADR-0044 to ADR-0046 can come back.
