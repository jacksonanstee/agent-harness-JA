import { formatUsd } from '../../internal/money.js';
import type { ReviewCatchScorecard } from './runner.js';

const money = (value: number | null): string => (value === null ? 'n/a' : formatUsd(value));

export function toReviewCatchMarkdown(card: ReviewCatchScorecard): string {
  return [
    '# Review-catch',
    '',
    '| Model | Reviews | Caught (file and lines) | Caught (with class) | Other findings (unchecked) | Reviews that flagged a change with no known defect | No answer | Cost | Cost per catch (with class) |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...card.arms.map(
      (a) =>
        `| ${a.model} | ${a.reviews} | ${a.located}/${a.possible} | ${a.catches}/${a.possible} | ${a.otherFindings} | ${a.cleanFlagged}/${a.cleanReviews} | ${a.noAnswer} | ${money(a.costUsd)} | ${money(a.costPerCatchUsd)} |`,
    ),
    '',
    ...(Number.isFinite(card.meta.maxTotalUsd) ? [`Counted against the budget: ${formatUsd(card.meta.chargedUsd)} of ${formatUsd(card.meta.maxTotalUsd)}.`] : []),
    ...(card.meta.stopped === null ? [] : [`Stopped early: ${card.meta.stopped}.`]),
    '',
  ].join('\n');
}
