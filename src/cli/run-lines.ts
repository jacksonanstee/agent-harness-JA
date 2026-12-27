import { formatUsd } from '../internal/money.js';
import { CONTEXT_FULL_SUBTYPE } from '../session/index.js';
import type { CliDeniedToolCall, SessionRefusal, SessionResult } from '../session/index.js';
import { sanitizeDiagnostic, sanitizeForTerminal, WARNING_PREFIX } from './shared.js';

/**
 * Renders a vendor-supplied token as a QUOTED, escaped field value.
 *
 * The `key=value ` shape of the two `[harness]` lines is space-delimited, and
 * these tokens are cleaned but may still contain spaces, so an unquoted value
 * can forge sibling fields: a category of
 * `benign fallback=none` made `grep -o 'fallback=[^ ]*'` report `none` while a
 * different model had actually answered (verify-pass finding). JSON.stringify
 * gives quoting plus escaping of embedded quotes in one step, so a value can no
 * longer end a field it does not own.
 */
export function formatTokenField(value: string): string {
  return JSON.stringify(sanitizeForTerminal(value));
}

/**
 * The stdout summary line states the routed model as fact. Under a fallback
 * swap that claim is false, and the correction used to live only on stderr, so
 * `run > out.txt` captured a file whose single model claim was wrong with no
 * trace of the swap (ADR-0025 decision 4). Annotating the claim keeps the
 * correction on the same stream as the claim.
 */
export function formatModelClaim(routedModel: string, refusal: SessionRefusal | null): string {
  if (refusal === null || refusal.fallbackModel === null) return routedModel;
  return `${routedModel} (answered by ${formatTokenField(refusal.fallbackModel)})`;
}

/**
 * Operator-facing refusal report (ADR-0025), or null when there was no refusal.
 * Pure so it is testable: the `run` path itself cannot execute under vitest
 * because it loads the real SDK.
 *
 * Every vendor-influenced field goes through `formatTokenField` (sanitize plus
 * quote). `source` is the one deliberate exception: it is a harness-owned
 * literal union, never vendor input, so it is emitted bare. A fourth field must
 * be assumed vendor-influenced and quoted unless it is likewise harness-owned.
 */
export function formatRefusalLine(
  refusal: SessionRefusal | null,
  stopReason: string | null,
): string | null {
  if (refusal === null) return null;
  const category = formatTokenField(refusal.category ?? 'unknown');
  const fallback =
    refusal.fallbackModel === null
      ? '"none"'
      : `${formatTokenField(refusal.fallbackModel)} (ANSWERED THIS TURN, not the routed model)`;
  return (
    `[harness] refusal: source=${refusal.source} category=${category} ` +
    `fallback=${fallback} stop_reason=${formatTokenField(stopReason ?? 'n/a')}`
  );
}

/**
 * The `run` summary line (stdout). Pure so the field order is testable.
 * `cli-denied` sits right after `denied` on purpose (issue #209): `denied` is
 * the harness's own pre-tool denials, `cli-denied` the Claude Code CLI's own
 * refusals read from the result's `permission_denials`, and an operator
 * reading `denied=0` alone would take a CLI-blocked run for an unblocked one.
 */
export function formatRunSummaryLine(
  result: Pick<
    SessionResult,
    'modelChoice' | 'refusal' | 'numTurns' | 'costUsd' | 'pricedCostUsd' | 'denied' | 'cliDenied' | 'memoryEntryId'
  >,
): string {
  // #212: cost= leads with the harness-priced figure, falling back to the SDK's;
  // sdk-cost= is always the SDK's own, so the two can be compared on every run.
  const usd = (v: number | null): string => (v === null ? 'n/a' : formatUsd(v));
  return (
    `\n[harness] model=${formatModelClaim(result.modelChoice.model, result.refusal)} ` +
    `(rule=${result.modelChoice.rule_id}) ` +
    `turns=${result.numTurns ?? 'n/a'} cost=${usd(result.pricedCostUsd ?? result.costUsd)} sdk-cost=${usd(result.costUsd)} ` +
    `denied=${result.denied.length} cli-denied=${result.cliDenied.length} ` +
    `memory=${sanitizeForTerminal(result.memoryEntryId ?? 'none')}\n`
  );
}

/** The SDK and harness figures agree when within this fraction of each other (#212). */
const BUDGET_GAP_TOLERANCE = 0.05;

/**
 * The stderr line saying the dollar cap is enforced on the SDK's own cost
 * figure when that figure differs from the harness-priced one by more than
 * BUDGET_GAP_TOLERANCE on this run (#212, D4), or null. The bundled CLI at
 * 0.3.201 priced Sonnet 5 at Sonnet 4.x rates, so a $1.00 cap stopped near
 * $0.67 at list prices; 0.3.312 prices it at list (keyed run, 03/11/2026,
 * #219), so the warning stays quiet there. Read from the run itself, never from a stored reading
 * of the CLI's prices, so it goes quiet once the SDK's figure is right.
 *
 * When the run has a usable SDK figure and NO harness-priced one, the
 * comparison cannot be made, and a different line says that instead (#242):
 * an unpriced run would otherwise look the same as one whose figures agree.
 * The harness leaves a run unpriced when a model has no price row, when the
 * SDK sent no per-model usage, and when a Claude Haiku 5.5 run's cumulative
 * prompt is over that row's long-context step (`priceModelUsage`).
 */
export function formatBudgetGapLine(
  result: Pick<SessionResult, 'costUsd' | 'pricedCostUsd' | 'maxBudgetUsd'>,
): string | null {
  const { costUsd, pricedCostUsd } = result;
  if (costUsd === null || !Number.isFinite(costUsd) || costUsd <= 0) return null;
  if (pricedCostUsd === null) {
    return (
      "[harness] budget: this run's cost could not be cross-checked against list prices, " +
      `so the ${formatUsd(result.maxBudgetUsd)} cap relies on the SDK's cost figure alone (#212)`
    );
  }
  if (pricedCostUsd <= 0) return null;
  const ratio = costUsd / pricedCostUsd;
  const stop = result.maxBudgetUsd / ratio;
  if (!Number.isFinite(ratio) || !Number.isFinite(stop) || Math.abs(ratio - 1) <= BUDGET_GAP_TOLERANCE) return null;
  return (
    `[harness] budget: the cap is enforced on the SDK's cost figure, which read ${ratio.toFixed(2)}x the harness-priced ` +
    `figure on this run, so the ${formatUsd(result.maxBudgetUsd)} cap stops near ${formatUsd(stop)} at list prices (#212)`
  );
}

/** The `run` start line naming a cap taken from the flag or the settings file (issue #187). */
export function formatBudgetStartLine(maxBudgetUsd: number, source: '--max-budget-usd' | '~/.harness/settings.json'): string {
  return `[harness] budget: cap ${formatUsd(maxBudgetUsd)} per run (from ${source})`;
}

/**
 * The `run` line for a Ctrl-C (issue #187 D5); exit 130 is the shell's code
 * for SIGINT. When the run rejected, the CLI has no cost to print; the
 * turn-cost row may still hold one (an error result can precede the abort).
 */
export function formatInterruptedLine(costUsd: number | null): string {
  const cost = costUsd === null ? 'cost unknown' : `cost ${formatUsd(costUsd)}`;
  return `[harness] interrupted: the run was stopped; its turn-cost row is recorded (${cost})`;
}

/**
 * One stderr warning when the Claude Code CLI refused tool calls (issue #209),
 * or null when it refused none. Names the tools (deduplicated, first-seen
 * order, each QUOTED so a tool named `denied=5` cannot read like a run-line
 * field) and never a tool input or id: the parse already dropped the input,
 * and the names go through the same diagnostic sanitiser as every other
 * warning. Pure for the same reason as `formatRefusalLine`.
 */
export function formatCliDeniedWarning(cliDenied: readonly CliDeniedToolCall[]): string | null {
  if (cliDenied.length === 0) return null;
  const tools = [...new Set(cliDenied.map((call) => call.tool))].map(formatTokenField).join(', ');
  return (
    `${WARNING_PREFIX}${sanitizeDiagnostic(
      `${cliDenied.length} tool call(s) refused by the Claude Code CLI's own permission check ` +
        `(not this harness's hooks; with inherited settings, the operator's own hooks may count here; see ADR-0040): ${tools}`,
    )}`
  );
}

/**
 * The stderr line naming why a run ended without success (issue #187, D4 and
 * D7), or null for success or no result. A budget stop names the cap and the
 * SDK's own cost figure, which can exceed the cap: the SDK checks it after
 * each turn, and prices some models above list (#212).
 */
export function formatStopLine(result: Pick<SessionResult, 'resultSubtype' | 'costUsd' | 'maxBudgetUsd'>): string | null {
  if (result.resultSubtype === null || result.resultSubtype === 'success') return null;
  if (result.resultSubtype === 'error_max_budget_usd') {
    const cost = result.costUsd === null ? 'n/a' : formatUsd(result.costUsd);
    return (
      `[harness] budget: run stopped at the ${formatUsd(result.maxBudgetUsd)} cap after the turn that crossed it ` +
      `(SDK-reported cost ${cost}; the cap is checked after each turn, ADR-0041)`
    );
  }
  if (result.resultSubtype === CONTEXT_FULL_SUBTYPE) {
    return (
      '[harness] stopped: the context is full, so the run ended before the task was done; ' +
      `split the task or read less per turn (result=${formatTokenField(result.resultSubtype)})`
    );
  }
  return `[harness] stopped: the run ended without success (result=${formatTokenField(result.resultSubtype)})`;
}

/**
 * Issue #84 (D5/U-5) and #145 B2a (spec D5): a one-line summary of the model-facing
 * controls, and a WARNING line whenever a rewrite did not land clean or a failed
 * call's output could only be annotated (never rewritten). Counts only — no secret
 * bytes. `rewrite(s) applied` counts the redaction pass only; an applied withhold
 * is counted once, under its own word (r2 N3b). The problem clause stays kind-blind.
 */
export function formatModelFacingLines(result: Pick<SessionResult, 'outputRewrites' | 'outputAnnotations'>): string[] {
  const appliedRewrites = result.outputRewrites.filter((r) => r.outcome === 'applied' && r.kind !== 'withhold').length;
  const appliedWithholds = result.outputRewrites.filter((r) => r.kind === 'withhold' && r.outcome === 'applied').length;
  const problemRewrites = result.outputRewrites.filter(
    (r) =>
      r.outcome === 'leaked' ||
      r.outcome === 'unobserved' ||
      r.outcome === 'unrewritten' ||
      r.outcome === 'failed-closed',
  ).length;
  const failureAnnotations = result.outputAnnotations.filter((a) => a.phase === 'post-tool-failure').length;
  const summary =
    `[harness] model-facing: ${appliedRewrites} rewrite(s) applied, ` +
    `${result.outputAnnotations.length} injection note(s)` +
    (appliedWithholds > 0 ? `, ${appliedWithholds} withhold(s) applied` : '');
  if (problemRewrites === 0 && failureAnnotations === 0) return [summary];
  return [
    summary,
    `${WARNING_PREFIX}model-facing enforcement incomplete: ${problemRewrites} rewrite(s) ` +
      `leaked/unobserved/unrewritten/failed-closed, ${failureAnnotations} failed-call result(s) ` +
      'annotated but NOT rewritten (no rewrite channel on a failed call, #84)',
  ];
}
