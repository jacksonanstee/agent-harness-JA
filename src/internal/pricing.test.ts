import { describe, expect, it } from 'vitest';

import {
  CHARS_PER_TOKEN,
  CLI_SIDE_CALL_MODELS,
  DEFAULT_EXPECTED_OUTPUT_TOKENS,
  estimateRunCostUsd,
  PRICE_MAX_AGE_DAYS,
  PRICE_TABLE,
  PRICE_TABLE_CHECKED,
  EVAL_LANE_MODELS,
  priceModelUsage,
  cacheSplitOverTotal,
  RETIRED_ROUTER_MODELS,
  stalePriceRows,
  WEB_SEARCH_USD_PER_REQUEST,
  type ModelUsageRow,
  type PriceRow,
} from './pricing.js';

const DAY_MS = 86_400_000;
/** Pinned clock: the day the table was checked. Tests never read the real clock. */
const PINNED_NOW = Date.parse('2026-11-12T00:00:00Z');

function row(model: string): PriceRow {
  const found = PRICE_TABLE.find((r) => r.model === model);
  if (found === undefined) throw new Error(`no price row for ${model}`);
  return found;
}

/** Independent re-derivation from the table row, not a hand-copied dollar figure. */
function expected(model: string, promptChars: number, turns: number, outputCount: number): number {
  const r = row(model);
  const promptSize = Math.ceil(promptChars / CHARS_PER_TOKEN);
  const perM = 1_000_000;
  return (
    (promptSize * r.cacheWriteUsdPerMTok) / perM +
    ((turns - 1) * promptSize * r.cacheReadUsdPerMTok) / perM +
    (outputCount * r.outputUsdPerMTok) / perM
  );
}

describe('PRICE_TABLE', () => {
  it('carries a pricing-page source URL and an ISO checked date on every row', () => {
    for (const r of PRICE_TABLE) {
      expect(r.source).toMatch(/^https:\/\/platform\.claude\.com\/docs\//);
      expect(r.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isNaN(Date.parse(r.checked))).toBe(false);
    }
  });

  it('is frozen at runtime, rows included', () => {
    expect(Object.isFrozen(PRICE_TABLE)).toBe(true);
    for (const r of PRICE_TABLE) expect(Object.isFrozen(r)).toBe(true);
  });

  it('prices cache writes above cache reads on every row (guards a swapped column)', () => {
    for (const r of PRICE_TABLE) expect(r.cacheWriteUsdPerMTok).toBeGreaterThan(r.cacheReadUsdPerMTok);
  });
});

describe('stalePriceRows (clock seam)', () => {
  it('passes the shipped table at the pinned clock', () => {
    expect(stalePriceRows(PINNED_NOW)).toEqual([]);
  });

  // Issue #242: every row was re-read from the page on 12/11/2026, so the one
  // shared date moved with the refresh and the pinned clock is that day.
  it('every row carries the 2026-11-12 checked date, which is the pinned clock, except the two eval-lane rows added on 23/12/2026 (#244)', () => {
    expect(PRICE_TABLE_CHECKED).toBe('2026-11-12');
    expect(Date.parse(`${PRICE_TABLE_CHECKED}T00:00:00Z`)).toBe(PINNED_NOW);
    for (const r of PRICE_TABLE) expect(r.checked, r.model).toBe(EVAL_LANE_MODELS.includes(r.model) ? '2026-12-23' : PRICE_TABLE_CHECKED);
  });

  it('flags every row once the clock passes checked + PRICE_MAX_AGE_DAYS, not before', () => {
    for (const r of PRICE_TABLE) {
      const checked = Date.parse(`${r.checked}T00:00:00Z`);
      const atLimit = checked + PRICE_MAX_AGE_DAYS * DAY_MS;
      expect(stalePriceRows(atLimit).map((s) => s.model)).not.toContain(r.model);
      expect(stalePriceRows(atLimit + DAY_MS).map((s) => s.model)).toContain(r.model);
    }
  });

  it('flags a synthetic old row in a supplied table', () => {
    const old: PriceRow = { ...row('claude-sonnet-5'), model: 'old', checked: '2020-01-01' };
    expect(stalePriceRows(PINNED_NOW, [old]).map((s) => s.model)).toEqual(['old']);
  });

  it('treats an unparseable checked date as stale, not fresh', () => {
    for (const checked of ['', 'not-a-date', '2026-13-45', '2026/10/19']) {
      const bad: PriceRow = { ...row('claude-sonnet-5'), model: 'bad', checked };
      expect(stalePriceRows(PINNED_NOW, [bad]).map((s) => s.model), checked).toEqual(['bad']);
    }
  });

  it('names a positive default output guess', () => {
    expect(DEFAULT_EXPECTED_OUTPUT_TOKENS).toBeGreaterThan(0);
  });

  it('names 120 days as the limit', () => {
    expect(PRICE_MAX_AGE_DAYS).toBe(120);
  });
});

describe('estimateRunCostUsd', () => {
  it('prices one cache write, (turns - 1) cache reads and the output, re-derived from the table', () => {
    for (const r of PRICE_TABLE) {
      const got = estimateRunCostUsd(r.model, 40_000, 5, 3_000);
      expect(got).not.toBeNull();
      expect(got as number).toBeCloseTo(expected(r.model, 40_000, 5, 3_000), 12);
    }
  });

  it('a single turn has no cache reads', () => {
    const got = estimateRunCostUsd('claude-opus-5', 8_000, 1, 0) as number;
    const r = row('claude-opus-5');
    expect(got).toBeCloseTo((2_000 * r.cacheWriteUsdPerMTok) / 1_000_000, 12);
  });

  it('cache reads are priced at the read rate, not the write rate', () => {
    const r = row('claude-fable-5');
    const one = estimateRunCostUsd(r.model, 4_000, 1, 0) as number;
    const three = estimateRunCostUsd(r.model, 4_000, 3, 0) as number;
    expect(three - one).toBeCloseTo((2 * 1_000 * r.cacheReadUsdPerMTok) / 1_000_000, 12);
  });

  it('returns null for an unpriced model and for unusable inputs, never zero', () => {
    expect(estimateRunCostUsd('claude-unknown', 1_000, 3, 100)).toBeNull();
    expect(estimateRunCostUsd('claude-sonnet-5', -1, 3, 100)).toBeNull();
    expect(estimateRunCostUsd('claude-sonnet-5', 1_000, 0, 100)).toBeNull();
    expect(estimateRunCostUsd('claude-sonnet-5', 1_000, 3, Number.NaN)).toBeNull();
    expect(estimateRunCostUsd('claude-sonnet-5', Number.POSITIVE_INFINITY, 3, 1)).toBeNull();
  });

  it('applies a long-context step when the supplied table has one and the prompt crosses it', () => {
    const base = row('claude-sonnet-5');
    const stepped: PriceRow = {
      ...base,
      model: 'stepped',
      longContext: {
        overPromptTokens: 1_000,
        rates: { inputUsdPerMTok: 9, outputUsdPerMTok: 90, cacheWriteUsdPerMTok: 11, cacheWrite1hUsdPerMTok: 13, cacheReadUsdPerMTok: 7 },
      },
    };
    const table = [stepped];
    const under = estimateRunCostUsd('stepped', 3_996, 2, 100, table) as number; // 999 tokens
    const over = estimateRunCostUsd('stepped', 4_004, 2, 100, table) as number; // 1001 tokens
    expect(under).toBeCloseTo(
      (999 * base.cacheWriteUsdPerMTok + 999 * base.cacheReadUsdPerMTok + 100 * base.outputUsdPerMTok) / 1_000_000,
      12,
    );
    expect(over).toBeCloseTo((1001 * 11 + 1001 * 7 + 100 * 90) / 1_000_000, 12);
  });

  it('only Claude Haiku 5.5 carries a long-context step, as on the source page (#219)', () => {
    expect(PRICE_TABLE.filter((r) => r.longContext !== null).map((r) => r.model)).toEqual(['claude-haiku-5-5']);
  });

  // Issue #242. Read from the "Model pricing" table of the source page on
  // 12/11/2026 (input, output, 5m cache write, cache hit). Hand-written page
  // figures on purpose: a row re-derived from the table could not catch a
  // mistyped rate. The cache-hit prices are NOT 0.1x input for these models.
  it.each([
    ['claude-sonnet-5-5', [2, 10, 2.5, 0.1]],
    ['claude-opus-5-5', [4, 20, 5, 0.2]],
    ['claude-fable-5-2', [8, 40, 10, 0.2]],
  ] as const)('prices %s at the page rates, with no long-context step', (model, rates) => {
    const r = row(model);
    expect([r.inputUsdPerMTok, r.outputUsdPerMTok, r.cacheWriteUsdPerMTok, r.cacheReadUsdPerMTok]).toEqual([...rates]);
    expect(r.longContext).toBeNull();
  });

  // Issue #242, decision D5: the previous generation left the router's union,
  // but a live run can still name one of these ids (a cast, an untyped
  // consumer) and the judge is still claude-sonnet-5, so their rows stay at
  // the rates re-read on 12/11/2026. Stored telemetry is not re-priced.
  it.each([
    ['claude-haiku-4-5', [1, 5, 1.25, 0.1]],
    ['claude-sonnet-5', [2, 10, 2.5, 0.2]],
    ['claude-opus-5', [5, 25, 6.25, 0.5]],
    ['claude-fable-5', [10, 50, 12.5, 1]],
  ] as const)('keeps the retired router model %s priced at the page rates', (model, rates) => {
    const r = row(model);
    expect([r.inputUsdPerMTok, r.outputUsdPerMTok, r.cacheWriteUsdPerMTok, r.cacheReadUsdPerMTok]).toEqual([...rates]);
  });

  it('RETIRED_ROUTER_MODELS is exactly the previous generation, frozen; CLI_SIDE_CALL_MODELS is frozen', () => {
    expect([...RETIRED_ROUTER_MODELS]).toEqual(['claude-haiku-4-5', 'claude-sonnet-5', 'claude-opus-5', 'claude-fable-5']);
    expect(Object.isFrozen(RETIRED_ROUTER_MODELS)).toBe(true);
    expect(Object.isFrozen(CLI_SIDE_CALL_MODELS)).toBe(true);
  });

  // Re-read from the "Model pricing" table of the source page on 12/11/2026; prompts over 100,000 tokens pay the step.
  it('prices Claude Haiku 5.5 at the page rates, with its step at 100,000 prompt tokens', () => {
    const r = row('claude-haiku-5-5');
    expect([r.inputUsdPerMTok, r.outputUsdPerMTok, r.cacheWriteUsdPerMTok, r.cacheReadUsdPerMTok]).toEqual([0.1, 0.5, 0.125, 0.01]);
    expect(r.longContext?.overPromptTokens).toBe(100_000);
    const s = r.longContext?.rates;
    expect([s?.inputUsdPerMTok, s?.outputUsdPerMTok, s?.cacheWriteUsdPerMTok, s?.cacheReadUsdPerMTok]).toEqual([0.5, 2.5, 0.625, 0.05]);
  });
});

describe('priceModelUsage (#212): the harness prices a run from its own table, per model', () => {
  const usageRow = (model: string, over: Partial<ModelUsageRow> = {}): ModelUsageRow => ({
    model,
    inputTokens: 1_000,
    outputTokens: 2_000,
    cacheReadInputTokens: 30_000,
    cacheCreationInputTokens: 4_000,
    webSearchRequests: 0,
    sdkCostUsd: 9.99,
    ...over,
  });
  /** Re-derived from the table row, never a hand-copied dollar figure. */
  const byHand = (model: string, u: ModelUsageRow): number => {
    const r = row(model);
    return (
      (u.inputTokens * r.inputUsdPerMTok +
        u.outputTokens * r.outputUsdPerMTok +
        u.cacheReadInputTokens * r.cacheReadUsdPerMTok +
        u.cacheCreationInputTokens * r.cacheWriteUsdPerMTok) /
        1_000_000 +
      u.webSearchRequests * WEB_SEARCH_USD_PER_REQUEST
    );
  };

  it('prices each token class at its own rate, ignoring the SDK figure', () => {
    const u = usageRow('claude-sonnet-5');
    expect(priceModelUsage([u])).toBeCloseTo(byHand('claude-sonnet-5', u), 12);
    expect(priceModelUsage([u])).not.toBeCloseTo(u.sdkCostUsd as number, 2);
  });

  it('sums every model in the run (a WebFetch digest or subagent on another model counts)', () => {
    const main = usageRow('claude-sonnet-5');
    const digest = usageRow('claude-haiku-4-5', { inputTokens: 500, outputTokens: 80, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 });
    expect(priceModelUsage([main, digest])).toBeCloseTo(byHand('claude-sonnet-5', main) + byHand('claude-haiku-4-5', digest), 12);
  });

  it('charges web searches at the page rate ($10 per 1,000)', () => {
    expect(WEB_SEARCH_USD_PER_REQUEST).toBe(0.01);
    const none = usageRow('claude-sonnet-5');
    const three = usageRow('claude-sonnet-5', { webSearchRequests: 3 });
    expect((priceModelUsage([three]) as number) - (priceModelUsage([none]) as number)).toBeCloseTo(0.03, 12);
  });

  it('matches a dated model id to its row, and only a trailing date (claude-fable-5-3 is not claude-fable-5)', () => {
    const dated = usageRow('claude-haiku-4-5-20251001');
    expect(priceModelUsage([dated])).toBeCloseTo(byHand('claude-haiku-4-5', dated), 12);
    // An id with a version suffix and no row of its own is unpriced: `-3` is not a date.
    expect(priceModelUsage([usageRow('claude-fable-5-3')])).toBeNull();
    // And one WITH its own row prices at that row, not at its prefix's (#242: Opus 5.5 is $4 in, Opus 5 is $5).
    const opus55 = usageRow('claude-opus-5-5');
    expect(priceModelUsage([opus55])).toBeCloseTo(byHand('claude-opus-5-5', opus55), 12);
    expect(priceModelUsage([opus55])).not.toBeCloseTo(byHand('claude-opus-5', opus55), 12);
    expect(priceModelUsage([usageRow('claude-sonnet-5-preview')])).toBeNull();
  });

  it('is null, never a partial sum, when any model is unpriced; null for no rows', () => {
    expect(priceModelUsage([usageRow('claude-sonnet-5'), usageRow('some-other-model')])).toBeNull();
    expect(priceModelUsage([])).toBeNull();
  });

  it('is null for a non-finite or negative count (a malformed stream never prices as zero)', () => {
    for (const bad of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      expect(priceModelUsage([usageRow('claude-sonnet-5', { outputTokens: bad })])).toBeNull();
      expect(priceModelUsage([usageRow('claude-sonnet-5', { webSearchRequests: bad })])).toBeNull();
    }
  });

  it('is null, never an overflow, for a huge but finite count (the row must stay writable)', () => {
    expect(priceModelUsage([usageRow('claude-sonnet-5', { inputTokens: 1e308 })])).toBeNull();
    expect(priceModelUsage([usageRow('claude-sonnet-5', { inputTokens: 1e300 })])).not.toBeNull();
  });

  // #219 (ADR-0043 amended): a request's prompt (input + cache read + cache write) can never exceed the run's
  // cumulative prompt for that model, so a cumulative total at or under the step proves every request paid
  // base rates. Over it, one request may have crossed and the usage cannot say which: null, as before.
  // usageRow's cumulative prompt is 1,000 + 30,000 + 4,000 = 35,000 tokens.
  it('prices a long-context row at base rates only when the cumulative prompt is at or under its step', () => {
    const base = row('claude-sonnet-5');
    const rates = { inputUsdPerMTok: 4, outputUsdPerMTok: 20, cacheWriteUsdPerMTok: 5, cacheWrite1hUsdPerMTok: 8, cacheReadUsdPerMTok: 0.4 };
    const stepped = (overPromptTokens: number): PriceRow => ({ ...base, longContext: { overPromptTokens, rates } });
    const u = usageRow('claude-sonnet-5');
    for (const atOrUnder of [35_000, 35_001, 10_000_000]) {
      expect(priceModelUsage([u], [stepped(atOrUnder)]), String(atOrUnder)).toBeCloseTo(byHand('claude-sonnet-5', u), 12);
    }
    for (const over of [1, 34_999]) expect(priceModelUsage([u], [stepped(over)]), String(over)).toBeNull();
    // Output and web searches are not prompt: a huge output never pushes a run over the step.
    const loud = usageRow('claude-sonnet-5', { outputTokens: 10_000_000, webSearchRequests: 3 });
    expect(priceModelUsage([loud], [stepped(35_000)])).toBeCloseTo(byHand('claude-sonnet-5', loud), 9);
  });

  // #227: rates read from the pricing page's "1h cache writes" column on 23/12/2026.
  it('carries the page\'s 1-hour cache write rate on every row, long-context rates included', () => {
    expect(Object.fromEntries(PRICE_TABLE.map((r) => [r.model, r.cacheWrite1hUsdPerMTok]))).toEqual({
      'claude-haiku-4-5': 2,
      'claude-haiku-5-5': 0.2,
      'claude-sonnet-5-5': 4,
      'claude-opus-5-5': 8,
      'claude-opus-5-6': 8,
      'claude-sonnet-5-6': 4,
      'claude-fable-5-2': 16,
      'claude-sonnet-5': 4,
      'claude-opus-5': 10,
      'claude-fable-5': 20,
    });
    expect(row('claude-haiku-5-5').longContext?.rates.cacheWrite1hUsdPerMTok).toBe(1);
  });

  describe('1-hour cache writes (#227)', () => {
    // usageRow writes 4,000 cache tokens; Sonnet 5 writes at $2.50 (5m) and $4 (1h) per MTok.
    const base = priceModelUsage([usageRow('claude-sonnet-5')]) as number;
    const extra = (over: Partial<ModelUsageRow>): number => (priceModelUsage([usageRow('claude-sonnet-5', over)]) as number) - base;
    const surcharge = (oneHourTokens: number): number => (oneHourTokens * (4 - 2.5)) / 1_000_000;

    it('prices the tokens the split marks 1-hour at the 1-hour rate', () => {
      expect(extra({ cacheCreationEphemeral5mInputTokens: 1_000, cacheCreationEphemeral1hInputTokens: 3_000 })).toBeCloseTo(surcharge(3_000), 12);
      expect(extra({ cacheCreationEphemeral5mInputTokens: 4_000, cacheCreationEphemeral1hInputTokens: 0 })).toBeCloseTo(0, 12);
    });

    it('prices the remainder a partial split does not cover at the 5-minute rate', () => {
      expect(extra({ cacheCreationEphemeral1hInputTokens: 1_000 })).toBeCloseTo(surcharge(1_000), 12);
      expect(extra({ cacheCreationEphemeral5mInputTokens: 1_000 })).toBeCloseTo(0, 12);
      expect(extra({ cacheCreationEphemeral5mInputTokens: 500, cacheCreationEphemeral1hInputTokens: 500 })).toBeCloseTo(surcharge(500), 12);
    });

    it('ignores a split that sums to more than the total, and says which rows those are', () => {
      for (const over of [
        { cacheCreationEphemeral1hInputTokens: 4_001 },
        { cacheCreationEphemeral5mInputTokens: 4_001 },
        { cacheCreationEphemeral5mInputTokens: 2_000, cacheCreationEphemeral1hInputTokens: 2_001 },
      ]) {
        expect(extra(over), JSON.stringify(over)).toBeCloseTo(0, 12);
        expect(cacheSplitOverTotal(usageRow('claude-sonnet-5', over))).toBe(true);
      }
      expect(cacheSplitOverTotal(usageRow('claude-sonnet-5', { cacheCreationEphemeral5mInputTokens: 2_000, cacheCreationEphemeral1hInputTokens: 2_000 }))).toBe(false);
      expect(cacheSplitOverTotal(usageRow('claude-sonnet-5'))).toBe(false);
      // Per model: one model's over-total split leaves another model's valid split in force.
      const over = usageRow('claude-opus-5-5', { cacheCreationEphemeral1hInputTokens: 4_001 });
      const valid = usageRow('claude-sonnet-5', { cacheCreationEphemeral1hInputTokens: 1_000 });
      expect(priceModelUsage([over, valid])).toBeCloseTo(
        (priceModelUsage([usageRow('claude-opus-5-5')]) ?? NaN) + (priceModelUsage([valid]) ?? NaN), 12);
      expect(priceModelUsage([valid])).toBeGreaterThan(priceModelUsage([usageRow('claude-sonnet-5')]) ?? NaN);
    });

    it('treats an unusable split value as absent, never as a price', () => {
      for (const bad of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
        expect(extra({ cacheCreationEphemeral1hInputTokens: bad }), String(bad)).toBeCloseTo(0, 12);
        expect(extra({ cacheCreationEphemeral5mInputTokens: bad, cacheCreationEphemeral1hInputTokens: 1_000 }), String(bad)).toBeCloseTo(surcharge(1_000), 12);
      }
    });
  });

  // The keyed run of 03/11/2026 (#219): a Sonnet 5 run whose CLI also made one Haiku 5.5 side call.
  it('prices the observed SDK 0.3.312 run (Sonnet 5 plus a Haiku 5.5 side call) to the SDK figure', () => {
    const haiku = usageRow('claude-haiku-5-5', { inputTokens: 1174, outputTokens: 14, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 });
    const sonnet = usageRow('claude-sonnet-5', { inputTokens: 2, outputTokens: 4, cacheReadInputTokens: 0, cacheCreationInputTokens: 20_318 });
    expect(priceModelUsage([haiku])).toBeCloseTo(0.0001244, 10);
    expect(priceModelUsage([haiku, sonnet])).toBeCloseTo(0.0509634, 10);
  });
});
