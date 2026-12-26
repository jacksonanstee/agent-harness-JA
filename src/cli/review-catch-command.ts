import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

import { EvalUsageError } from '../eval/index.js';
import {
  ARMS,
  buildBrief,
  parseCorpus,
  roundWorstCaseUsd,
  runReviewCatch,
  toReviewCatchMarkdown,
  worstCaseReviewUsd,
} from '../eval/review-catch/index.js';
import type { CorpusItem, ReviewCatchDeps, ReviewReply, ReviewRequest } from '../eval/review-catch/index.js';
import { buildChildSettings, buildToollessChildEnv } from '../internal/child-env.js';
import { GuardedReadError } from '../internal/guarded-read.js';
import { escapeJsonText } from '../internal/sanitize.js';
import { createSandbox, redact, SettingsEnvRefused } from '../security/index.js';
import { settingsEnvScanFor } from '../session/index.js';
import type { QueryFn, SdkHookCallback, SdkPreToolUseInput, SdkResultMessage } from '../session/index.js';
// Off the session barrel on purpose, like the adversary's import: neither is package API.
import { createChildOwner, type ChildOwner } from '../session/child-process.js';
import { CONTEXT_FULL_SUBTYPE, endedAtFullContext } from '../session/context-stop.js';
import { parseModelUsage, pricedRunCost } from '../session/session.js';
import {
  apiKeyMissingMessage,
  EVAL_OUT_DIR,
  loadSdkQuery,
  parseSafeInt,
  parseUsd,
  readPackageVersion,
  refuseSymlinkedDir,
  sanitizeDiagnostic,
  sanitizeForTerminal,
  scorecardFilename,
  USAGE,
  writeScorecard,
} from './shared.js';
import type { CliSeams } from './shared.js';
import { onHarnessEnd } from './interrupt.js';
import { corpusProblems, openReviewTree } from './review-catch-tree.js';

const CORPUS_DIR = join('eval', 'review-catch');

export interface ReviewCatchArgs {
  command: 'review-catch';
  /** `pinned` replays hand-written replies and `dry-run` prints the plan; neither can spend. */
  mode: 'pinned' | 'dry-run' | 'keyed';
  /** The first n items; null is all of them. */
  items: number | null;
  samples: number;
  maxTotalUsd: number | null;
}

type ReviewCatchParse = { ok: true; value: ReviewCatchArgs } | { ok: false; error: string };

export function parseReviewCatchArgs(argv: string[]): ReviewCatchParse {
  const fail = (message: string): ReviewCatchParse => ({ ok: false, error: `${message}. ${USAGE}` });
  let keyed = false;
  let dryRun = false;
  let items: number | null = null;
  let samples = 1;
  let maxTotalUsd: number | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--keyed') keyed = true;
    else if (arg === '--dry-run') dryRun = true;
    else if (arg === '--items' || arg === '--samples' || arg === '--max-total-usd') {
      const value = argv[(i += 1)];
      if (value === undefined) return fail(`Missing value for ${arg}`);
      if (arg === '--max-total-usd') {
        const usd = parseUsd(value);
        if (usd === undefined) return fail('--max-total-usd must be a number of US dollars greater than 0, such as 13');
        maxTotalUsd = usd;
        continue;
      }
      const n = parseSafeInt(value);
      if (n === undefined || n < 1 || n > 100) return fail(`${arg} must be a whole number from 1 to 100`);
      if (arg === '--items') items = n;
      else samples = n;
    } else return fail(`Unexpected argument '${String(arg)}'`);
  }
  if (keyed && dryRun) return fail('--keyed and --dry-run cannot be used together');
  if (keyed && maxTotalUsd === null) return fail('--keyed needs --max-total-usd');
  return { ok: true, value: { command: 'review-catch', mode: keyed ? 'keyed' : dryRun ? 'dry-run' : 'pinned', items, samples, maxTotalUsd } };
}

export const REVIEW_TOOLS: readonly string[] = ['Read', 'Grep', 'Glob'];

/** Why a tool call is refused, or null. The rest of this disk may hold the answers, so nothing outside the tree is readable. */
export function reviewToolDenial(tree: string, tool: string, input: unknown): string | null {
  if (!REVIEW_TOOLS.includes(tool)) return 'only Read, Grep and Glob are available';
  const args = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const raw = tool === 'Read' ? args.file_path : (args.path ?? tree);
  // The CLI trims a path and expands `~`; a link is followed first, so where it points is what gets checked.
  if (typeof raw !== 'string' || raw.trim().startsWith('~')) return 'outside the review directory';
  const target = resolve(tree, raw.trim());
  if (!createSandbox({ paths: { allow: [tree] } }).allowPath(existsSync(target) ? realpathSync(target) : target)) return 'outside the review directory';
  // Glob's pattern is a path of its own; Grep's is a regular expression, but its `glob` filter only narrows `path`.
  if (tool === 'Glob' && (typeof args.pattern !== 'string' || isAbsolute(args.pattern) || /^~|(^|[/{,])\.\.(\/|$)/.test(args.pattern))) return 'outside the review directory';
  return null;
}

/** Results that end a review without an answer but are the reviewer's own doing, so they count as a review. */
const AT_LIMIT: readonly string[] = ['error_max_turns', 'error_max_budget_usd'];

/** One review as one isolated CLI child: no settings, no judge, no memory, no telemetry. `newOwner` lets the command hold the child, to kill it. */
export const buildReviewer =
  (query: QueryFn, newOwner: () => ChildOwner = createChildOwner) =>
  async (request: ReviewRequest): Promise<ReviewReply> => {
    const childOwner = newOwner();
    let hookCalls = 0;
    let toolCalls = 0;
    const confine: SdkHookCallback<SdkPreToolUseInput> = async (input) => {
      hookCalls += 1;
      const reason = reviewToolDenial(request.tree, input.tool_name ?? '', input.tool_input);
      return reason === null ? {} : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
    };
    let result: (SdkResultMessage & { is_error?: unknown }) | null = null;
    let fellBack = false;
    try {
      for await (const message of query({
        prompt: request.prompt,
        options: {
          model: request.model,
          effort: 'high',
          cwd: request.tree,
          maxTurns: request.maxTurns,
          maxBudgetUsd: request.capUsd,
          settingSources: [],
          strictMcpConfig: true,
          tools: [...REVIEW_TOOLS],
          skills: [],
          persistSession: false,
          verbatimPrompts: true,
          env: buildToollessChildEnv(process.env),
          settings: buildChildSettings(),
          settingsDelivery: 'initialize',
          spawnClaudeCodeProcess: childOwner.spawn,
          hooks: { PreToolUse: [{ hooks: [confine], onFailure: 'block' }] },
        },
      })) {
        const m = message as { type?: string; subtype?: string; tools?: unknown; message?: { content?: unknown } };
        if (m.type === 'result') result = message as SdkResultMessage;
        else if (m.type === 'system' && m.subtype === 'model_refusal_fallback') fellBack = true;
        else if (m.type === 'system' && m.subtype === 'init') {
          // A connector from a stored login would cost tokens on every turn and make the arms differ.
          const others = Array.isArray(m.tools) ? m.tools.filter((tool) => !REVIEW_TOOLS.includes(String(tool))) : ['(no list)'];
          if (others.length > 0) {
            childOwner.kill();
            throw new Error(`the model was offered other tools: ${others.join(', ')}`);
          }
        }
        else if (m.type === 'assistant' && Array.isArray(m.message?.content)) {
          toolCalls += m.message.content.filter((block) => (block as { type?: unknown } | null)?.type === 'tool_use').length;
        }
      }
    } catch (cause: unknown) {
      // The SDK throws again after an error result; the result itself says what happened.
      if (result === null) throw cause;
    }
    if (result === null) throw new Error('the review ended with no result');
    if (toolCalls > 0 && hookCalls === 0) throw new Error('the CLI ran tools without calling the read limit hook');
    // A full context is a success with is_error, so it is asked about before the error check.
    const atLimit = AT_LIMIT.includes(result.subtype) || endedAtFullContext(result);
    if (!atLimit && (result.subtype !== 'success' || result.is_error === true)) throw new Error(`${result.subtype}: ${result.result ?? 'no detail'}`);
    const usage = parseModelUsage(result.modelUsage);
    const sdkCostUsd = typeof result.total_cost_usd === 'number' && Number.isFinite(result.total_cost_usd) ? result.total_cost_usd : null;
    return {
      text: atLimit ? null : (result.result ?? ''),
      subtype: endedAtFullContext(result) ? CONTEXT_FULL_SUBTYPE : result.subtype,
      pricedCostUsd: pricedRunCost(usage, sdkCostUsd),
      sdkCostUsd,
      numTurns: result.num_turns ?? null,
      rightModel: !fellBack && (usage?.rows.some((r) => r.model.replace(/-\d{8}$/, '') === request.model) ?? false),
    };
  };

/** The keyless reviewer: every arm gives the pinned reply for the item. It tests the scoring and measures nothing. */
function pinnedDeps(dir: string): Pick<ReviewCatchDeps, 'review' | 'openTree'> {
  const { findings } = JSON.parse(readFileSync(join(dir, 'pinned.json'), 'utf8')) as { findings: Record<string, unknown> };
  return {
    // The "tree" is only the item's name here: nothing reads a file.
    openTree: (item) => ({ path: item.id, close: () => undefined }),
    review: async ({ tree }) => ({ text: JSON.stringify({ findings: findings[tree] }), subtype: 'success', pricedCostUsd: 0, sdkCostUsd: 0, numTurns: 1, rightModel: true }),
  };
}

function planText(items: readonly CorpusItem[], args: ReviewCatchArgs): string {
  const rounds = items.length * args.samples;
  // Rounded up to the cent, so a limit copied from here is never just too small.
  const usd = (n: number): string => `$${(Math.ceil(n * 100 - 1e-6) / 100).toFixed(2)}`;
  const worst = rounds * roundWorstCaseUsd();
  return [
    `Plan: ${items.length} item(s) x ${args.samples} sample(s) x ${ARMS.length} models = ${rounds * ARMS.length} reviews. Nothing was run or spent.`,
    ...items.map((i) => `  ${i.id} (${i.kind}, commit ${i.commit.slice(0, 7)}, PR #${i.pr})`),
    'Worst case for one review, at list price:',
    ...ARMS.map((model) => `  ${model}: ${usd(worstCaseReviewUsd(model))}`),
    `Worst case for one item on all models: ${usd(roundWorstCaseUsd())} (the smallest --max-total-usd that runs anything)`,
    `Worst case for the plan: ${usd(worst)}`,
    ...(args.maxTotalUsd === null ? [] : [`With --max-total-usd ${args.maxTotalUsd}: at most ${usd(Math.min(worst, args.maxTotalUsd))}; the run stops before an item that might not fit.`]),
    '',
    'Brief given to every model:',
    buildBrief(),
    '',
  ].join('\n');
}

/** What a real run needs before it may start; null (after saying why) when something is missing. */
async function keyedDeps(outDir: string, seams: CliSeams): Promise<(Pick<ReviewCatchDeps, 'review' | 'openTree' | 'onStart' | 'onRow'> & { stop: () => void }) | null> {
  if (!process.env.ANTHROPIC_API_KEY) {
    process.stderr.write(apiKeyMissingMessage('required for eval review-catch --keyed'));
    return null;
  }
  try {
    refuseSymlinkedDir('.harness');
    refuseSymlinkedDir(outDir);
  } catch (error: unknown) {
    if (!(error instanceof EvalUsageError || error instanceof GuardedReadError)) throw error;
    process.stderr.write(`${sanitizeDiagnostic(error.message)}\n`);
    return null;
  }
  const refusals = settingsEnvScanFor(seams.userDir ?? homedir())([]);
  if (refusals.length > 0) {
    process.stderr.write(`refusing to run: ${sanitizeDiagnostic(new SettingsEnvRefused(refusals).message)}\n`);
    return null;
  }
  const query = await loadSdkQuery(seams.importSdk);
  if (query === null) return null;
  mkdirSync(outDir, { recursive: true });
  const log = join(outDir, scorecardFilename(Date.now(), 'review-catch-rows').replace(/\.json$/, '.jsonl'));
  // Made now, exclusively: a file or link already there stops the run before it spends.
  appendFileSync(log, '', { flag: 'ax' });
  const repo = process.cwd();
  const record = (line: object): void => appendFileSync(log, `${escapeJsonText(JSON.stringify(line))}\n`);
  let owner: ChildOwner | null = null;
  let tree: ReturnType<ReviewCatchDeps['openTree']> | null = null;
  return {
    review: buildReviewer(query, () => (owner = createChildOwner(seams.spawnChild))),
    openTree: (item) => (tree = openReviewTree(repo, item)),
    onStart: record,
    onRow: record,
    stop: () => {
      const outcome = owner?.kill() ?? 'not-owned';
      tree?.close();
      if (outcome === 'not-owned' || outcome === 'already-gone') return;
      process.stderr.write(`stopped during a review (its process: ${outcome}). It has a start line and no result in ${sanitizeDiagnostic(log)}, and may have cost up to the worst case on that line.\n`);
    },
  };
}

/** Exit 0: the plan ran whole. 1: it stopped early or a review failed. 2: nothing ran. */
export async function runReviewCatchCommand(args: ReviewCatchArgs, seams: CliSeams = {}): Promise<number> {
  const all = parseCorpus(readFileSync(join(CORPUS_DIR, 'corpus.json'), 'utf8'));
  const items = args.items === null ? all : all.slice(0, args.items);
  if (args.mode !== 'pinned') {
    const problems = corpusProblems(process.cwd(), items);
    if (problems.length > 0) {
      process.stderr.write(`${problems.map((p) => sanitizeDiagnostic(p)).join('\n')}\n`);
      return 2;
    }
  }
  if (args.mode === 'dry-run') {
    process.stdout.write(sanitizeForTerminal(planText(items, args)));
    return 0;
  }
  const outDir = seams.evalOutDir ?? EVAL_OUT_DIR;
  const keyed = args.mode === 'keyed';
  if (keyed && args.maxTotalUsd === null) throw new Error('--keyed needs --max-total-usd');
  const deps: (Pick<ReviewCatchDeps, 'review' | 'openTree' | 'onStart' | 'onRow'> & { stop?: () => void }) | null = keyed ? await keyedDeps(outDir, seams) : pinnedDeps(CORPUS_DIR);
  if (deps === null) return 2;
  const uninstall = deps.stop === undefined ? () => undefined : onHarnessEnd(deps.stop);
  const card = await runReviewCatch(
    { ...deps, redactSecrets: (text) => redact(text), harnessVersion: readPackageVersion(), onProgress: (line) => process.stderr.write(`${sanitizeDiagnostic(line)}\n`) },
    // The pinned replies cost nothing, so there is no budget to hold them to.
    { items, samples: args.samples, maxTotalUsd: keyed ? (args.maxTotalUsd ?? 0) : Infinity },
  ).finally(uninstall);
  if (!keyed) {
    process.stdout.write('Pinned replies, written by hand to test the scoring. These are not model results.\n\n');
    process.stdout.write(sanitizeForTerminal(toReviewCatchMarkdown(card)));
    return 0;
  }
  const written = writeScorecard(card, outDir, Date.now(), 'review-catch');
  process.stderr.write(written.ok ? `scorecard written to ${sanitizeDiagnostic(written.path)}\n` : `${sanitizeDiagnostic(written.message)}\n`);
  process.stdout.write(sanitizeForTerminal(toReviewCatchMarkdown(card)));
  return written.ok && card.meta.stopped === null && card.totals.byFailureKind['review-error'] === 0 ? 0 : 1;
}
