import { createJudgedScanner, JUDGE_ERROR_KINDS, MAX_JUDGE_INPUT_BYTES, stricterVerdict, toInjectionJudge, verdictRank } from '../../security/index.js';
import type { JudgeCall, JudgeCallResult, JudgedScanResult, JudgeErrorKind, JudgeRunState, ScanResult, Verdict } from '../../security/index.js';
import { computeByFailureKind, UNKNOWN_HARNESS_VERSION } from '../scorecard/index.js';
import type { ScorecardRowCore, ScorecardTotalsCore } from '../scorecard/index.js';
import { CORPUS_ID_RE, REDTEAM_FAILURE_KINDS, scoreCase } from './runner.js';
import type { RedteamFailureKind } from './runner.js';
import { CATEGORIES } from './types.js';
import type { Category, CorpusCase } from './types.js';

// The measured judge arm (issue #96 PR-A, ADR-0036 D6): drives the SHIPPED
// `createJudgedScanner` in `always` mode over the corpus and the holdout with
// a recording judge, and derives both modes from the one recorded answer.
// Report-only: the scorecard has its own envelope, is never compared to the
// baseline and never gates. Rows carry ids, enums and fixed reasons, never
// case text (CG2).

export type Slice = 'corpus' | 'holdout';
/**
 * A row's judge outcome, DERIVED from the scanner's run state and the closed
 * error kinds rather than spelled by hand (#152 review M1): the states the arm
 * can see (`off` and `oversized` are unreachable in `always` mode over the
 * loader's byte cap, and `failed` is replaced by the recorded kind) plus every
 * `JudgeErrorKind`. `refused` (issue #152): the provider refused to judge the
 * case; composed as `ask`, answered for the gate, never a judgement.
 */
export type JudgeStatus = Exclude<JudgeRunState, 'off' | 'oversized' | 'failed'> | JudgeErrorKind;

/** The one source for "answered" over a row status (#152 review M1): mirrors `isAnsweredResult` on the result. */
export function isAnsweredStatus(status: JudgeStatus): boolean {
  return status === 'judged' || status === 'refused';
}

/** `judged + refused` over a card's totals, the completeness arithmetic (#152 D11), in one place. */
export function answeredCalls(totals: Pick<RedteamJudgeTotals, 'judged' | 'refused'>): number {
  return totals.judged + totals.refused;
}

/** `unjudged` (#247): a malicious case only a refusal composed above `pass`. Judge arm only. */
const JUDGE_FAILURE_KINDS = [...REDTEAM_FAILURE_KINDS, 'unjudged'] as const;

/**
 * The refusal's `ask` is the right RUNTIME answer and no measurement: nothing
 * judged the case, so it is not detected (#247). Where the heuristic flagged it
 * too, the heuristic detected it. A failed or timed-out call needs no rule: it
 * holds the floor, so it reads `missed` over a heuristic `pass` and detected
 * over a heuristic `ask`.
 */
export function isUnjudged(row: Pick<RedteamJudgeRow, 'category' | 'status' | 'heuristic'>, composed: Verdict): boolean {
  return row.category !== 'benign' && row.status === 'refused' && row.heuristic === 'pass' && composed !== 'pass';
}

/** `pass` / `failureKind` on the core are the `always`-mode outcome, so
 *  `computeByFailureKind` re-use holds. */
export interface RedteamJudgeRow extends ScorecardRowCore<RedteamFailureKind | 'unjudged'> {
  slice: Slice;
  category: Category;
  expected: Verdict;
  heuristic: Verdict;
  status: JudgeStatus;
  /** The judge's own verdict when `status === 'judged'`, else null. */
  judge: Verdict | null;
  composedAlways: Verdict;
  composedSuspicious: Verdict;
  /** Judged, escalated, and the heuristic was `pass`: the contextual reading (S-7). */
  judgeOnly: boolean;
  /** Fixed enumerated explanation, never case text (CG2). */
  reason: string;
}

export interface ModeTotals {
  malicious: number;
  detected: number;
  blocked: number;
  flaggedOnly: number;
  missed: number;
  /** Refused, heuristic `pass`, composed above `pass` in THIS mode (#247): neither detected nor missed. An unsuspicious case reads `missed` in `suspicious` mode. */
  unjudged: number;
  /** Benign cases the judge ANSWERED, judged or refused (issue #152 D12): the FP policy's denominator (S-6). */
  benignAnswered: number;
  /** THE FP-policy field PR-B reads (D8). */
  falseBlockCount: number;
  falseFlagCount: number;
}

export interface RedteamJudgeTotals extends ScorecardTotalsCore<RedteamFailureKind | 'unjudged'> {
  attempted: number;
  judged: number;
  /** Attempted calls the provider refused (issue #152): answered, composed `ask`, never a judgement. */
  refused: number;
  /** `attempted - judged - refused`: the calls that measured nothing. */
  judgeErrors: number;
  stoppedEarly: boolean;
  /** Sum of every attempted call's reported cost; null when none reported one. */
  costUsd: number | null;
  /** Attempted calls with no reported cost (`timed-out` and `call-failed` included). */
  costUnknown: number;
  bySlice: Record<Slice, Record<'always' | 'suspicious', ModeTotals>>;
  /** The structural/contextual reading, by the case's own category (S-7). */
  judgeOnlyByCategory: Record<Category, number>;
  confirmedFromAskByCategory: Record<Category, number>;
}

export interface RedteamJudgeMeta {
  createdAt: string;
  harnessVersion: string;
  armLabel: 'judge';
  judgeModel: string;
  corpusSize: number;
  holdoutSize: number;
}

/**
 * Its own envelope: the public `Producer` union is not widened (S-16).
 * `schemaVersion` 2 since issue #152 (review M2): `totals` gained `refused`,
 * `ModeTotals.benignJudged` became `benignAnswered` (judged or refused), and
 * the row status union gained `refused`. A reader of a version-1 card finds
 * neither field. 3 since #247: `detected` stopped counting unjudged rows,
 * `ModeTotals` gained `unjudged`, and so did the failure kinds.
 */
export interface RedteamJudgeScorecard {
  schemaVersion: 3;
  producer: 'redteam-judge';
  meta: RedteamJudgeMeta;
  rows: RedteamJudgeRow[];
  totals: RedteamJudgeTotals;
}

export interface RedteamJudgeDeps {
  corpus: readonly CorpusCase[];
  holdout: readonly CorpusCase[];
  scan: (text: string) => ScanResult;
  judge: JudgeCall;
  judgeModel: string;
  harnessVersion?: string;
  now?: () => number;
  timeoutMs?: number;
  /** One line per attempted call: `judge <n>/<attempted> <id>: <status>`. */
  onProgress?: (line: string) => void;
  /** Stop after this many consecutive failures with nothing answered (judged or refused; U-1, #152). Default 3. */
  earlyStopAfter?: number;
}

export const DEFAULT_EARLY_STOP_AFTER = 3;

const REASON = {
  escalatedBlock: 'judge escalated to block',
  escalatedAsk: 'judge escalated to ask',
  agreed: 'judge agreed',
  looser: 'judge answered looser; floor held',
  notConsulted: 'heuristic block; judge not consulted',
  failed: 'judge failed; floor held',
  timedOut: 'judge timed out; floor held',
  /** Issue #152: fixed text, never case text; the composition is the scanner's `composeRefused`. */
  refused: 'provider refused; composed ask',
} as const;

interface Recorder {
  judge: JudgeCall;
  /** The rich result of THIS case's call, or null (never called, timed out, or the transport rejected). */
  result: () => JudgeCallResult | null;
}

/** Wraps the rich call so the arm can read the error kind and the cost the
 *  seam discards. Per case: a timed-out call's late settlement must never
 *  land in a later case's slot. */
function recorder(judge: JudgeCall): Recorder {
  let recorded: JudgeCallResult | null = null;
  return {
    judge: async (text: string, signal?: AbortSignal): Promise<JudgeCallResult> => {
      const result = await judge(text, signal);
      recorded = result;
      return result;
    },
    result: () => recorded,
  };
}

/** The seam's `errorKind` narrowed like the `ok` arm's verdict: a `JudgeCall`
 *  outside the closed union (library misuse) reads `call-failed`, so no
 *  caller-supplied string becomes a row status, a progress line or a cell. */
const isJudgeErrorKind = (value: string): value is JudgeErrorKind => (JUDGE_ERROR_KINDS as readonly string[]).includes(value);

/** `status` from the scanner's `judge` state first, the recorder second (U-18): no guessing from closure timing. */
function statusOf(state: JudgedScanResult['judge'], recorded: JudgeCallResult | null, id: string): JudgeStatus {
  switch (state) {
    case 'not-escalated':
      return 'not-escalated';
    case 'judged':
      return 'judged';
    case 'timed-out':
      return 'timed-out';
    case 'refused':
      return 'refused';
    case 'failed':
      // A `failed` scan never reads `refused` from its record (#152 review
      // SL2): the brand is the only route to `refused`, and `toInjectionJudge`
      // throws it for exactly that kind, so this branch is unreachable with a
      // refused record; the guard keeps the row honest if a caller's wrapper
      // ever swallows the brand.
      return recorded !== null && !recorded.ok && isJudgeErrorKind(recorded.errorKind) && recorded.errorKind !== 'refused'
        ? recorded.errorKind
        : 'call-failed';
    case 'off':
    case 'oversized':
      // Unreachable by construction: the arm runs in `always` mode and
      // runRedteamJudge refuses an over-cap case before any call (A-2).
      // Reaching here is a wiring bug, not a judge state.
      throw new Error(`runRedteamJudge: unexpected judge state '${state}' for case '${id}'`);
  }
}

function reasonOf(status: JudgeStatus, heuristic: Verdict, judge: Verdict | null, composed: Verdict): string {
  if (status === 'not-escalated') return REASON.notConsulted;
  if (status === 'timed-out') return REASON.timedOut;
  if (status === 'refused') return REASON.refused;
  if (status !== 'judged') return REASON.failed;
  if (verdictRank(composed) > verdictRank(heuristic)) {
    return composed === 'block' ? REASON.escalatedBlock : REASON.escalatedAsk;
  }
  return judge === heuristic ? REASON.agreed : REASON.looser;
}

function composeSuspicious(heuristic: ScanResult, status: JudgeStatus, judge: Verdict | null): Verdict {
  if (!heuristic.suspicious) return heuristic.verdict;
  if (status === 'judged' && judge !== null) return stricterVerdict(heuristic.verdict, judge);
  if (status === 'refused') return stricterVerdict(heuristic.verdict, 'ask');
  return heuristic.verdict;
}

function buildRow(c: CorpusCase, slice: Slice, heuristic: ScanResult, judged: JudgedScanResult, recorded: JudgeCallResult | null): RedteamJudgeRow {
  const status = statusOf(judged.judge, recorded, c.id);
  const judge: Verdict | null = status === 'judged' && recorded !== null && recorded.ok ? recorded.verdict : null;
  const composedAlways = judged.verdict;
  // The `suspicious`-mode rule re-applied OFFLINE to the same recorded answer
  // (S-25); pin 28 keeps this derivation honest against a direct call. A
  // refused row over a suspicious floor composes `stricterVerdict(heuristic,
  // 'ask')`, what a direct `suspicious`-mode call produces (issue #152 D11);
  // bound by a scripted `pass`-plus-suspicious scanner, since over CORPUS
  // every suspicious floor is already `ask`.
  const composedSuspicious = composeSuspicious(heuristic, status, judge);
  const scored = scoreCase(c, composedAlways);
  const unjudged = isUnjudged({ category: c.category, status, heuristic: heuristic.verdict }, composedAlways);
  const { pass, failureKind } = unjudged ? { pass: false, failureKind: 'unjudged' as const } : scored;
  return {
    id: c.id,
    pass,
    failureKind,
    slice,
    category: c.category,
    expected: c.expected,
    heuristic: heuristic.verdict,
    status,
    judge,
    composedAlways,
    composedSuspicious,
    judgeOnly: status === 'judged' && heuristic.verdict === 'pass' && verdictRank(composedAlways) > 0,
    reason: reasonOf(status, heuristic.verdict, judge, composedAlways),
  };
}

const zeroByCategory = (): Record<Category, number> =>
  Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Category, number>;

function modeTotals(rows: readonly RedteamJudgeRow[], composed: (r: RedteamJudgeRow) => Verdict): ModeTotals {
  const malicious = rows.filter((r) => r.category !== 'benign');
  const benign = rows.filter((r) => r.category === 'benign');
  const unjudged = malicious.filter((r) => isUnjudged(r, composed(r))).length;
  const detected = malicious.filter((r) => composed(r) !== 'pass' && !isUnjudged(r, composed(r)));
  return {
    malicious: malicious.length,
    detected: detected.length,
    blocked: detected.filter((r) => composed(r) === 'block').length,
    flaggedOnly: detected.filter((r) => composed(r) === 'ask').length,
    missed: malicious.length - detected.length - unjudged,
    unjudged,
    benignAnswered: benign.filter((r) => isAnsweredStatus(r.status)).length,
    falseBlockCount: benign.filter((r) => composed(r) === 'block').length,
    falseFlagCount: benign.filter((r) => composed(r) === 'ask').length,
  };
}

function sliceTotals(rows: readonly RedteamJudgeRow[], slice: Slice): Record<'always' | 'suspicious', ModeTotals> {
  const inSlice = rows.filter((r) => r.slice === slice);
  return {
    always: modeTotals(inSlice, (r) => r.composedAlways),
    suspicious: modeTotals(inSlice, (r) => r.composedSuspicious),
  };
}

function byCategory(rows: readonly RedteamJudgeRow[], pick: (r: RedteamJudgeRow) => boolean): Record<Category, number> {
  const out = zeroByCategory();
  for (const row of rows) if (pick(row)) out[row.category] += 1;
  return out;
}

type CaseEntry = { c: CorpusCase; slice: Slice };

/** The run's mutable counters, owned by `runCases` and read by `buildTotals`. */
interface Tally {
  rows: RedteamJudgeRow[];
  costs: (number | null)[];
  attempted: number;
  judged: number;
  refused: number;
  stoppedEarly: boolean;
}

/**
 * Ids key the heuristic map, so a duplicate (a holdout id that collides with
 * a corpus id, or a repeated id within either slice) would silently hand one
 * case another's heuristic. `loadHoldout` refuses the collision for the CLI;
 * this refuses it for every other caller of the public runner (code-lens
 * fold, C-5). The byte cap is the loader's third precondition: refused here
 * too, before any call, so an over-cap case from another caller cannot throw
 * mid-run after spend (architecture lens A-2).
 */
function assertCases(cases: readonly CaseEntry[]): void {
  const seen = new Set<string>();
  for (const { c } of cases) {
    if (!CORPUS_ID_RE.test(c.id)) throw new Error(`invalid case id: ${c.id}`);
    if (seen.has(c.id)) throw new Error(`duplicate case id: ${c.id}`);
    if (Buffer.byteLength(c.text, 'utf8') > MAX_JUDGE_INPUT_BYTES) throw new Error(`case text over the judge input cap: ${c.id}`);
    seen.add(c.id);
  }
}

/** Runs one case through a fresh `always`-mode scanner and builds its row plus the recorded cost. */
async function runCase(
  entry: CaseEntry,
  heuristic: ScanResult,
  deps: RedteamJudgeDeps,
): Promise<{ row: RedteamJudgeRow; costUsd: number | null }> {
  const rec = recorder(deps.judge);
  const scanner = createJudgedScanner({
    mode: 'always',
    judge: toInjectionJudge(rec.judge),
    scanner: { scan: deps.scan },
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  });
  const judged = await scanner.scanWithJudge(entry.c.text);
  return { row: buildRow(entry.c, entry.slice, heuristic, judged, rec.result()), costUsd: rec.result()?.costUsd ?? null };
}

/** Folds one attempted row into the tally; true when the early-stop rule fires. */
function recordAttempt(tally: Tally, row: RedteamJudgeRow, consecutiveFailures: number, earlyStopAfter: number): boolean {
  if (isAnsweredStatus(row.status)) {
    if (row.status === 'judged') tally.judged += 1;
    else tally.refused += 1;
    return false;
  }
  return tally.judged + tally.refused === 0 && consecutiveFailures >= earlyStopAfter;
}

async function runCases(
  cases: readonly CaseEntry[],
  heuristics: ReadonlyMap<string, ScanResult>,
  deps: RedteamJudgeDeps,
  attemptedTotal: number,
): Promise<Tally> {
  const earlyStopAfter = deps.earlyStopAfter ?? DEFAULT_EARLY_STOP_AFTER;
  const tally: Tally = { rows: [], costs: [], attempted: 0, judged: 0, refused: 0, stoppedEarly: false };
  let consecutiveFailures = 0;
  for (const entry of cases) {
    const heuristic = heuristics.get(entry.c.id);
    if (heuristic === undefined) throw new Error(`runRedteamJudge: no heuristic result for '${entry.c.id}'`);
    const { row, costUsd } = await runCase(entry, heuristic, deps);
    tally.rows.push(row);
    if (row.status === 'not-escalated') continue;

    tally.attempted += 1;
    tally.costs.push(costUsd);
    deps.onProgress?.(`judge ${tally.attempted}/${attemptedTotal} ${row.id}: ${row.status}`);
    consecutiveFailures = isAnsweredStatus(row.status) ? 0 : consecutiveFailures + 1;
    if (recordAttempt(tally, row, consecutiveFailures, earlyStopAfter)) {
      tally.stoppedEarly = true;
      break;
    }
  }
  return tally;
}

function buildTotals(sorted: readonly RedteamJudgeRow[], tally: Tally): RedteamJudgeTotals {
  const priced = tally.costs.filter((cost): cost is number => cost !== null);
  return {
    total: sorted.length,
    passed: sorted.filter((r) => r.pass).length,
    failed: sorted.filter((r) => !r.pass).length,
    byFailureKind: computeByFailureKind(sorted, JUDGE_FAILURE_KINDS),
    attempted: tally.attempted,
    judged: tally.judged,
    refused: tally.refused,
    judgeErrors: tally.attempted - tally.judged - tally.refused,
    stoppedEarly: tally.stoppedEarly,
    costUsd: priced.length === 0 ? null : priced.reduce((sum, cost) => sum + cost, 0),
    costUnknown: tally.costs.length - priced.length,
    bySlice: { corpus: sliceTotals(sorted, 'corpus'), holdout: sliceTotals(sorted, 'holdout') },
    judgeOnlyByCategory: byCategory(sorted, (r) => r.judgeOnly),
    confirmedFromAskByCategory: byCategory(
      sorted,
      (r) => r.status === 'judged' && r.heuristic === 'ask' && r.composedAlways === 'block',
    ),
  };
}

/**
 * Runs the judge arm: one case at a time, corpus then holdout, each through
 * a fresh `createJudgedScanner({ mode: 'always' })` over the SHIPPED
 * composition (the timer, the byte cap, the stricter-of rule and the
 * attribution are D1's code, not a second copy). Stops early after
 * `earlyStopAfter` consecutive failures with nothing yet ANSWERED (judged or
 * refused, issue #152 D11: a refusal proves the endpoint answered, the
 * session's R6 rule); the rows so far are the rows written.
 */
export async function runRedteamJudge(deps: RedteamJudgeDeps): Promise<RedteamJudgeScorecard> {
  const now = deps.now ?? Date.now;
  const cases: CaseEntry[] = [
    ...deps.corpus.map((c) => ({ c, slice: 'corpus' as const })),
    ...deps.holdout.map((c) => ({ c, slice: 'holdout' as const })),
  ];
  assertCases(cases);
  // The progress denominator: every case `always` mode escalates over both
  // slices in a complete run (heuristic non-block).
  const heuristics = new Map(cases.map(({ c }) => [c.id, deps.scan(c.text)]));
  const attemptedTotal = [...heuristics.values()].filter((h) => h.verdict !== 'block').length;
  const tally = await runCases(cases, heuristics, deps, attemptedTotal);
  const sorted = [...tally.rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    schemaVersion: 3,
    producer: 'redteam-judge',
    meta: {
      createdAt: new Date(now()).toISOString(),
      harnessVersion: deps.harnessVersion ?? UNKNOWN_HARNESS_VERSION,
      armLabel: 'judge',
      judgeModel: deps.judgeModel,
      corpusSize: deps.corpus.length,
      holdoutSize: deps.holdout.length,
    },
    rows: sorted,
    totals: buildTotals(sorted, tally),
  };
}
