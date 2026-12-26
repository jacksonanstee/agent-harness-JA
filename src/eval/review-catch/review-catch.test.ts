import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { PRICE_TABLE } from '../../internal/pricing.js';
import {
  ARMS,
  buildBrief,
  MAX_FINDING_LINES,
  parseCorpus,
  parseFindings,
  reviewCapUsd,
  roundWorstCaseUsd,
  runReviewCatch,
  scoreFindings,
  toReviewCatchMarkdown,
  worstCaseReviewUsd,
} from './index.js';
import type { CorpusItem, Finding, ReviewCatchDeps, ReviewReply, ReviewRequest } from './index.js';

const RAW = readFileSync('eval/review-catch/corpus.json', 'utf8');
const ITEMS = parseCorpus(RAW);
const item = (id: string): CorpusItem => {
  const found = ITEMS.find((i) => i.id === id);
  if (found === undefined) throw new Error(`no item ${id}`);
  return found;
};
const wire = (findings: unknown): string => `Notes first.\n\`\`\`json\n${JSON.stringify({ findings })}\n\`\`\``;
const right = (i: CorpusItem): Finding[] =>
  i.defects.map((d) => ({ file: d.file, startLine: d.startLine, endLine: d.endLine, class: d.classes[0] ?? '', summary: 's' }));
const reply = (over: Partial<ReviewReply> = {}): ReviewReply => ({
  text: wire([]), subtype: 'success', pricedCostUsd: 0.5, sdkCostUsd: 0.5, numTurns: 3, rightModel: true, ...over,
});

/** A runner over fakes: `answer` decides each reply, and every request and tree is recorded. */
function harness(answer: (i: CorpusItem, r: ReviewRequest) => ReviewReply) {
  const requests: Array<{ item: string; model: string }> = [];
  const open: string[] = [];
  let current: CorpusItem | null = null;
  const deps: ReviewCatchDeps = {
    openTree: (i) => {
      current = i;
      open.push(i.id);
      return { path: '/tree', close: () => void open.pop() };
    },
    review: (r) => {
      if (current === null) throw new Error('no tree');
      requests.push({ item: current.id, model: r.model });
      return Promise.resolve(answer(current, r));
    },
    now: () => 0,
  };
  return { deps, requests, open };
}

describe('corpus', () => {
  it('holds 7 defect items and 2 clean ones, each tied to a full commit id', () => {
    expect(ITEMS.map((i) => i.kind).sort()).toEqual([...Array<string>(2).fill('clean'), ...Array<string>(7).fill('defect')]);
    for (const i of ITEMS) expect(i.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(ITEMS.flatMap((i) => i.defects)).toHaveLength(8);
  });

  const broken = (change: (first: Record<string, unknown>, all: Record<string, unknown>[]) => void): string => {
    const doc = JSON.parse(RAW) as { items: Record<string, unknown>[] };
    change(doc.items[0] ?? {}, doc.items);
    return JSON.stringify(doc);
  };
  it.each([
    ['no commit', broken((i) => delete i.commit), /commit/],
    ['a short commit', broken((i) => (i.commit = '0f6342b')), /commit/],
    ['a defect item with no defect', broken((i) => (i.defects = [])), /defect/],
    ['a clean item with no record of the check', broken((_, all) => delete all[7]?.checked), /checked/],
    ['a repeated id', broken((i, all) => (i.id = all[1]?.id)), /repeated/],
    ['a class outside the list', broken((i) => ((i.defects as Array<{ classes: string[] }>)[0]!.classes = ['nope'])), /class/],
    ['a path out of the tree', broken((i) => ((i.defects as Array<{ file: string }>)[0]!.file = '../x.ts')), /file/],
    ['a backwards range', broken((i) => ((i.defects as Array<{ endLine: number }>)[0]!.endLine = 1)), /line/],
  ])('refuses %s', (_name, text, message) => {
    expect(() => parseCorpus(text)).toThrow(message);
  });
});

describe('scoring', () => {
  const one = item('stale-lock-takeover');
  const good = right(one)[0] as Finding;

  it('a correct finding is a catch', () => {
    expect(scoreFindings([good], one)).toEqual({ located: ['d1'], caught: ['d1'], otherFindings: 0 });
    expect(scoreFindings([{ ...good, file: `./${good.file}`, startLine: 227, endLine: 230 }], one).caught).toEqual(['d1']);
  });

  it.each([
    ['another file', { file: 'src/other.ts' }],
    ['lines just before', { startLine: 200, endLine: 207 }],
    ['lines just after', { startLine: 228, endLine: 230 }],
    ['a range too wide to mean anything', { startLine: 200, endLine: 200 + MAX_FINDING_LINES }],
  ])('a finding with %s is not a catch, only one more unchecked finding', (_name, change) => {
    expect(scoreFindings([{ ...good, ...change }], one)).toEqual({ located: [], caught: [], otherFindings: 1 });
  });

  it('the right place with another class is located, not caught, and not an extra finding', () => {
    expect(scoreFindings([{ ...good, class: 'other-logic' }], one)).toEqual({ located: ['d1'], caught: [], otherFindings: 0 });
  });

  it('the same defect reported twice is one catch and nothing else', () => {
    expect(scoreFindings([good, good], one)).toEqual({ located: ['d1'], caught: ['d1'], otherFindings: 0 });
  });

  it('both defects of the item that has two count', () => {
    const two = item('withhold-reverted');
    expect(scoreFindings(right(two), two)).toEqual({ located: ['d1', 'd2'], caught: ['d1', 'd2'], otherFindings: 0 });
  });

  it('reads the last json block, and tells "nothing found" from "no answer"', () => {
    expect(parseFindings(`${wire([good])}\n${wire([])}`)).toEqual([]);
    expect(parseFindings(wire([good]))).toEqual([good]);
    expect(parseFindings(JSON.stringify({ findings: [good] }))).toEqual([good]);
    // JSON leaves out an undefined key: a finding on one line may omit endLine.
    expect(parseFindings(wire([{ ...good, endLine: undefined }]))).toEqual([{ ...good, endLine: good.startLine }]);
    for (const bad of ['', 'I found nothing.', wire('x'), wire([{ file: 'a.ts' }]), wire([{ ...good, startLine: 'x' }])]) {
      expect(parseFindings(bad), bad).toBeNull();
    }
  });
});

describe('the brief', () => {
  const brief = buildBrief();
  it('asks whether the system allows the probe on its own (#140)', () => {
    expect(brief).toContain('does the system already allow this on its own?');
  });
  it('gives away no count, item, commit or location', () => {
    expect(brief).not.toMatch(/\b(one|two|three|seven|\d+) (defects?|bugs?|problems?)\b/i);
    for (const i of ITEMS) {
      for (const secret of [i.id, i.commit.slice(0, 7), `#${i.pr}`, ...i.defects.map((d) => d.file)]) expect(brief).not.toContain(secret);
    }
  });
});

describe('worst case', () => {
  // Re-derived here from the table: the cap is this arm's list price, stretched by as much as the CLI undercharges when it bills at Opus rates, and one turn
  // (a full 200k context written again, 32k out) can still be in flight when the cap is reached.
  it.each(ARMS)('%s: its cap at the lowest CLI charge, plus one full turn', (model) => {
    const row = PRICE_TABLE.find((r) => r.model === model)!;
    const opus = PRICE_TABLE.find((r) => r.model === 'claude-opus-5-6')!;
    const factor = Math.max(1, row.inputUsdPerMTok / opus.inputUsdPerMTok, row.outputUsdPerMTok / opus.outputUsdPerMTok, row.cacheWriteUsdPerMTok / opus.cacheWriteUsdPerMTok, row.cacheReadUsdPerMTok / opus.cacheReadUsdPerMTok);
    expect(worstCaseReviewUsd(model)).toBeCloseTo(reviewCapUsd(model) * factor + 0.2 * row.cacheWriteUsdPerMTok + 0.032 * row.outputUsdPerMTok, 10);
  });
  // The figures the ADR and the owner's commands state.
  it('caps each model at the same token allowance, at its own list price, and is $12.565 for one item on all models; a finding may span 60 lines', () => {
    // 90k cache write, 1.5M cache read, 30k output.
    expect(ARMS.map((m) => Number(reviewCapUsd(m).toFixed(6)))).toEqual([2.4, 1.35, 0.675]);
    expect(roundWorstCaseUsd()).toBeCloseTo(12.565, 10);
    expect(MAX_FINDING_LINES).toBe(60);
  });
  it('a model with no price cannot be planned', () => {
    expect(() => worstCaseReviewUsd('claude-unknown')).toThrow(/no price/);
  });
});

describe('runReviewCatch', () => {
  const big = 1_000;

  it('runs every item on every arm, in turn, and reports catches, other findings and cost per catch', async () => {
    const h = harness((i, r) => reply({ text: wire(r.model === 'claude-fable-5-2' ? right(i) : i.kind === 'clean' ? [{ file: 'a.ts', startLine: 1, endLine: 1, class: 'race', summary: 's' }] : []), pricedCostUsd: r.model === 'claude-fable-5-2' ? 1 : 0.25 }));
    const card = await runReviewCatch(h.deps, { items: ITEMS, samples: 2, maxTotalUsd: big });
    expect(h.requests.slice(0, 6).map((r) => r.model)).toEqual([...ARMS, ...ARMS]);
    expect(card.rows).toHaveLength(9 * 2 * 3);
    expect(card.arms).toEqual([
      { model: 'claude-fable-5-2', reviews: 18, located: 16, catches: 16, possible: 16, otherFindings: 0, cleanFlagged: 0, cleanReviews: 4, noAnswer: 0, costUsd: 18, costPerCatchUsd: 18 / 16 },
      { model: 'claude-opus-5-6', reviews: 18, located: 0, catches: 0, possible: 16, otherFindings: 4, cleanFlagged: 4, cleanReviews: 4, noAnswer: 0, costUsd: 4.5, costPerCatchUsd: null },
      { model: 'claude-sonnet-5-6', reviews: 18, located: 0, catches: 0, possible: 16, otherFindings: 4, cleanFlagged: 4, cleanReviews: 4, noAnswer: 0, costUsd: 4.5, costPerCatchUsd: null },
    ]);
    expect(card.meta.stopped).toBeNull();
    expect(h.open).toEqual([]);
  });

  it('stops before a round that might not fit the budget, so the arms stay level', async () => {
    const h = harness(() => reply({ pricedCostUsd: 1 }));
    // Room for the worst case of one round on top of the 6 already spent, less a cent: two rounds run, the third does not.
    const card = await runReviewCatch(h.deps, { items: ITEMS, samples: 1, maxTotalUsd: 6 + roundWorstCaseUsd() - 0.01 });
    expect(h.requests).toHaveLength(6);
    expect(card.arms.map((a) => a.reviews)).toEqual([2, 2, 2]);
    expect(card.meta.stopped).toMatch(/budget/);
    expect(card.meta.chargedUsd).toBe(6);
  });

  it('starts nothing at all when the budget is under one round', async () => {
    const h = harness(() => reply());
    const card = await runReviewCatch(h.deps, { items: ITEMS, samples: 1, maxTotalUsd: roundWorstCaseUsd() - 0.01 });
    expect(h.requests).toEqual([]);
    expect(h.open).toEqual([]);
    expect(card.meta.stopped).toMatch(/budget/);
  });

  it('a budget of exactly one round runs that round', async () => {
    const h = harness(() => reply({ pricedCostUsd: 0 }));
    const card = await runReviewCatch(h.deps, { items: ITEMS.slice(0, 1), samples: 1, maxTotalUsd: roundWorstCaseUsd() });
    expect(h.requests).toHaveLength(3);
    expect(card.meta.stopped).toBeNull();
  });

  it('two failed rounds with a good one between them do not end the run', async () => {
    let round = 0;
    const h = harness((_, r) => {
      if (r.model === ARMS[0]) round += 1;
      if (round === 1 || round === 3) throw new Error('lost');
      return reply();
    });
    const card = await runReviewCatch(h.deps, { items: ITEMS.slice(0, 4), samples: 1, maxTotalUsd: big });
    expect(card.meta.stopped).toBeNull();
    expect(card.arms.map((a) => a.reviews)).toEqual([2, 2, 2]);
  });

  it('a finding that gives the absolute path inside the tree counts', async () => {
    const h = harness((i, r) => reply({ text: wire(right(i).map((f) => ({ ...f, file: `${r.tree}/${f.file}` }))) }));
    const card = await runReviewCatch(h.deps, { items: ITEMS.slice(0, 1), samples: 1, maxTotalUsd: big });
    expect(card.arms.map((a) => [a.catches, a.otherFindings])).toEqual([[1, 0], [1, 0], [1, 0]]);
    expect(card.rows[0]?.findings[0]?.file).toBe(ITEMS[0]?.defects[0]?.file);
  });

  it('says which review is about to start, before it starts, with its worst case', async () => {
    const log: string[] = [];
    const h = harness((_, r) => (log.push(`review ${r.model}`), reply()));
    await runReviewCatch({ ...h.deps, onStart: (s) => log.push(`${s.started} ${s.worstCaseUsd}`) }, { items: ITEMS.slice(0, 1), samples: 1, maxTotalUsd: big });
    expect(log.slice(0, 2)).toEqual([`${ITEMS[0]?.id}/s1/${ARMS[0]} ${worstCaseReviewUsd(ARMS[0])}`, `review ${ARMS[0]}`]);
  });

  it('checks again before each run: a review that overran stops the round, which is then left out', async () => {
    const h = harness(() => reply({ pricedCostUsd: 50 }));
    const card = await runReviewCatch(h.deps, { items: ITEMS, samples: 1, maxTotalUsd: 51 });
    expect(h.requests).toHaveLength(1);
    expect(card.rows).toHaveLength(1);
    expect(card.arms.map((a) => a.reviews)).toEqual([0, 0, 0]);
    expect(card.meta.chargedUsd).toBe(50);
  });

  it('charges the worst case for a review with no price, and does not invent a cost', async () => {
    const h = harness(() => reply({ pricedCostUsd: null }));
    const card = await runReviewCatch(h.deps, { items: ITEMS.slice(0, 1), samples: 1, maxTotalUsd: big });
    expect(card.meta.chargedUsd).toBeCloseTo(roundWorstCaseUsd(), 10);
    expect(card.arms.map((a) => a.costUsd)).toEqual([null, null, null]);
  });

  it('a review that fails voids its round, and two such rounds in a row end the run', async () => {
    const h = harness((_, r) => {
      if (r.model === 'claude-opus-5-6') throw new Error('model not found');
      return reply();
    });
    const card = await runReviewCatch(h.deps, { items: ITEMS, samples: 1, maxTotalUsd: big });
    expect(h.requests.map((r) => r.model)).toEqual(['claude-fable-5-2', 'claude-opus-5-6', 'claude-fable-5-2', 'claude-opus-5-6']);
    expect(card.rows.filter((r) => r.failureKind === 'review-error').map((r) => r.reason)).toEqual(['model not found', 'model not found']);
    expect(card.arms.map((a) => a.reviews)).toEqual([0, 0, 0]);
    expect(card.meta.stopped).toMatch(/failed/);
    expect(h.open).toEqual([]);
  });

  it('a round whose last review failed is left out too', async () => {
    const h = harness((_, r) => {
      if (r.model === ARMS[2]) throw new Error('lost');
      return reply();
    });
    const card = await runReviewCatch(h.deps, { items: ITEMS.slice(0, 1), samples: 1, maxTotalUsd: big });
    expect(card.arms.map((a) => a.reviews)).toEqual([0, 0, 0]);
  });

  it('counts a defect found under another class apart from one caught', async () => {
    const h = harness((i) => reply({ text: wire(right(i).map((f) => ({ ...f, class: 'data-loss' }))) }));
    const card = await runReviewCatch(h.deps, { items: ITEMS.slice(0, 1), samples: 1, maxTotalUsd: big });
    expect(card.arms.map((a) => [a.located, a.catches, a.otherFindings])).toEqual([[1, 0, 0], [1, 0, 0], [1, 0, 0]]);
    expect(card.rows[0]?.failureKind).toBe('missed');
  });

  it('no readable answer and an answer from another model both count as a review with no catch', async () => {
    const h = harness((i, r) => reply(r.model === 'claude-fable-5-2' ? { text: wire(right(i)), rightModel: false } : { text: null, subtype: 'error_max_turns' }));
    const card = await runReviewCatch(h.deps, { items: ITEMS.slice(0, 1), samples: 1, maxTotalUsd: big });
    expect(card.rows.map((r) => r.failureKind)).toEqual(['wrong-model', 'no-answer', 'no-answer']);
    expect(card.arms.map((a) => [a.reviews, a.catches, a.noAnswer])).toEqual([[1, 0, 1], [1, 0, 1], [1, 0, 1]]);
  });

  it('cleans model text before it is stored', async () => {
    const h = harness(() => reply({ text: wire([{ file: 'a\u001b[31m.ts', startLine: 1, endLine: 1, class: 'race', summary: 'x\u202Ey SECRET' }]) }));
    const card = await runReviewCatch({ ...h.deps, redactSecrets: (t) => ({ redacted: t.replace('SECRET', '[R]'), findings: [] }) as never }, { items: ITEMS.slice(0, 1), samples: 1, maxTotalUsd: big });
    expect(card.rows[0]?.findings[0]).toMatchObject({ summary: 'x y [R]' });
    expect(card.rows[0]?.findings[0]?.file).not.toContain('\u001b');
  });

  it('the report names every arm and says when a run was cut short', async () => {
    const h = harness((i) => reply({ text: wire(right(i)) }));
    const full = toReviewCatchMarkdown(await runReviewCatch(h.deps, { items: ITEMS, samples: 1, maxTotalUsd: big }));
    for (const model of ARMS) expect(full).toContain(`| ${model} | 9 | 8/8 | 8/8 | 0 | 0/2 | 0 | $4.5000 | $0.5625 |`);
    expect(full).toContain('Other findings (unchecked)');
    expect(full).not.toContain('Stopped early');
    const cut = toReviewCatchMarkdown(await runReviewCatch(h.deps, { items: ITEMS, samples: 1, maxTotalUsd: 1 }));
    expect(cut).toContain('Stopped early');
  });
});
