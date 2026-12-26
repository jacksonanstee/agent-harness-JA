# ADR-0013: Secret scanner — pattern set, redaction, and leak-safe findings

- **Status:** Accepted
- **Date:** 2026-07-06
- **Requirements:** S-2 (MUST)
- **Relates to:** ADR-0011 (telemetry retention finding), ADR-0012 (S-1 observe-only precedent)

## Context

S-2 requires: "Secret patterns (API keys, tokens, private keys) are scanned in
tool inputs and outputs; matches are redacted with a logged event," verified by
"≥20 secret patterns drawn from trufflehog/gitleaks." architecture.md commits
`redact(text): { redacted, findings: SecretFinding[] }` and the `[REDACTED:<id>]`
format. This deliverable also closes ADR-0011's retention finding: tool output
reaches the (indefinitely-retained) telemetry store, so secrets must be redacted
before they get there.

## Decisions

1. **Module `src/security/secrets/`** mirrors the S-1 injection module:
   `createSecretRedactor(opts)` factory + module-level `redact()`, injectable
   `DEFAULT_SECRET_RULES`, per-rule `safeMatch`-style isolation, ReDoS-bounded
   patterns + guard test.
2. **25 rules (≥20 distinct testable)** derived from gitleaks/trufflehog:
   structural high-precision tokens (AWS key id, GitHub PAT/fine-grained/OAuth/
   app, GitLab, Slack token+webhook, Stripe live/test, Google, GCP SA, OpenAI
   project+legacy, Anthropic, npm, PyPI, SendGrid, Mailgun, JWT, PEM private-key
   block, basic-auth-in-URL) plus 3 **entropy-gated heuristic**
   rules (AWS secret key, Twilio SK+hex, generic keyword-anchored assignment).
3. **No bare generic-entropy rule.** gitleaks' unanchored `generic-api-key`
   over-matches code-heavy tool output; the keyword-anchored
   `generic-keyword-secret` (with the entropy gate) covers the realistic case.
   Deferred with this note.
4. **Entropy gate.** Heuristic rules fire only when the matched token's Shannon
   entropy ≥ threshold (bits/char), gating on the capture group when present.
   a low-entropy placeholder value is skipped; a real 40-char AWS secret is
   caught.
5. **`SecretFinding { rule_id, start, end, length }` — leak-safe by
   construction.** It carries no content: not the secret, not a masked preview,
   not prefix/suffix chars (any preview leaks bytes into the very logs/telemetry
   we are protecting). Offsets are safe because the surrounding sink text is
   already redacted. A property test asserts the findings JSON contains no
   ≥8-char slice of any planted secret.
6. **Redaction algorithm.** Collect all matches (entropy-gated), resolve
   overlaps by earliest-start-then-longest-span-then-rule-order and greedily
   accept non-overlapping spans (a private-key block beats a JWT-shaped line
   inside it), single-pass rebuild replacing each span with `[REDACTED:<id>]`.
   **Redaction is never capped** — `maxFindings` bounds only the findings array,
   never leaving a secret in the text. Idempotent (markers can't match any rule;
   locked by test). `TypeError` on non-string.
7. **Session integration — redact before telemetry (the retention fix).** In
   `postToolCallback`, redaction runs on the stringified tool output **before**
   the `tool-trace` telemetry record, so a secret never reaches the retained
   store. **Fail-closed for telemetry:** if the redactor throws, the telemetry
   text is the sentinel `[REDACTION FAILED]`, never the raw output; the run
   continues (fail-open for the pipeline). Findings fill the post-tool hook
   `redactions` slot (S-1 left it `null`).
8. **Inputs scanned too (S-2 "inputs and outputs").** `preToolCallback` redacts
   the stringified tool arguments, warns on findings, and passes them into a new
   `redactions` field on `PreToolPayload` (typed `unknown`, like `scan`, to keep
   hooks import-free of security).
9. **Observe-only (documented limitation, shared with S-1).**
   `SdkHookOutput` allows only a PreToolUse `deny`; PostToolUse returns `{}` —
   neither hook was thought to expose a rewrite channel — corrected 2026-08-25 (ADR-0032): the SDK's `updatedInput` (PreToolUse) and `updatedToolOutput` (PostToolUse) do exist, and adopting them is issue #84. So in v1 S-2 redacts
   everything the **harness** persists or emits (telemetry, warnings, hook
   `redactions` payload; *amended 2026-08-28, issue #91: this list omitted the
   memory summary, redacted since the 2026-07-06 review below, and assistant
   text streamed to `onText`, the CLI's stdout, which went out raw until this
   date and is now redacted at the session's emission point, fail-closed to
   the sentinel; see the memory bullet under the review amendments*) — satisfying "redacted with a logged event" for the
   harness data plane — but the **model still sees the raw** tool result and the
   tool still receives the raw input. Adopting the SDK's rewrite channels
   (`updatedToolOutput`, `updatedInput`) for that is the same deferred decision
   that governs S-1's block/drop gating (ADR-0012 §9, ADR-0032, issue #84); it
   is a choice, not the missing capability the pre-2026-08-25 text called it.
   *(Amended 2026-09-08 by [ADR-0035](./0035-model-facing-enforcement-via-rewrite-channels.md): the OUTPUT half is now ADOPTED. On a SUCCESSFUL tool call the secret redactor rewrites the copy the model reads, in place through `updatedToolOutput`, shape-preserving by a bounded JSON-leaf walk (D1); a FAILED call has no rewrite channel, so its error text is redacted for telemetry but still reaches the model raw (D8, security-model R-22). The INPUT side stays observe-and-log per D3: `updatedInput` is not adopted, because a redaction marker inside a command is a shell word and a secret in tool input is often legitimate.)*
   - **Deliberate exception — the post-tool hook `result`/`scan` fields carry
     RAW bytes** (a hook may need real content to act; injection detection needs
     raw text). These are typed `unknown` with a doc warning that handlers must
     redact before persisting/forwarding. Only the built-in `onEvent` sink
     consumes hooks and it never reads `result`, so nothing leaks today; the
     warning guards future/third-party handlers.
   - **Scope of the combined follow-up (corrected 2026-08-25, ADR-0032):** the
     model-facing *output* paths (S-1 block/drop + S-2 output rewriting) are
     deferred, not blocked — `updatedToolOutput` exists. Secret-in-*input*
     enforcement has TWO buildable shapes now: deny (`SdkPreToolDenyOutput`,
     already present) and redact-in-place (`updatedInput`, the middle option the
     earlier text did not have). Denial stays rejected as over-eager (a secret
     in tool input is often legitimate); redact-in-place via `updatedInput` is a
     live option folded into issue #84, not a v1 default. Redact-and-log remains
     the input-side default for v1.

## Alternatives considered

1. **Masked preview in findings** (`AKIA…MPLE`). Rejected — still leaks bytes of
   the secret into logs/telemetry, defeating the purpose.
2. **Bare high-entropy generic scanning.** Rejected — unacceptable FP rate on
   code/base64-heavy tool output (§3).
3. **First-match / no overlap handling.** Rejected — nested matches (JWT inside
   a key block) would double-redact or leave fragments; longest-span greedy is
   deterministic and clean.
4. **Confidence tiers like S-1.** Rejected — redaction is binary; `precision` +
   `entropy` is all that's needed to separate structural from heuristic rules.

## Review amendments (2026-07-06, 3-agent gate)

- **HIGH (security) — oversized private-key leak fixed.** A key body over the
  old 8192-char lazy cap left the body in cleartext (only the BEGIN fence
  matched). Merged the block + fence rules into one `private-key-block` whose
  bounded lazy body runs to the END fence *or* end-of-input, so terminated,
  unterminated, and oversized blocks are always fully redacted (regression
  tests cover >8192 and unterminated). *Amended 2026-08-28 (issue #90):
  "always fully redacted" was false above the bound. The bounded lazy body
  made the match FAIL one character past 16,384 between-fence characters, so
  an oversized block, fences included, passed through byte-identical, and so
  did an unterminated block past the bound; the regression test reached 9,600
  and never the boundary. The body is now unbounded (`*?`); tests bind 16,384
  as the control, then 16,385, 100,000, and an unterminated 40,000-character
  body, each to the exact redacted string. Reach: below the bound the two
  forms are byte-identical (the lazy body reaches an END fence or `$` inside
  the bound); above it the old form did not match at all and emitted the
  header and everything after it raw. The change is leak to redact. Its one
  cost is that a lone BEGIN header now redacts to the next END fence or to
  end-of-input where the old form left that span raw, so a header written in
  prose can swallow the rest of a reply up to `MAX_INPUT`; that is the
  fail-closed side and the accepted trade.*
- **MEDIUM — memory session-summary now redacted.** `prompt` and `resultText`
  are redacted before the memory write (redact-then-truncate), closing the
  second retained-sink path (the model can echo a tool-read secret into its
  answer; the user can paste one into the prompt). *Amended 2026-08-28 (issue
  #91): a third sink was never listed because it is not retained. Assistant
  text streamed to `onText`, which the CLI writes to stdout and a CI build log
  captures, reached the terminal raw while the memory copy of the same reply
  was redacted. Each text block is now redacted at the session's emission
  point before `onText` sees it, fail-closed to the same sentinel on a throw
  or a non-string, with a warning per redacted block. Redaction sits in the
  session rather than in the CLI's `onText` handler (the issue's other
  option) so every `onText` consumer, library callers included, receives
  redacted text, and the CLI's `sanitizeForTerminal` stays a terminal-safety
  pass applied after it. Absent an injected redactor the text passes raw, as
  for memory; both composition roots inject one.*
- **MEDIUM — raw hook `result`/`scan` documented** as a deliberate exception
  (above + type-level warning on `PostToolPayload`).
- **MEDIUM (differential review) — ReDoS/DoS on oversized input fixed.** The
  private-key rule's lazy body over many unterminated `-----BEGIN … -----`
  headers was O(len·cap) — multi-second on ~MB attacker input in the
  synchronous post-tool path. Two guards: `redact()` caps scanned input at
  128 KiB (`MAX_INPUT`), dropping the tail behind an `[REDACTED:oversized-input]`
  marker (never emitted raw), and the private-key body bound is 16 KiB (≫ any
  real PEM key). A >cap many-header ReDoS test now documents the real bound.
  *Amended 2026-08-28 (issue #90): the 16 KiB body bound was both the leak
  above and the slower path. With the `|$` alternative a match cannot fail
  once a header is found, so an unbounded body consumes to the next END fence
  or to end-of-input and many-header input is linear. On this bullet's own
  worst case sliced to `MAX_INPUT`: bounded 94 ms against unbounded 0.10 ms
  (5-run best, Node 22, 2026-08-28 workstation; the external verifier measured
  118 ms against 0.2 ms). `MAX_INPUT` is now the only bound, and the
  many-header test still holds under it.*
- **Code review — double-stringify fixed** (`runSecretRedaction` takes `unknown`
  and stringifies once internally, symmetry with `runInjectionScan`); rule
  ≤1-capture-group invariant now asserted by a test.

## Revisit if

- The model-facing enforcement capability lands (SDK result rewriting or
  tool-wrapping) → gate/redact what the model sees, closing both this §9 and
  ADR-0012 §9 in one change.
- A user-supplied custom-pattern config is wanted → `RedactorOptions.rules`
  already supports injection; add config-file parsing at the composition root.
- FP reports on the heuristic rules → tune entropy thresholds or add
  keyword anchors; the corpus test guards regressions.

## Amendment (2026-11-08, issues #112 and #113): the returned result is redacted, and a failing redactor's message is withheld

- **#112.** `SessionResult.resultText` was the one copy of the final reply left raw: the memory summary was redacted at the write and each `onText` block at emission, but a library caller that printed or stored `result.resultText` got the secret. The session now redacts it once and uses the outcome for both the memory write and the returned result, so a stateful redactor cannot give the two different text. A redactor that throws or returns a non-string fails it closed to `[REDACTION FAILED]`, with a warning that names only the error class on a throw, or says the redactor returned a non-string. With no redactor configured it is returned as is (the CLI always configures one). The built-in redactor scans at most 128 KiB and replaces the rest with a marker, so a longer result now comes back cut there. Applying the redactor twice is safe, since a marker cannot re-match, so the golden runner's own redaction of the same text before the adversary call (ADR-0020) stays. An eval oracle now grades the redacted text; the shipped oracles read only words the redactor leaves alone today (checked against `redact`, 2026-11-08). A faulting redactor now fails an oracle through the sentinel where it used to pass on raw text.
- **#113.** Three warnings rendered a thrown redactor's error message: on tool output, on assistant text, and on a failed call's error text (the issue named two; a sweep found the third). The redactor's input is secret-bearing by construction, so a redactor that echoes its input into the error it throws put the secret on stderr. Each warning now says only `the redactor threw <class>`, where the class is one of `Error`, `TypeError`, `RangeError`, `SyntaxError` or `ReferenceError` matched by prototype, and anything else (a custom error, whose `name` can carry the input too, a thrown non-Error, a cross-realm error) reads `a non-standard error` (`src/session/redactor-failure.ts`). The names are written in the module, not read from the constructor, and the function never throws: it runs inside catch blocks, and a redactor that throws a revoked Proxy would otherwise make `Object.getPrototypeOf` throw out of them and reject the run (security review, 2026-11-08). The new result-text site (#112) uses the same class-only line, and every other caller of the redactor already swallowed the error without rendering it. The review also found sinks of the same class that #113 did not name (an injection scanner's thrown message, a post-tool hook's reason, and `SessionResult.denied[].reason` returned raw); they are filed as #234 and closed in the amendment below.

## Amendment (2026-11-08, issue #234): three more sinks of the same class, and their neighbours

The #112/#113 review found three more places that rendered text whose input is secret-bearing; the review of this fix found two neighbours of the same class and a residual.

- **An injection scanner's thrown message.** The scanner's input is the raw tool output, so a scanner that echoes its input into the error it throws put the secret on stderr, on both the session's own scan and the judged scanner's rejection line (`judgeScanFailedWarning`). Both now read `injection scan failed: the scanner threw <class>`, from the same never-throwing, class-only helper as #113 (`scannerFailure`, `src/session/redactor-failure.ts`).
- **A scanner's rule ids** (found in review). A scanner that returns instead of throwing can echo its input into `rule_ids`, which reach the scan warnings, the skill-drop warning, `SessionResult.droppedSkills`, the skill-drop telemetry row and the note the model reads. They are now reduced to identifiers where the scan result enters the session (`withIdentifierRuleIds`, `src/session/scan-rule-ids.ts`): an id that is not lower-case `[a-z0-9]` words joined by `-`, `_`, `.` or `:`, at most 64 characters, becomes `non-conforming-rule-id`. Every shipped id (the heuristic rules and the judge's) conforms; a test pins that. The placeholder is not a stripped-before-prompt id, so a block that carried one still blocks. The downstream cleaning of ids (`cleanSkillText`, the skill-drop element cap, the notice's `unknown-rule` mapping) stays, as defence in depth the session no longer reaches.
- **A post-tool hook's reason.** A post-tool hook receives the raw tool result (§9 above), on both the success and the failed-call path, and the hook runtime only strips control characters from the reason it throws. The two `post-tool hook error` warnings now redact the reason, then bound it to at most 200 characters including the ellipsis (`HOOK_EVENT_REASON_MAX`), as the pre-tool `fire failed` telemetry row does. A throwing redactor gives the sentinel. The telemetry copy of the same reason was already redacted and bounded at the CLI's mapping seam (issue #75). The session-start and stop hook warnings are unchanged: those hooks receive no tool output.
- **A rejected post-tool `fire()`** (found in review). The two `post-tool fire failed` warnings rendered the rejection unredacted, where the pre-tool warning redacts it. The shipped hook runtime keeps handler text out of a `fire()` rejection, but a `HookRuntime` is injectable; both are now redacted the same way.
- **`SessionResult.denied[].reason`.** It was redacted at the memory write and returned raw, the same shape as #112. A pre-tool hook's thrown reason can echo the tool input, which can carry a secret. Each reason is now redacted once, shared by the memory copy (truncated) and the returned result, failing closed to the sentinel with a class-only warning. The deny reason sent to the model is unchanged, and a test pins it: the model wrote the tool input it echoes.

Checked and left as they are: the model-facing rewrite walk and the rewrite verifier warnings (a redactor's throw is caught inside the leaf function, so its message cannot reach them), and `cliDenied` (tool names and ids only).

Residual: hook-event records reach a `HookSink` with the reason only control-stripped (`src/hooks/runtime.ts`). The CLI's sink redacts and bounds them before telemetry; a library caller that supplies its own `onEvent` receives them unredacted and must redact them itself.

## Amendment (2026-11-09, issue #111): a private key split across assistant text blocks

- Each assistant text block is redacted on its own, and `private-key-block` needs its BEGIN header. So a reply that started a key, called a tool, then finished it in a later block emitted that block's body and END fence raw. The memory copy (the result's `resultText`, redacted in one string) did not show it in the issue's run; whether `result` always holds the whole reply across tool calls is an SDK property not checked here.
- The session now carries the open key across blocks for the run (`privateKeyCarry`, `redactForEmission` in `src/session/session.ts`). The pure helpers are in `src/security/secrets/pem-continuation.ts`, on the security barrel and not the root barrel.
- **Opening.** A block opens a key when its last private-key header has no END fence after it and is followed by key body, or by nothing but what a key's first lines can be: blank lines or bare decorations (a ```` ``` ```` fence line), armour headers at any length (an ENCRYPTED PEM or PGP key always has them before the body; a real `DEK-Info` line is 54 characters), and base64-only lines under 40 characters (a partial first line, or a lone short word) (`opensUnterminatedPrivateKey`). A header mentioned mid-sentence ("look for `-----BEGIN ...-----` at the top") opens nothing; a header that is the last thing in a block does.
- **Continuing.** While a key is open, the next block goes through `continuePrivateKey` before the redactor:
  - Up to an END fence, each run of key body becomes `[REDACTED:private-key-block]` wherever it sits in a line, so a `> `, `- ` or `12 | ` prefix, backticks, a trailing comment or a JSON-escaped `\n` does not hide it.
  - Key body means 40 or more base64 or base64url characters mixing upper case, lower case and digits, and not mixing `/` or `+` with `-` or `_` (a key is one alphabet or the other). A one-case hex hash, a digit-free identifier, and a path or URL that mixes `/` with `-` or `_`, do not qualify.
  - *Added 23/12/2026:* a run that mixes the two alphabets still counts when one part of it, between dashes and underscores or between plus signs, is 40 or more characters of one alphabet with at least 8 changes between capital, small letter and digit: a key line glued to a grep line number, a file name or a diff mark. Paths and URLs still show, except ones that carry a long hash or token.
  - A short base64-only line, or a `Proc-Type`, `DEK-Info`, `Version` or `Comment` header, is replaced when more body or the fence follows it in the block, or when it comes right after body in the same block (a key's short last line). A quote, bullet, line-number or backtick decoration is ignored when judging it, and kept.
  - Other lines are kept, so a lead-in such as "part two:" stays and the body after it is replaced.
  - The fence closes the key; the rest of the block is redacted as usual.
- **Closing without a fence.** A blank block leaves the state as it was. A block with no key body counts as idle, and three in a row (`PRIVATE_KEY_IDLE_BLOCKS`) close the key. So a "Let me check the file first." between the halves does not end it, and a reply that moves on does not stay open for ever.
- This runs whatever redactor is injected (it only ever redacts more). A continued block adds one finding to the per-block warning, even when an injected redactor reported none.
- The header and fence regex sources are shared with the rule, which is now built from them, so the two cannot drift. The built pattern is byte-identical to the old literal.
- **Residual.** S-2 is pattern-based and observe-only, as the issue said. What still passes raw in the continuation:
  - a header split across blocks (no block holds it), or an attacker who drops it outright;
  - a base64-only line that is not key body (under 40 characters, or without all of upper case, lower case and digits) when it is neither right after body in its block nor followed by body or the fence: a lone fragment between prose lines, or a key's short tail alone at the start of a block (an OpenSSH key's 32-character last line when the boundary falls just before it);
  - the rest of a key after the carry closed it (three idle blocks between its halves);
  - a PGP `=XXXX` checksum line (not key material).
- **Residual: over-redaction.** While a key is open, a 40-or-more-character run of one base64 alphabet mixing upper case, lower case and digits in an unrelated sentence is replaced (an identifier with digits, a path that uses only `/`), and each such block resets the idle count, so text that keeps carrying one holds the key open until the fence or the end of the run. A header that ends a block, in prose, opens a key the same way.
- **Residual: one carry for all assistant messages.** The carry is shared by every assistant message in the stream. If the SDK interleaved a subagent's text blocks between the parent's halves (not observed), they would count towards the idle limit or carry body of their own.

## Amendment (2026-12-23, issue #81): keys glued to a word, joined, or split by an unseen character

- **The gap.** A `\b` in a rule needs a word character on one side only, so `KEY_ghp_...`, two keys in a row, or a key with a control character inside it was not matched.
- **Glued keys: one decision per family,** by what else has the same shape.

  | Family | Glued form |
  |---|---|
  | `github_pat_`, Slack `xox?-`, OpenAI `sk-...T3BlbkFJ...`, `sk-ant-`, `pypi-`, SendGrid, JWT | matched (a glued JWT's header up to 300 characters) |
  | AWS `AKIA`, `ASIA`, `ABIA` | matched when the 16 characters hold a digit. `ACCA` is not: it is valid hex |
  | `ghp_`, `gho_`, `ghu_`, `ghs_`, `npm_` | matched when the body has a digit and an upper-case letter |
  | `glpat-` | matched when the body has an upper-case letter |
  | Google `AIza` | matched as `AIzaSy`, assumed to be how issued keys start; not checked against Google's documentation |
  | Stripe | matched, except directly after a letter (`task_test_`) |
  | Twilio, Mailgun, legacy OpenAI | not matched: `TASK<md5>`, `key-<sha256>` and `task-<sha256>` have the same shape |

- **Split keys.** The rules also search a copy of the text with invisible characters, CSI sequences and control characters (raw or as JSON escapes; TAB and LF stay) deleted. A match is mapped back, and what is emitted is cut from the original, so text without a key stays byte-identical.
- **Never less than before.** A match that starts earlier also ends earlier, and can leave the end of a real key behind; review found this in the first version. The search therefore looks inside a match (`rescanInside`), glued JWTs have a search of their own (`joined`), and `base-coverage.test.ts` checks a frozen copy of the old rules against the new ones over generated text.
- **Accepted false positives,** none before: about 2.6 `aws-access-key-id` hits per MB of random upper-case base32 or base36; one `github-pat` hit in 6 MB of base64url; `npm_` or a GitHub prefix inside a word before 36 or more mixed letters and digits. Old and new rules gave the same result on 9,647 real files (91 MB, mostly `node_modules`).
- **Cost.** The author's worst JWT-shaped input at 128 KiB: 213 ms of CPU before, 228 ms after. One splitting character in a text makes every rule run twice; review measured about 2.3 times the old cost on its worst input.
- **Residual:** R-33.
