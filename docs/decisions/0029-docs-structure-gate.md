# ADR-0029: Gate documentation STRUCTURE, not documentation CLAIMS

- **Status:** Accepted
- **Date:** 2026-08-04
- **Requirements:** N-1 (verification posture); answers the GATE PROPOSAL in
  issue #61, which stays OPEN

## Context

Every gate in this repo checks code. Nothing checked the documentation except
`check-links.sh`, which checks link targets, and the documentation is where
this project's stated differentiator lives.

Issue #61 proposed closing that with a **claim** gate: flag lines containing an
absolute quantifier (*only*, *never*, *nowhere*, *every*) unless the line
carries a citation. The motivating evidence was real. Across 2026-07-29 a
review found roughly ten defects in this repo's prose and zero in the code it
described, with the suite green throughout, and every one of those defects
contained a universal quantifier.

That proposal has now been measured twice and it does not work. This ADR
records both measurements and what shipped instead, because "we tried the
obvious thing and it failed" is the load-bearing part.

## Decision

**1. The claim gate is rejected, on measurement rather than on taste.**

The first attempt (2026-07-31, withdrawn) built a 20-defect labelled corpus and
concluded the defect population had no lexical shape. That conclusion was
withdrawn after an adversarial methodology review returned CONCLUSION_UNSAFE on
all three lenses, with 27 findings upheld: recall and noise were scored in
different units, the citation field was hand-assigned on one side and
regex-scored on the other, the class taxonomy was chosen after seeing the data,
the controls were contaminated, and the whole thing was measured over all 3,920
existing lines when issue #61 scopes to added lines only. Every material error
ran in the direction the author preferred. It is preserved unmerged on
`experiment/61-docs-claims-measurement` with a full defect register.

What survived that review was narrow: the rule as specified caught 2 or 3 of 20
defects, and **one unexamined variant looked much better** — a superlative /
uniqueness check (`the only`, `the reason`, `nowhere`, `no other`,
`the single`) with no citation escape hatch, scoring 7.8:1 recall-to-noise
against roughly 1.2:1 for the specified rule, and catching the defect issue #61
itself calls the worst of 2026-07-29.

**The second measurement (2026-08-04) is the first in issue #61's actual scope,
added lines against the merge base, and it kills that variant too:**

| variant | lines fired | % of added lines | **commits blocked** |
| --- | --- | --- | --- |
| full (the 7.8:1 one) | 97 | 0.64% | **24 / 40** |
| drop `the reason` | 87 | 0.57% | **24 / 40** |
| `nowhere\|no other` only | 16 | 0.11% | **9 / 40** |
| `nowhere` only | 13 | 0.09% | **8 / 40** |

Measured over the last 40 docs-touching commits, 15,233 added markdown lines,
**anchored at `9334f18`** (the merge-base for this work). The anchor is stated
because the window is `git log -40`, so re-running it later slides forward and
returns different figures; independently reproduced to the digit at that
anchor, with zero merge commits in the window, so no diff is double-counted.

**Scope sensitivity, since the denominator is dominated by `process/` working
notes** (10,280 of the 15,233 lines) and issue #61 arguably targets `docs/`.
Restricted to `docs/` and README only, **4,693** added lines at that same
anchor: the full variant blocks **21 of 40** commits and the narrowest blocks
**5 of 40**. The decision survives at both scopes, which is why it is recorded
as a kill rather than as a scope-dependent maybe.

**⚠️ These three figures were wrong in the first draft of this paragraph, and
the way they were wrong is the paragraph's own subject.** It quoted 4,775,
22/40 and 6/40, which are the numbers this measurement gives at `c4722e7`
rather than at the anchor the same sentence asserts, because the window is
`git log -40` and HEAD had moved onto the branch. Independently re-derived at
both refs by review and again by hand. The warning about the sliding window was
added in the same edit that violated it.

**The 7.8:1 figure was computed per LINE, and a gate fails per COMMIT.** One
firing line fails the build, so commits-blocked is the unit that decides
viability, and on that unit even the narrowest variant blocks one docs commit
in five. Sampling the firings, they are overwhelmingly true statements:
"`runTelemetryExport` was the only shipped reader", "`sessionId` and `turnId`
are sanitised nowhere on the write path". This repository's prose is emphatic
and its strong claims are usually correct, which is precisely why a syntactic
proxy for "is this absolute supported?" cannot work. Choosing a unit that
flattered the hypothesis is the same error the withdrawn experiment was
reviewed for, reappearing in a new place.

**2. What ships instead: two checks with an actual binary property.**

Issue #61's own status comment set the bar: *"Either find a check with an
actual binary property to test, or accept that this class is caught by
review."* Both of these are binary, and both were derived from defects that
shipped past a fully green suite rather than from imagination.

- **Table structure** (`scripts/check-docs.sh`). A blank line terminates a GFM
  table, so a pipe-leading line after one renders as a paragraph with visible
  pipes. On 2026-08-04 a residual-risk row was added exactly there. The
  commit's entire stated purpose was to add that row to that table; tests,
  lint, typecheck and `check-links` were all green over it, because
  `check-links` checks links. Rule: every run of consecutive pipe-leading lines
  outside a fence must have a delimiter row as its second line.
- **Fence balance**, same script. An unclosed fence swallows the rest of a
  rendered document. This is the documentation-side instance of the failure
  ADR-0028 accepts as residual for skill bodies, and unlike that one it costs
  nothing to check here.
- **Derived constants.** The ADR count is asserted in README in three
  spellings (a range, a bare numeral, a spelled-out word) and all three are
  re-derived from the filesystem (`check-docs.sh`); the test count is
  re-derived from a run of the suite (`check-test-count.sh`, in the build job
  because it needs one; since 2026-12-28 CI reads the Test step's saved results). The README test count drifted on 2026-08-04 because
  two branches each measured themselves alone and one merged beside the other.

  **⚠️ CORRECTION, and it matters because it is this ADR's own subject.** An
  earlier draft said the gate "caught a live instance the moment it was
  written" and the commit message claimed "three live drifts". Adversarial
  review checked it: both gates are GREEN on a clean pre-branch tree, and the
  hand-fix to the test count had already landed before the gate existed. Every
  drift the gate reported was one **this change itself created** by adding
  ADR-0029 and new tests. Real evidence that the checks fire, and no evidence
  at all of pre-existing drift caught in the wild, which is what "live" implied.
  The one thing that genuinely was caught cold is narrower and worth keeping:
  the gate's own blind spot, a bare `28 ADRs` numeral that no check covered
  while the range and spelled-out forms were both checked. One fact with three
  spellings needs three checks.

**3. Both fail the build. Neither warns.**

Issue #61 left this open. Warn-only is the pattern ADR-0015 rejected for shell
runners: a warning that never blocks is a claim of coverage without the
coverage. These two are cheap to satisfy (move a blank line; re-derive a
number), which is what makes failing affordable, and it is the same property
that made the no-em-dash rule survive.

**4. The docs gate is workflow-only, and deliberately absent from
`prepublishOnly`.**

ADR-0022 decision 4 makes the workflow-versus-`prepublishOnly` invariant
directional: the workflow may be stricter, never looser. The deploy path still
runs both gates, because `publish.yml` calls the same `gates.yml`.

**Correction to an earlier draft, which said this was "the first gate to use"
the `GATE_NAMES` / `PREPUBLISH_FLOOR` split.** It is not. `check-links` was
already a workflow-only gate absent from `prepublishOnly` before this change,
and neither literal is modified here — both remain the same five elements. The
split explains why a workflow-only gate is *permitted*; it was not introduced
or first exercised by this one. The placement is right; the rationale attached
to it was inflated.

`check-docs.sh` runs in the existing `docs-links` job rather than a new one:
it needs no install, so a broken table is reported in seconds, and it is a STEP in that job
rather than a new job because a second job costs another checkout and runner
spin-up for a check that takes under a second. An earlier draft justified this
by saying it "avoids renaming a job", which is a non-sequitur: adding a job
orphans nothing, and only renaming or removing an existing required context
does. The rename hazard is real (`test / docs-links` IS a required status check
on `main`, verified against the API) but it is not what this decision avoided.

## Consequences

- **The claim class is now explicitly accepted as review-caught, not
  gate-caught.** That is a real residual. The 2026-07-29 defects would still
  ship today. What has changed is that the two structural classes underneath
  them will not, and that the claim gate is closed with numbers rather than
  left open as a plausible idea nobody has costed.
- **Coverage is narrow by construction.** These checks catch structure, not
  meaning. A table that is well-formed and wrong passes. Anyone reading the
  green as "the docs are checked" has read more into it than it says.
- **⚠️ THE SCANNER'S BLIND SPOTS, stated as a list rather than as a closed
  set, because an earlier draft of this bullet claimed a closed set and was
  wrong.** That draft said the residual limits were blockquoted rows and fences
  indented past 3 spaces. Round-3 review found at least three more, one of them
  with a live counterexample in this repo:
  1. **A table indented 4+ spaces is not scanned at all.** Row detection is
     `^ ? ? ?\|`. `docs/decisions/0028-skill-section-nonce-delimiter.md` holds a
     five-space-indented table of measured security results inside a list item;
     appending a row to it after a blank line is invisible to this gate.
     Verified empirically.
  2. **Tables without leading pipes** (`a | b` / `--- | ---`) are invisible,
     header and orphan rows alike.
  3. **Opener detection is context-free**, so a fence-shaped line inside an HTML
     block toggles the state machine. This is mechanism 2 of the three ADR-0028
     measured against the reference parser nine days earlier.
  These are NOT fixed. Fixing 1 and 2 needs list-container and column tracking,
  and fixing 3 needs block context, which is exactly the position ADR-0028 shows
  a line-based pass cannot fake. The honest posture is a narrow checker with its
  gaps written down, not a wider one that guesses. **"CommonMark-style" in the
  script header means the fence CLOSER rule specifically** (same character, run
  length at least the opener's, spaces and tabs only after it, which correctly
  avoids the `\s*$` over-match ADR-0028 measured); it does not claim parser
  parity, and an earlier draft borrowed that comparison too broadly.
- **What was fixed rather than declared**: the `~~~` variant and fences indented
  1-3 spaces inside list items, both of which were false POSITIVES that rejected
  valid markdown, plus a 3-backtick example inside a 4-backtick block.
- **The spelled-out ADR count is mapped only across twenty and thirty.** Past
  that the gate REPORTS rather than skipping, because a silent skip is the
  proxy-check pattern DEC-0016 bans, and it would go quiet exactly when the
  repo outgrew it.
- **Issue #61's GATE PROPOSAL is answered; the issue stays open, and the
  distinction is deliberate.** The answer to the proposal is "not as specified,
  and here is the measurement", plus the two binary checks its own status
  comment asked for. The issue carries two things this does not close: the
  unsupported-claim class itself, which remains review-caught, and the LLM-judge
  variant in alternative 4. No closing keyword appears in this ADR, the commit
  or the PR, deliberately — a squash merge takes the PR title as the commit
  subject and the commit messages as its body, so a keyword in any of them
  would close the issue regardless of intent.

## Alternatives considered

1. **Build the gate as issue #61 specified.** Rejected: measured at 2-3 of 20
   with roughly 1.2:1 noise, and it misses the defect the issue calls the worst
   because a backticked identifier on the line satisfies its citation escape.
2. **Ship the superlative variant anyway on the strength of 7.8:1.** Rejected
   by the measurement above. Worth recording as the near miss: the number was
   real, was computed in the wrong unit for the decision it was being used for,
   and would have blocked 60% of docs commits.
3. **Warn-only for absolutes.** Rejected, see decision 3.
4. **An LLM judge over changed prose.** Not rejected on merit, deferred: it is
   the same shape as the S-5 judge (ADR-0016) and should be decided with it,
   not bolted onto a shell gate. Nothing here forecloses it.
5. **Retrofit the checks across existing prose.** Not needed — both pass on the
   whole repo today. That is a property of the checks being structural; a claim
   gate would have needed an exemption list on day one, which was itself a
   signal.

## Amendment (2026-08-31): a third derived constant, the red-team corpus figures (issue #89)

The extension point the script header names ("another hand-copied derived
constant") was exercised. The external review of 2026-08-25 found the corpus
figures asserted in the present tense stale since `db164e6` (2026-07-28), the
one count change since ADR-0018: 51 cases and 92.5% in
`docs/eval-methodology.md`, `docs/security-model.md` and
`docs/blog/adversarial-evaluation.md`, against a shipped 53 cases, 41
malicious, 37 detected (90.2%). Building the gate
found more than the review had: two stale claims were spelled out rather than
numeric ("the three current known-misses"; "Three cases are *known /
misses*", wrapped across two lines, which is the shape a line-scoped grep
cannot see), and `docs/architecture.md`'s "≥50-case" was a TRUE lower bound
the first cut of the recogniser misread, so the gate's own first run on the
tree corrected the gate before it corrected a document. Nothing re-derived
any of these.

Decisions, in the shape of the two above:

1. **Re-derived from the baseline's rows, not its totals.**
   `scripts/check-corpus-numbers.mjs` counts category and verdict per row of
   `eval/redteam/baseline.json`. `totals` and `meta.corpusSize` are compared
   with the row-derived figures, and a disagreement is exit 2 rather than a
   finding: that is a data defect the redteam gate's `totalsMismatchDetail`
   owns, and a doc finding would send the fix to the wrong file. The read
   carries the redteam gate's envelope (`src/internal/guarded-read.ts`,
   ADR-0034), restated in the script because the job installs nothing: the
   leaf and every ancestor directory are refused by `lstat` if symlinks, the
   open carries `O_NOFOLLOW` and `O_NONBLOCK`, and the type and the
   `MAX_BASELINE_BYTES` cap are taken by `fstat` on the descriptor that is
   read. Every doc is read through the same envelope with a 1 MB cap of its
   own. The alternative, running the gate in `build-test` after `npm run
   build` and importing `dist/internal/guarded-read.js`, was rejected because
   it moves a seconds-long report behind a full install, the trade
   check-test-count.sh accepts for a constant that needs the suite and this
   one does not. The cost is a second spelling of an envelope ADR-0034 hoisted
   so that consumers would share one, and the first restatement was narrower
   than the original and found by execution, so the risk is not hypothetical.
   The mitigation is a parity group in `src/corpus-gate.test.ts` that stages
   guarded-read's own refusal cases (leaf symlink, ancestor symlink,
   directory, FIFO, oversize) relative to the working directory and requires
   `readFileGuarded` to refuse and the script to exit 2 on each, plus a
   pointer in guarded-read.ts's header so a change to one names the other
   (ADR-0034 carries a dated amendment recording the fourth consumer).
2. **Scope is live docs by construction:** README.md, docs/*.md and
   docs/blog/*.md. ADRs and process/ are dated records and stay out. The
   stated cost: a new ADR carrying a stale number is reviewed, not gated.
3. **The exemption is an explicit marker pair**, `<!-- corpus-gate: skip -->`
   and `<!-- corpus-gate: resume -->`, balanced or exit 2, used once:
   security-model section 7's frozen Week-2 snapshot. This is the explicit
   ignore list the script header prefers over weakening a check, placed in
   the document so the exemption is visible beside the text it exempts.
   Same-line history qualifiers ("at E-2", "Week 3", a date) were rejected:
   a wrapped qualifier lands on the next line, and a live claim on a line
   that happens to mention Week 3 would be skipped silently, the proxy-check
   pattern DEC-0016 bans. The region form carries its own stated cost: a live
   figure later written inside a skipped region is unchecked, and the markers
   beside the text are the mitigation. Of the issue's two security-model
   sites, the ADR-index row was reworded to a bound and the line inside
   section 7 was exempted by the markers, not reworded.
4. **The recognisers are enumerated and their limits stated** in the script
   header: size (`N-case`, `N cases`) and lower bounds (`≥N cases`, `≥N-case`,
   `>=N cases`, `at least N cases`) on a line that also says "corpus"; `D/M malicious`
   with or without spaces around the slash; bare malicious, detected and
   benign counts; the missed count as a numeral or as one..twelve with an
   optional `current` and `known-`; and rates on a line containing "detect"
   in the `NN.N%`, `NN.NN%` and `~NN%` forms, a space before the sign
   allowed. Look-alikes are folded before any recogniser runs (NFKC; TAB, VT,
   FF, the Unicode spaces and line separators to a space; the dash family to
   a hyphen; every `Default_Ignorable_Code_Point` and the non-whitespace C0
   controls, DEL and C1 deleted), because a no-break space or a tab in
   "53 cases", or a soft hyphen or a bidi override inside "corpus", renders as
   the ASCII claim and hid it from every recogniser. A homoglyph inside a
   scoping word is outside every folded class and is a stated limit. Link targets and bare URLs are stripped before matching and
   link text is not, because link text is prose a reader believes; the
   ADR-index row that shipped stale sat beside a link in the same table cell,
   and no live corpus figure has yet appeared inside link text. The
   stripper and every recogniser are linear in the line; a line over 20,000
   UTF-16 code units, a run of more than 30 combining marks (NFKC's canonical
   reordering is quadratic in one) or a doc over 1 MB is exit 2 naming the
   file; and findings are capped at 200 per file with the rest counted, so
   no doc can hold the job or flood its log. The rate is
   rounded half-up from the exact integer ratio: `(23 / 80 * 100).toFixed(1)`
   is "28.7" where the true value is exactly 28.75%, which would reject the
   correct figure and accept the wrong one. A bare integer percentage is
   deliberately unrecognised so the blog's hypotheticals ("92% to 94%",
   "≥ 90%") stay legal, and so is a size claim on a line that never says
   "corpus", because ordinary prose says "in 3 cases the model refused".
   Zero recognised claims across the whole scope is a finding, for the reason
   the ADR-count backstop exists. The script header is the authoritative
   enumeration and the test file binds it; this decision records the class
   and its limits.
5. **A separate file, in node.** The recognisers need word boundaries and
   global matching, which POSIX awk lacks and bash-plus-grep would spend a
   process per line on; node is on the runner image and the gate needs no
   install, so it runs in the same job as check-docs, after it.
   `src/ci-drift.test.ts` pins both the job and the order.

What it does not do, so the claim stays no wider than the check: it does not
judge prose (this ADR's central decision stands); it does not see a count
whose noun wraps to the next line, which is why the blog now states its
misses on one line; it does not see a size claim on a line that never says
"corpus"; it does not restate the blocked/flagged split, because no live
document does; it does not strip a link that carries a title, so that link's
target is read as prose; and it shares check-docs's fence grammar and so its
limit, a backtick opener whose info string contains a backtick (issue #119).
The grammar cannot be one definition across awk and node; the mitigation is
one fixture set run by both docs-gate.test.ts and corpus-gate.test.ts, which
#119 asks its fix to add.

**Update 2026-10-12 (issue #119, closed).** The shared limit is fixed in all
three copies of the fence grammar (both awk scripts in check-docs.sh and the
restatement in check-corpus-numbers.mjs), in one change: a backtick opener
whose info string contains a backtick is no longer a fence (CommonMark 0.30
section 4.5), while a tilde opener keeps any info string. The statements above
and in the follow-up paragraph describe the grammar as it stood when they were
written; the "stated limit" sentences no longer hold. The fixture set is not
literally shared: each of docs-gate.test.ts and corpus-gate.test.ts carries the
issue's three-line doc and the tilde counterpart, and docs-gate.test.ts adds a
case for the README fence-stripper, the one copy the structure fixture does
not reach.
The dated figures remain where they were: ADR-0018 keeps 51
and 92.5% as the E-2 record, and the blog carries a note saying its figures
are live.

Eight defects in the first cut were found by executing the gate rather than
reading it, and they are recorded because they say what this class of gate
gets wrong: a float rate that rejects the correct figure at an exact half; a
spaced fraction that silently degraded to checking only the denominator; a
rate with a space before the sign that was not a claim at all; a
comma-grouped number read from its last group; a corpus-shaped substring
inside a URL read as prose; an unqualified "N cases" that made ordinary
sentences a build failure; a `docs/` path that was not a directory dropping
most of the scope while still exiting 0; and lone-CR files reporting every
finding against line 1. Six are recogniser precision, one (the lone-CR line
numbering) is location reporting, and one (the silent scope drop) is the
proxy-check pattern DEC-0016 bans, appearing inside the gate written to
enforce it.

The security lens (2026-09-01) then ran the folded gate against hostile trees
and refuted two of its claims. The baseline read did not carry the redteam
gate's envelope: the first cut checked the leaf with `lstat` and read by path,
so a committed `eval/redteam` or `eval` directory symlink was followed where
`loadBaseline` refuses it, and the phrase stood in this amendment, in the
refusal message and in a test name wider than the code behind it. Finding
text was sanitised for the filename only, so a vertical tab inside a matched
"5 known-misses" reached the log raw. The lens also found the docs read path
had no envelope at all (a symlinked doc or a symlinked `docs/blog` was read
out of the tree, with no byte cap); two recognisers quadratic in the line, on
a job fork PRs reach and with no timeout (50k digits on a detection line took
2.5 s and 200k took 40 s on one machine, and the ratio is the point); a crash
message that echoed the runner's absolute path; and the Unicode look-alikes
above. The fold restates the whole envelope
and applies it to every read, sanitises at the one place that writes, makes
the recognisers linear and caps the line and the file, names the relative
file and the error code on a read failure, and gives the docs-links job a
ten-minute timeout. Thirteen tests, each running the shipped script on a
hostile fixture, are red against the first fold and green against this one.
Two shared limits were filed rather than fixed here, because each lives in
check-docs.sh too and the two grammars must move together: the fence
info-string grammar (#119) and check-docs's own handling of a line feed in a
filename (#120, a reading-only observation to verify).

The architecture lens (2026-09-01) found no defect in the code or the CI
wiring and four in the prose. This amendment listed two lower-bound shapes
the code does not have (`>=N` and `at least N` bare; the regex requires
`cases` or `-case`); the blog note said the dated ADRs carry the figures as
they stood at each decision, when the one count change since ADR-0018
(`db164e6`) has no ADR figure at all; ADR-0018 states 51 cases in the present
tense with nothing pointing forward; and the restated envelope was a second
implementation of ADR-0034's guard with nothing binding the two. The fold
corrects the shapes, rewords the note, adds an ADR-0007-style dated pointer to
ADR-0018, and adds the parity group and the header pointer named in decision
1. The lens also executed decision 2's coverage: every corpus figure in
`docs/eval-methodology.md` and the blog fails the gate when altered, and the
security-model skip region's figures do not, which is what the markers are
for. A job timeout for `build-test`, which the docs-links rationale also
reaches, is #121.

The adversarial verifier (2026-09-01) then attacked seventeen claims across
the three folds. Fourteen held by execution; one (the byte cap taken by
`fstat` on the descriptor that is read) cannot be staged and is recorded as
unchecked; three fell. The PR narrative's "twelve findings on main's docs" is
eleven under every committed version of the script, because the twelfth was
the recogniser defect corrected inside the first commit before it was
committed. The fold set was narrower than "default-ignorable": eight other
such code points, the C0 and C1 controls and a plain tab still hid a claim,
which the fold closes by naming the Unicode property rather than a list. And
a missing baseline printed the runner's absolute path where the header said
"never". Four executed observations were folded as well: NFKC's canonical
reordering is quadratic in a run of combining marks with mixed classes, so a
run of more than 30 (the UAX #15 stream-safe limit; no live line has a run
of two) is exit 2 before NFKC runs; findings were unbounded per file (one
1 MB doc produced 224,901 findings and 18 MB of log), so 200 per file are
shown and the rest counted; a README that is a FIFO was skipped where a docs
FIFO is refused; and the line cap counts UTF-16 code units, which the
wording now says (the longest live line is 9,584 of them). Two further
silences are stated as limits rather than fixed: a homoglyph inside a
scoping word, and a reference-style link label a reader never sees.

The docs-parity lens (2026-09-02; its first run died on a session limit with
only an evidence log written) re-derived every figure in the changed prose
and the PR draft across all five commits with its own runner: every suite
count, every mutation count, every timing ratio and the eleven-finding block
reproduced exactly. Five sentences fell, corrected here or in the PR draft.
The PR draft's gate tally was a stale copy-forward (68/68 for what is 90/90
at this tip). The claim that the stale ADR-index row "was link text" was
wrong in this amendment and in two script comments: the row was plain cell
prose beside the link, and no live corpus figure has yet appeared inside
link text, so keeping link text stands on its stated reason alone. The
script header listed `size >= N` as a recognised bound shape the code does
not have, the same defect class the architecture lens removed from this
amendment; deleted from the header rather than implemented, since no live
doc uses the form. And the previous fold set was eight code points, not the
six the fold commit said. One overclaim: the gates.yml comment now says
"every recognised corpus figure" and points at the header for the limits.
The flood-doc figure is attributed to the verifier's fixture, which is not
in the repo. The immutable commit-body figures the lens flagged (9,596;
"five live sites"; "six named ones"; abedd46's pre-rebase pair) are each
dated by a later commit or by the PR body.
