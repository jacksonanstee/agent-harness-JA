import { PRICE_TABLE, priceModelUsage } from '../../internal/pricing.js';
import type { PriceRates } from '../../internal/pricing.js';
import type { RedactResult } from '../../security/index.js';
import { cleanForScorecard, computeByFailureKind, UNKNOWN_HARNESS_VERSION } from '../scorecard/index.js';
import type { ScorecardEnvelope, ScorecardRowCore, ScorecardTotalsCore } from '../scorecard/index.js';
import { buildBrief } from './brief.js';
import type { CorpusItem } from './corpus.js';
import { parseFindings, scoreFindings } from './oracle.js';
import type { Finding } from './oracle.js';

/** The three reviewers, dearest first. */
export const ARMS = ['claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6'] as const;
/** Without a price list from its server the CLI charges an arm it does not know at this model's rates (#243). */
const CLI_FALLBACK_PRICE = 'claude-opus-5-6';

export const REVIEW_MAX_TURNS = 40;

function usd(model: string, tokens: { write: number; read: number; output: number }): number {
  const cost = priceModelUsage([
    { model, inputTokens: 0, outputTokens: tokens.output, cacheReadInputTokens: tokens.read, cacheCreationInputTokens: tokens.write, webSearchRequests: 0, sdkCostUsd: null },
  ]);
  if (cost === null) throw new Error(`no price for ${model}`);
  return cost;
}

/**
 * The CLI's own dollar cap for one review: the same token allowance for every
 * arm when the CLI charges at list (at Opus rates Sonnet gets half). One
 * shared figure cut the dearest model off
 * early in the first paid run, because the CLI had started to charge it at list (#244).
 */
export const reviewCapUsd = (model: string): number => usd(model, { write: 90_000, read: 1_500_000, output: 30_000 });

/** One turn can be in flight when the cap is reached: at most the CLI's 200k context written afresh, and its 32k output limit. */
const TURN_IN_FLIGHT = { write: 200_000, read: 0, output: 32_000 };

const RATES = ['inputUsdPerMTok', 'outputUsdPerMTok', 'cacheWriteUsdPerMTok', 'cacheReadUsdPerMTok'] as const satisfies readonly (keyof PriceRates)[];

/** The most one review can cost at list price: the cap, stretched if the CLI undercharges this arm, plus the turn in flight. */
export function worstCaseReviewUsd(model: string): number {
  const inFlight = usd(model, TURN_IN_FLIGHT);
  const row = PRICE_TABLE.find((r) => r.model === model);
  const base = PRICE_TABLE.find((r) => r.model === CLI_FALLBACK_PRICE);
  if (row === undefined || base === undefined) throw new Error(`no price for ${model}`);
  return reviewCapUsd(model) * Math.max(1, ...RATES.map((k) => row[k] / base[k])) + inFlight;
}

const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

/** One item on every arm. */
export const roundWorstCaseUsd = (arms: readonly string[] = ARMS): number => sum(arms.map(worstCaseReviewUsd));

export interface ReviewRequest {
  model: string;
  prompt: string;
  /** The exported tree: the reviewer's working directory, and the only place it may read. */
  tree: string;
  maxTurns: number;
  capUsd: number;
}

export interface ReviewReply {
  /** Null when the review ended at a limit with no answer. */
  text: string | null;
  subtype: string;
  /** At list price from the harness's own table; null when it cannot be priced. */
  pricedCostUsd: number | null;
  sdkCostUsd: number | null;
  numTurns: number | null;
  /** False when a fallback, or any model but the one asked for, gave the answer. */
  rightModel: boolean;
}

export interface ReviewCatchDeps {
  /** Rejects when the review did not happen (bad key, unknown model, lost child). */
  review: (request: ReviewRequest) => Promise<ReviewReply>;
  openTree: (item: CorpusItem) => { path: string; close: () => void };
  redactSecrets?: (text: string) => RedactResult;
  now?: () => number;
  harnessVersion?: string;
  onProgress?: (line: string) => void;
  /** Called just before each review. A start with no row after it is a review that was cut off, and may have cost up to its worst case. */
  onStart?: (start: { started: string; at: string; worstCaseUsd: number }) => void;
  /** Called with each row as it lands, so a run that dies keeps what it paid for. */
  onRow?: (row: ReviewRow) => void;
}

export const REVIEW_FAILURE_KINDS = ['review-error', 'no-answer', 'wrong-model', 'missed', 'false-alarm'] as const;
export type ReviewFailureKind = (typeof REVIEW_FAILURE_KINDS)[number];

/** One review. `pass`: every defect caught, or nothing reported on a clean item. */
export type ReviewRow = ScorecardRowCore<ReviewFailureKind> & {
  item: string;
  model: string;
  sample: number;
  reason: string | null;
  located: string[];
  caught: string[];
  otherFindings: number;
  findings: Finding[];
  volatile: { pricedCostUsd: number | null; sdkCostUsd: number | null; numTurns: number | null; durationMs: number; resultSubtype: string | null };
};

export interface ArmSummary {
  model: string;
  /** Only complete rounds count, so this is the same for every arm. */
  reviews: number;
  /** Defects found by file and lines, whatever class was given. */
  located: number;
  /** Defects found by file, lines and class. */
  catches: number;
  possible: number;
  /** Findings at no known defect, on every item. Unchecked, so not a false-alarm count. */
  otherFindings: number;
  /** Clean reviews that reported anything. */
  cleanFlagged: number;
  cleanReviews: number;
  /** Reviews that gave no usable answer, or another model's. They count as zero catches. */
  noAnswer: number;
  /** Null when any counted review could not be priced: never a partial sum. */
  costUsd: number | null;
  costPerCatchUsd: number | null;
}

export interface ReviewCatchMeta {
  createdAt: string;
  harnessVersion: string;
  samples: number;
  items: string[];
  maxTotalUsd: number;
  /** What the budget check counted: the list price, or the worst case where there was none. */
  chargedUsd: number;
  /** Why the run ended before its plan did, or null. */
  stopped: string | null;
}

export type ReviewCatchScorecard = ScorecardEnvelope<ReviewCatchMeta, ReviewRow, ScorecardTotalsCore<ReviewFailureKind>> & { arms: ArmSummary[] };

export interface ReviewCatchOptions {
  items: readonly CorpusItem[];
  samples: number;
  maxTotalUsd: number;
}

function summarise(model: string, rows: readonly ReviewRow[], items: readonly CorpusItem[]): ArmSummary {
  const mine = rows.filter((r) => r.model === model);
  const itemOf = (row: ReviewRow): CorpusItem | undefined => items.find((i) => i.id === row.item);
  const clean = mine.filter((r) => itemOf(r)?.kind === 'clean');
  const costs = mine.map((r) => r.volatile.pricedCostUsd).filter((c): c is number => c !== null);
  const costUsd = costs.length === mine.length ? sum(costs) : null;
  const catches = sum(mine.map((r) => r.caught.length));
  return {
    model,
    reviews: mine.length,
    located: sum(mine.map((r) => r.located.length)),
    catches,
    possible: sum(mine.map((r) => itemOf(r)?.defects.length ?? 0)),
    otherFindings: sum(mine.map((r) => r.otherFindings)),
    cleanFlagged: clean.filter((r) => r.otherFindings > 0).length,
    cleanReviews: clean.length,
    noAnswer: mine.filter((r) => r.failureKind === 'no-answer' || r.failureKind === 'wrong-model').length,
    costUsd,
    costPerCatchUsd: costUsd === null || catches === 0 ? null : costUsd / catches,
  };
}

function failureOf(item: CorpusItem, reply: ReviewReply, answered: boolean, caught: number, otherFindings: number): ReviewFailureKind | null {
  if (!reply.rightModel) return 'wrong-model';
  if (!answered) return 'no-answer';
  if (caught < item.defects.length) return 'missed';
  return item.kind === 'clean' && otherFindings > 0 ? 'false-alarm' : null;
}

/**
 * Every item on every arm, `samples` times. A round is one item on all arms:
 * the arms take turns inside it, only complete rounds are compared, and before
 * each review the worst case of the rest of its round must fit the budget. So
 * a stop leaves every arm with the same reviews.
 */
export async function runReviewCatch(deps: ReviewCatchDeps, opts: ReviewCatchOptions): Promise<ReviewCatchScorecard> {
  const now = deps.now ?? Date.now;
  const clean = (text: string): string => cleanForScorecard(text, deps.redactSecrets);
  const prompt = buildBrief();
  const createdAt = new Date(now()).toISOString();
  const rounds = Array.from({ length: opts.samples }, (_, s) => opts.items.map((item) => ({ item, sample: s + 1 }))).flat();
  const rows: ReviewRow[] = [];
  const complete: ReviewRow[] = [];
  let chargedUsd = 0;
  let failedInARow = 0;
  let stopped: string | null = null;

  const reviewOnce = async (item: CorpusItem, sample: number, model: string, tree: string): Promise<ReviewRow> => {
    const startedAt = now();
    const base = { id: `${item.id}/s${sample}/${model}`, item: item.id, model, sample };
    deps.onStart?.({ started: base.id, at: new Date(startedAt).toISOString(), worstCaseUsd: worstCaseReviewUsd(model) });
    let reply: ReviewReply;
    try {
      reply = await deps.review({ model, prompt, tree, maxTurns: REVIEW_MAX_TURNS, capUsd: reviewCapUsd(model) });
    } catch (cause: unknown) {
      const reason = clean(cause instanceof Error ? cause.message : String(cause));
      const volatile = { pricedCostUsd: null, sdkCostUsd: null, numTurns: null, durationMs: now() - startedAt, resultSubtype: null };
      return { ...base, pass: false, failureKind: 'review-error', reason, located: [], caught: [], otherFindings: 0, findings: [], volatile };
    }
    const parsed = reply.text === null ? null : parseFindings(reply.text);
    // Read takes absolute paths, so a finding may name the file by one.
    const inTree = (file: string): string => (file.startsWith(`${tree}/`) ? file.slice(tree.length + 1) : file);
    const findings = reply.rightModel ? (parsed ?? []).map((f) => ({ ...f, file: inTree(f.file) })) : [];
    const score = scoreFindings(findings, item);
    const failureKind = failureOf(item, reply, parsed !== null, score.caught.length, score.otherFindings);
    return {
      ...base,
      ...score,
      pass: failureKind === null,
      failureKind,
      reason: failureKind === 'no-answer' && reply.text !== null ? clean(reply.text.slice(-300)) : null,
      findings: findings.map((f) => ({ ...f, file: clean(f.file), class: clean(f.class), summary: clean(f.summary) })),
      volatile: { pricedCostUsd: reply.pricedCostUsd, sdkCostUsd: reply.sdkCostUsd, numTurns: reply.numTurns, durationMs: now() - startedAt, resultSubtype: clean(reply.subtype) },
    };
  };

  for (const [index, { item, sample }] of rounds.entries()) {
    const round: ReviewRow[] = [];
    let tree: { path: string; close: () => void } | null = null;
    try {
      for (const [at, model] of ARMS.entries()) {
        const need = roundWorstCaseUsd(ARMS.slice(at));
        if (chargedUsd + need > opts.maxTotalUsd) {
          stopped = `budget: $${chargedUsd.toFixed(2)} counted so far, and the next step could cost $${need.toFixed(2)}, over the $${opts.maxTotalUsd.toFixed(2)} limit`;
          break;
        }
        tree ??= deps.openTree(item);
        const row = await reviewOnce(item, sample, model, tree.path);
        chargedUsd += row.volatile.pricedCostUsd ?? worstCaseReviewUsd(model);
        rows.push(row);
        round.push(row);
        deps.onRow?.(row);
        deps.onProgress?.(
          `[${index + 1}/${rounds.length}] ${row.id}: ${row.failureKind ?? 'pass'}, caught ${row.caught.length}/${item.defects.length}, other findings ${row.otherFindings}, counted $${chargedUsd.toFixed(2)}`,
        );
        // The round can no longer be compared, so the other arms are not paid for.
        if (row.failureKind === 'review-error') break;
      }
    } finally {
      tree?.close();
    }
    if (stopped !== null) break;
    if (round.length === ARMS.length && round.every((r) => r.failureKind !== 'review-error')) {
      complete.push(...round);
      failedInARow = 0;
    } else {
      failedInARow += 1;
      if (failedInARow === 2) {
        stopped = 'two rounds in a row failed; see the review-error rows';
        break;
      }
    }
  }

  const passed = rows.filter((r) => r.pass).length;
  return {
    schemaVersion: 1,
    producer: 'review-catch',
    meta: { createdAt, harnessVersion: deps.harnessVersion ?? UNKNOWN_HARNESS_VERSION, samples: opts.samples, items: opts.items.map((i) => i.id), maxTotalUsd: opts.maxTotalUsd, chargedUsd, stopped },
    rows,
    totals: { total: rows.length, passed, failed: rows.length - passed, byFailureKind: computeByFailureKind(rows, REVIEW_FAILURE_KINDS) },
    arms: ARMS.map((model) => summarise(model, complete, opts.items)),
  };
}
