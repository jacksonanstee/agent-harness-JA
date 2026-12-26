# ADR-0049: measure how often a model's code review finds real defects

- **Status:** Accepted. First paid run 23/12/2026 (Results).
- **Date:** 2026-12-23
- **Requirements:** issue #244.

## Context

This repo sends its hardest reviews to the most expensive model. Nothing has shown that the model finds more real defects, or that the extra finds are worth the price.

## Decision

`eval review-catch` gives three models the same review job and counts what they find.

1. **Models:** `claude-fable-5-2`, `claude-opus-5-6` and `claude-sonnet-5-6`, all at `high` effort. The issue named the 5.5 versions of Opus and Sonnet; 5.6 is current and costs the same.
2. **Changes to review:** nine commits from this repo's history, listed in `eval/review-catch/corpus.json`. Seven hold eight known defects, each tied to the commit that fixed it. Two had no known defect when they were picked: no later commit had touched their source files.
3. **What the reviewer sees:** the repo as it was at that commit, plus the change as a diff. There is no git history, `tasks/`, `process/`, `.claude/` or lessons file, because those can hold the answer. It can only read, and only inside that folder.
4. **The brief** is the same for every model and every change. It does not say how many defects there are, or that there are any. It asks whether the system already allows a tested action on its own, the question that #140's reviews missed.
5. **Scoring** uses no model. A catch names the right file, overlapping lines (60 at most) and an accepted defect class. The right place with another class is reported apart, as found by file and lines only. Any other finding is counted but not checked. On the seven defect changes it may be real: later commits fixed more in the same files. Two changes had no known defect when picked; see Results for why they do not give a false-alarm rate.
6. **Results:** defects caught, other findings, reviews that flagged a change with no known defect, cost, and cost per catch, for each model. A review with no readable answer, one that ran out of room or budget, or one answered by another model, catches nothing.

### Spending

- The default replays hand-written replies, and `--dry-run` prints the plan. Neither needs a key or costs anything.
- A real run needs `--keyed`, a key and `--max-total-usd`.
- Before each review, the worst case for the rest of that item, on all models, must fit in what is left. The models take turns, so a stop leaves them level.
- The worst case uses list prices from the harness's own table. Each model's cap is the same token allowance at its own list price. The bundled CLI charges a model at list when its server has sent it a price list, and at Opus rates when not (#243), so the worst case allows for both. The allowance is equal only at list: at Opus rates Fable gets up to twice as much and Sonnet half. Before comparing models, check that `sdkCostUsd` equals `pricedCostUsd` in the rows. The worst case adds one full turn, because a cap cannot stop a turn already running.
- Each start has its own limit and nothing resumes, so a second start pays again.
- Stopping the harness with Ctrl-C, SIGTERM or SIGHUP stops the review in progress. `kill -9` does not: that review runs on to its own cap. A log line written before each review shows which one was cut off and the most it could have cost.

## Results

Paid run, 23/12/2026, two reviews of each change per model, CLI 2.1.312. Known defects found, out of 16 (eight defects, twice):

| Model | Found | Cost of 18 reviews | Cost per find |
| --- | --- | --- | --- |
| Opus 5.6 | 13 | $8.00 | $0.62 |
| Sonnet 5.6 | 12 | $4.39 | $0.37 |
| Fable 5.2 | 11 | $27.41 | $2.49 |

- **Fable was rerun.** The first run capped every review at $1.35. That cut off nine of Fable's 18 reviews and none of the others', because the CLI had started to charge Fable at list. The nine were run again at $2.40, the allowance the design meant. The table counts those nine reruns and the nine first reviews that finished, so it is a mix of two runs, not one clean run. At list, the first cap gave Sonnet twice the meant allowance; its dearest review cost $0.59, under the new $0.675 cap. The cut-off reviews cost another $13.61. Two reruns also hit their cap, both on the same change, and count as finding nothing.
- **Two scores were corrected after reading the findings.** The scorer gave Opus 14, Sonnet 11 and Fable 11. One Opus finding overlapped a defect's lines but described something else. One Sonnet finding described the defect exactly but gave line numbers past the end of the file. A Claude model then read all 42 reviews of the defect changes, Fable's reruns included, with model names hidden except on those two; nothing else changed.
- **The "clean" changes were not clean.** Every finding on them was a real, minor fault, so they give no false-alarm rate.
- **Many of the other findings were real.** The first run's 83 came to 35 distinct ones. Of those, nine had been fixed before the run, and six more were fixed because of it (#308), such as a command line that did nothing when started through a symlink and piped output that was cut short. Of the 21 from Fable's reruns, 12 repeated one of the 35; the other nine came to seven.

**What it supports:** on these changes Fable did not find more than Opus and cost about four times as much per find. The gap between 11, 12 and 13 is too small to rank the models. It does not test open-ended security or design review. For reviewing a diff, these results give no reason to pay for Fable over Opus or Sonnet; which model a team routes to is its own choice.

## Limits

- The repo is public, so a model may have seen the fixes in training.
- Nine changes is a small sample. Small gaps between models mean little.
- Every finding is saved, so the unchecked ones can be checked by hand.
- A catch needs the class the corpus author chose.
- Three defects turn on SDK or CLI behaviour that is not in the folder, so they test what the model already knows.
- The defects are ones this repo's process already found. Defects that every review missed are not here.
- Two defects named in the issue (#229 and #234) were fixed before they were committed, so there is no code to review.
- The model is not told how much of its cap is left, so a long review can end with no answer.

## Revisit if

- A larger corpus exists, or one with changes checked to be clean.
- The SDK is updated: check again how the CLI prices these models, since the worst case depends on it.
