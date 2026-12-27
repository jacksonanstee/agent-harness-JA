import { readdirSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { formatUsd } from '../../internal/money.js';
import type { TaskDescriptor } from '../../router/index.js';
import { redactErrorText } from '../../security/index.js';
import type { RedactResult } from '../../security/index.js';
import { ChildNotOwned, ClaudeFilesBlockRefused, HookCanaryMissed, SettingsChangeDetected, SettingsNotInEffect } from '../../session/index.js';
import type { Session, SessionResult } from '../../session/index.js';
import { load as defaultLoadSkills } from '../../skills/index.js';
import type { LoadResult } from '../../skills/index.js';
import { cleanForScorecard, computeByFailureKind, UNKNOWN_HARNESS_VERSION } from '../scorecard/index.js';
import type {
  GoldenFailureKind,
  GoldenRow,
  GoldenScorecard,
  GoldenTotals,
  TaskDirMeta,
  VerificationSection,
} from './scorecard-shape.js';
import { GOLDEN_FAILURE_KINDS } from './scorecard-shape.js';
import type { LoadOracleFn, OracleFn } from './oracle.js';
import { loadOracle as defaultLoadOracle, validateVerdict } from './oracle.js';
import type { GoldenTask, TaskParseResult } from './task.js';
import { parseTaskFile } from './task.js';
import type { ChallengeFinding, Verifier } from '../verifier/index.js';

/** Run-level usage/config errors (spec: arbiter condition 1) — CLI exit 2. */
export class EvalUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvalUsageError';
  }
}

export interface TaskSessionConfig {
  /** Null = no skills (see GoldenTask.skillsDir). */
  skillsDir: string | null;
  /** The skills of `skillsDir` as loaded before the first session of the pack (ADR-0051); absent when it is null. Give the session these: a task before this one could have changed the folder. */
  skills?: LoadResult;
  descriptor?: TaskDescriptor;
  maxTurns: number;
}

/** A task with what it needs from the pack's files, read before the first session; or why it cannot run. */
type LoadedTask =
  | { ok: true; task: GoldenTask; oracle: OracleFn; skills?: LoadResult }
  | { ok: false; id: string; kind: 'task-parse' | 'oracle-load'; message: string };

export interface GoldenRunnerDeps {
  /** Composition root wires the real createSession; tests inject fakes. */
  createTaskSession: (config: TaskSessionConfig) => Session;
  /** Every string entering a scorecard row passes through this (spec decision #1). */
  redactSecrets: (text: string) => RedactResult;
  /** Injectable for error-path tests; defaults to the real dynamic import. */
  loadOracle?: LoadOracleFn;
  /** Injectable to observe when a task's skills are loaded; defaults to the real loader. */
  loadSkills?: (dir: string) => LoadResult;
  /** Injectable so a test can observe that a refused pack is never parsed
   *  (verify stage on d42bad0); defaults to parseTaskFile. */
  parseTask?: (path: string) => TaskParseResult;
  /** Injected clock (epoch ms) for deterministic tests. */
  now?: () => number;
  harnessVersion?: string;
  /** Presence enables phase 2 (E-4): challenge oracle-pass rows with output. */
  verifier?: Verifier;
}

/**
 * Pre-flight pack-size limit (issue #95). A pack with more task files than
 * this is refused as a run-level usage error before any file is parsed and
 * before any session exists. The runner owns the default, not the CLI, so a
 * library caller of `run()` is bounded too: the CLI's `--max-tasks` only
 * parses an override. Far above the shipped packs (two tasks each) and the
 * largest pack fixture (three), this is a sanity bound on a repo-controlled input,
 * not a security boundary (R-10 already accepts arbitrary in-process oracle
 * code from the same pack).
 */
export const DEFAULT_MAX_TASKS = 100;

export interface RunOptions {
  /** Per-task progress hook (the CLI writes these to stderr). */
  onProgress?: (line: string) => void;
  /** Refuse packs with more task files than this (default DEFAULT_MAX_TASKS). */
  maxTasks?: number;
}

export interface GoldenRunner {
  run(taskDir: string, opts?: RunOptions): Promise<GoldenScorecard>;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function emptyVolatile(): GoldenRow['volatile'] {
  return {
    costUsd: null,
    pricedCostUsd: null,
    numTurns: null,
    durationMs: null,
    resultSubtype: null,
    refusalSource: null,
    refusalFallbackModel: null,
  };
}

/** A row's headline cost (#213): the harness figure, else the SDK's, else null. */
const headlineCost = (row: GoldenRow): number | null => row.volatile.pricedCostUsd ?? row.volatile.costUsd;

/** A non-finite cost (NaN/Infinity, from an untrusted SDK or adversary
 *  payload) is treated as unknown rather than summed — it falls into the
 *  existing unpriced accounting instead of poisoning a total (differential-
 *  review nit N2). */
function finiteCostOrNull(value: number | null): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * The `meta.taskDir` pair for the scorecard (issues #62 and #64, ADR-0030).
 *
 * Contract: `taskDir` is populated only when the task directory is at or
 * under the working directory the run was invoked from. Any other invocation
 * stores null, with `taskDirForm: 'suppressed'` as the in-row signal
 * ADR-0027 decision 3 requires of a transform that may not apply. The field
 * semantics, and why null rather than a degraded value, live on the
 * `TaskDirMeta` type in scorecard-shape.ts.
 *
 * Why `relative()` and never `os.homedir()`: all three issue #59 designs
 * died keying on `$HOME`, an ambient value that is unrecorded in the
 * artefact and silently wrong under a different environment (ADR-0027
 * decision 3, and the R-17 residual). The only ambient value consulted here
 * is the caller's `cwd`, which cannot be well-formed but WRONG the way
 * `$HOME` can: it is the directory the run was actually invoked from, so
 * the transform cannot degrade into a no-op that reports success.
 *
 * Why suppress every walk-up: when `cwd` is not at or above `root`,
 * `relative()` walks UP to the common ancestor and back down, so the result
 * can spell out intervening absolute segments in a file whose purpose is to
 * be shared:
 *
 *     relative('/tmp/scratch', '/Users/<name>/clients/acme/tasks')
 *       -> '../../Users/<name>/clients/acme/tasks'
 *
 * Even the bounded sibling shape (`../tasks`, stored here until issue #64)
 * reveals the directory's own name, which is routinely a client or project
 * name, and no documented workflow produces it — so ALL `..`-leading forms
 * suppress, and ADR-0030 records the supersession of #62's sibling
 * behaviour.
 *
 * The classifier is a segment check, not a prefix check: a directory
 * literally named `..foo` under cwd is a legal name and stays populated.
 * Suppression is the fall-through rather than a positive match, so any
 * shape not positively recognised as at-or-under-cwd fails safe by removing
 * information instead of disclosing it. `isAbsolute(rel)` covers the
 * Windows cross-drive case, where `relative()` has no relative form and
 * returns an absolute path (reasoned, not executed: no Windows CI).
 *
 * `cwd` is a parameter rather than a direct `process.cwd()` read, following
 * the injected-seam style used throughout this codebase. It is what lets the
 * `root === cwd` boundary be tested at all: reaching it through `run()` would
 * require a `process.chdir`, which is unavailable in a worker thread (the
 * test suite's pool until 13/11/2026) and is shared mutable state besides.
 *
 * Precondition, ENFORCED rather than trusted: both arguments must be
 * resolved absolute paths, which the sole caller guarantees
 * (`root = resolve(invocationCwd, taskDir)`, `cwd` captured from
 * `process.cwd()`). With a relative argument, `relative()` silently
 * re-anchors it to the AMBIENT process.cwd(), which is exactly the
 * unrecorded-ambient-value class this function exists to avoid — and the
 * verify round executed a mis-call that POPULATED the operator's
 * home-relative path while passing both checks below (a deep ambient cwd
 * plus a long `../` walk lands the whole cwd path in the down-walk). A
 * non-absolute argument therefore suppresses outright: fails safe by
 * removing information, never by disclosing (ADR-0030).
 */
export function portableTaskDir(root: string, cwd: string): TaskDirMeta {
  if (!isAbsolute(root) || !isAbsolute(cwd)) {
    return { taskDir: null, taskDirForm: 'suppressed' };
  }
  const rel = relative(cwd, root);
  // `relative(x, x)` is the empty string. An empty path is not a path, and it
  // would read as a missing field rather than as "the working directory".
  if (rel === '') return { taskDir: '.', taskDirForm: 'relative' };
  if (!isAbsolute(rel) && rel.split(sep)[0] !== '..') {
    return { taskDir: rel, taskDirForm: 'relative' };
  }
  return { taskDir: null, taskDirForm: 'suppressed' };
}

function discoverTaskFiles(root: string): string[] {
  let entries;
  try {
    if (!statSync(root).isDirectory()) {
      throw new EvalUsageError(`not a directory: ${root}`);
    }
    entries = readdirSync(root, { withFileTypes: true });
  } catch (cause: unknown) {
    if (cause instanceof EvalUsageError) throw cause;
    throw new EvalUsageError(`cannot read task directory ${root}: ${errorMessage(cause)}`);
  }
  // Non-recursive in v1; ordinal sort for platform-independent row order.
  const files = entries
    .filter((e) => e.isFile() && e.name.endsWith('.task.md'))
    .map((e) => join(root, e.name))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (files.length === 0) {
    throw new EvalUsageError(`no *.task.md files found in ${root}`);
  }
  return files;
}

/** Duplicate row ids make the scorecard ambiguous — run-level, before any spend. */
function assertUniqueIds(parses: TaskParseResult[]): void {
  const seen = new Set<string>();
  for (const parse of parses) {
    const id = parse.ok ? parse.value.id : parse.rowId;
    if (seen.has(id)) {
      throw new EvalUsageError(`duplicate task id '${id}' across task files`);
    }
    seen.add(id);
  }
}

function computeTotals(rows: GoldenRow[]): GoldenTotals {
  const passed = rows.filter((r) => r.pass).length;
  const priced = rows.filter((r) => r.volatile.costUsd !== null);
  return {
    total: rows.length,
    passed,
    failed: rows.length - passed,
    byFailureKind: computeByFailureKind(rows, GOLDEN_FAILURE_KINDS),
    passRate: passed / rows.length,
    totalCostUsd: priced.reduce((sum, r) => sum + (r.volatile.costUsd ?? 0), 0),
    unpricedTasks: rows.length - priced.length,
    totalPricedCostUsd: rows.reduce((sum, r) => sum + (headlineCost(r) ?? 0), 0),
    sdkPricedTasks: rows.filter((r) => r.volatile.pricedCostUsd === null && r.volatile.costUsd !== null).length,
  };
}

/**
 * A scored row, paired with the model that produced it (null if no session
 * ran/succeeded). `resultText`/`prompt` are retained in memory ONLY for the
 * phase-2 challenge — they are never copied onto `row` and must never reach
 * a scorecard; both are null on every path except an oracle-pass verdict.
 */
interface ScoredRow {
  row: GoldenRow;
  model: string | null;
  resultText: string | null;
  prompt: string | null;
}

/** Deps the challenge phase actually needs — a narrowed, non-optional slice. */
interface ChallengePhaseDeps {
  redactSecrets: (text: string) => RedactResult;
  verifier: Verifier;
}

/** A per-entry challenge outcome: the finding to record plus its known cost
 *  (null when unknown/unpriced), before totals are folded in by the caller. */
interface ChallengeOutcome {
  finding: ChallengeFinding;
  costUsd: number | null;
}

/**
 * Redacts one row's resultText, then calls the verifier — both stages
 * guarded, both failure modes collapsing to the same `verifier-error`
 * contract so a throw from either can never escape phase 2 (review3 HIGH:
 * `Verifier` is a plain interface with no non-throwing contract; ADR-0020
 * §4's "adversary failure can never alter the authoritative result" floor
 * applies to a call that throws, not only one that resolves with an error
 * shape). Only called for entries whose `resultText` is non-null — the
 * caller handles the `no-output` case itself.
 */
async function challengeOutput(
  entry: ScoredRow,
  deps: ChallengePhaseDeps,
): Promise<ChallengeOutcome> {
  const taskId = entry.row.id;
  let redacted: RedactResult;
  try {
    redacted = deps.redactSecrets(entry.resultText as string);
  } catch {
    return {
      finding: { taskId, status: 'verifier-error', category: null, errorKind: 'redaction-failed' },
      costUsd: null,
    };
  }
  try {
    return await deps.verifier.challenge({
      taskId,
      taskPrompt: entry.prompt ?? '',
      redactedResultText: redacted.redacted,
    });
  } catch {
    return {
      finding: { taskId, status: 'verifier-error', category: null, errorKind: 'call-failed' },
      costUsd: null,
    };
  }
}

/**
 * Phase 2 (E-4): challenge oracle-pass rows, ordered by row id, AFTER every
 * oracle has scored (phase 1's durationMs is already finalized — this phase
 * never touches the clock). `scored` entries with `pass !== true` are not
 * eligible; a `resultText === null` pass row is runner-constructed as
 * 'no-output' with no adversary call. Kept as a module-level function (not a
 * closure) so `run()` stays under 50 lines.
 */
async function runChallengePhase(
  scored: ScoredRow[],
  deps: ChallengePhaseDeps,
  onProgress?: (line: string) => void,
): Promise<VerificationSection> {
  const eligible = scored
    .filter((s) => s.row.pass === true)
    .sort((a, b) => (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0));
  const total = eligible.filter((s) => s.resultText !== null).length;
  onProgress?.(
    total > 0
      ? `warning: --challenge adds ${total} adversary call(s) (one per passed task with output)`
      : `--challenge: no adversary calls needed (0 passed tasks with output)`,
  );

  const findings: ChallengeFinding[] = [];
  let totalCostUsd = 0;
  let unpricedChallenges = 0;
  let i = 0;
  for (const entry of eligible) {
    const taskId = entry.row.id;
    if (entry.resultText === null) {
      findings.push({ taskId, status: 'no-output', category: null, errorKind: null });
      continue;
    }
    i += 1;

    const { finding, costUsd } = await challengeOutput(entry, deps);
    findings.push(finding);
    onProgress?.(`[challenge ${i}/${total}] ${taskId} … ${finding.status}`);
    const pricedCost = finiteCostOrNull(costUsd);
    if (pricedCost === null) {
      if (finding.status !== 'no-output' && finding.errorKind !== 'redaction-failed') {
        unpricedChallenges += 1;
      }
    } else {
      totalCostUsd += pricedCost;
    }
  }

  return {
    adversaryModelId: deps.verifier.adversaryModelId,
    findings,
    totals: {
      agreed: findings.filter((f) => f.status === 'agreed').length,
      challenged: findings.filter((f) => f.status === 'challenged').length,
      verifierErrors: findings.filter((f) => f.status === 'verifier-error').length,
      noOutput: findings.filter((f) => f.status === 'no-output').length,
    },
    totalCostUsd,
    unpricedChallenges,
  };
}

export function createGoldenRunner(deps: GoldenRunnerDeps): GoldenRunner {
  const loadOracle = deps.loadOracle ?? defaultLoadOracle;
  const loadSkills = deps.loadSkills ?? defaultLoadSkills;
  const parseTask = deps.parseTask ?? parseTaskFile;
  const now = deps.now ?? Date.now;
  const harnessVersion = deps.harnessVersion ?? UNKNOWN_HARNESS_VERSION;
  const clean = (text: string): string => cleanForScorecard(text, deps.redactSecrets);

  // id is NOT run through clean(): redacting a schema-valid id would corrupt
  // it, and every id reaching here is already safe — parse-failure ids are
  // bidi-stripped at parse time (before the uniqueness check), success-path
  // ids are regex-pinned by the schema.
  /** For an error's text: invisibles and control characters out before the redactor looks (`redactErrorText`). */
  const cleanError = (text: string): string => cleanForScorecard(text, (t) => redactErrorText(t, deps.redactSecrets));

  const failRow = (id: string, kind: GoldenFailureKind, reason: string, cleaner: (text: string) => string = clean): GoldenRow => ({
    id,
    pass: false,
    failureKind: kind,
    reason: cleaner(reason),
    volatile: emptyVolatile(),
  });

  // ADR-0051: every oracle is imported and every skills folder read HERE, before the first session. The harness's
  // own process is outside the block, so a file the agent of one task could rewrite must not be imported or loaded
  // for the next. A broken oracle must not spend, and it is not tried again.
  const loadTasks = async (parses: readonly TaskParseResult[]): Promise<LoadedTask[]> => {
    const loaded: LoadedTask[] = [];
    for (const parse of parses) {
      if (!parse.ok) {
        loaded.push({ ok: false, id: parse.rowId, kind: 'task-parse', message: parse.message });
        continue;
      }
      const task = parse.value;
      const skills = task.skillsDir === null ? undefined : loadSkills(task.skillsDir);
      try {
        loaded.push({ ok: true, task, oracle: await loadOracle(task.oraclePath), ...(skills !== undefined && { skills }) });
      } catch (cause: unknown) {
        loaded.push({ ok: false, id: task.id, kind: 'oracle-load', message: errorMessage(cause) });
      }
    }
    return loaded;
  };

  // Sequential per-task execution with error isolation: any catchable failure
  // becomes a row with the right failureKind and the run continues. Each
  // outcome also carries the model choice (or null) so the caller can build
  // meta.models without re-deriving it from the rows.
  const scoreTask = async (loaded: LoadedTask): Promise<ScoredRow> => {
    if (!loaded.ok) {
      return {
        row: failRow(loaded.id, loaded.kind, loaded.message),
        model: null,
        resultText: null,
        prompt: null,
      };
    }
    const { task, oracle, skills } = loaded;

    const startedAt = now();
    let result: SessionResult;
    try {
      const session = deps.createTaskSession({
        skillsDir: task.skillsDir,
        ...(skills !== undefined && { skills }),
        ...(task.descriptor !== undefined && { descriptor: task.descriptor }),
        maxTurns: task.maxTurns,
      });
      result = await session.run(task.prompt);
    } catch (cause: unknown) {
      // #264 (owner ruling 5): a settings file the CLI loads changed during this task, or an earlier stop's marker
      // still matches. That is not this task's failure: the pack stops, since the file would be loaded by the
      // next task's child. Rethrown past the per-task isolation; `runEval` turns it into exit 2 with no scorecard.
      // #261, ADR-0051: the same for a missed hook canary, a child the harness does not hold, settings the CLI left
      // out and a block that no longer holds: the harness could not run the task, and the next task would meet the same fault.
      if (cause instanceof SettingsChangeDetected || cause instanceof HookCanaryMissed || cause instanceof ChildNotOwned || cause instanceof SettingsNotInEffect || cause instanceof ClaudeFilesBlockRefused) throw cause;
      // #251: a session error can carry the tail of the CLI's stderr, so it is redacted as error text.
      const row = failRow(task.id, 'session-error', errorMessage(cause), cleanError);
      return {
        row: { ...row, volatile: { ...row.volatile, durationMs: now() - startedAt } },
        model: null,
        resultText: null,
        prompt: null,
      };
    }
    const volatile = {
      costUsd: finiteCostOrNull(result.costUsd),
      pricedCostUsd: finiteCostOrNull(result.pricedCostUsd),
      numTurns: result.numTurns,
      durationMs: now() - startedAt,
      resultSubtype: result.resultSubtype,
      // Already cleaned and bounded at capture (session layer).
      refusalSource: result.refusal?.source ?? null,
      refusalFallbackModel: result.refusal?.fallbackModel ?? null,
    };

    try {
      const verdict = validateVerdict(await oracle(result));
      // Output is retained only when phase 2 can ever consume it — a
      // plain oracle-only run (no --challenge) must not hold resultText (already
      // redacted by the session since #112, and redacted again before the adversary)
      // in memory it never retained before (review3 MEDIUM). runChallengePhase
      // is the only reader of these two fields (grep-verified) and it only
      // runs when deps.verifier is defined, so this gate has no other effect.
      const retain = verdict.pass && deps.verifier !== undefined;
      return {
        row: {
          id: task.id,
          pass: verdict.pass,
          failureKind: verdict.pass ? null : 'oracle-fail',
          reason: verdict.reason === undefined ? null : clean(verdict.reason),
          volatile,
        },
        model: result.modelChoice.model,
        resultText: retain ? result.resultText : null,
        prompt: retain ? task.prompt : null,
      };
    } catch (cause: unknown) {
      const row = failRow(task.id, 'oracle-error', errorMessage(cause));
      // The session ran (its cost is already in `volatile`/totalCostUsd)
      // even though the oracle threw — keep the model it used so
      // meta.models and totalCostUsd stay consistent.
      return {
        row: { ...row, volatile },
        model: result.modelChoice.model,
        resultText: null,
        prompt: null,
      };
    }
  };

  return {
    async run(taskDir: string, opts: RunOptions = {}): Promise<GoldenScorecard> {
      if (typeof taskDir !== 'string' || taskDir.length === 0) {
        throw new EvalUsageError('taskDir must be a non-empty string');
      }
      // Validated here, before the directory is touched: an unusable limit is
      // a caller error, not a property of the pack. Only an ABSENT option means
      // the default; `??` would also have mapped a JS caller's null to the
      // default silently (code lens on 11ab959), so null falls through to the
      // integer check and is rejected like any other non-integer.
      const requested = opts.maxTasks; // read once: validator and comparison see one value
      const maxTasks = requested === undefined ? DEFAULT_MAX_TASKS : requested;
      if (!Number.isSafeInteger(maxTasks) || maxTasks < 1) {
        throw new EvalUsageError('maxTasks must be a positive integer');
      }
      // Captured ONCE, here, and used for both the resolve below and the
      // `meta.taskDir` write at the end of the run. Reading `process.cwd()`
      // again at write time would let the two operands disagree: oracles are
      // dynamically imported and execute in-process on the main thread, where
      // `process.chdir` is available, so a hostile task pack could move the
      // working directory between the two reads and put the absolute path
      // back into the field with `isAbsolute()` still false (review finding,
      // 2026-07-31). Reachable only with the arbitrary-code-execution
      // primitive that security-model R-10 already accepts, but the one-line
      // capture removes the window rather than reasoning about it.
      const invocationCwd = process.cwd();
      const root = resolve(invocationCwd, taskDir);
      const files = discoverTaskFiles(root);
      // Before the parse map: a refused pack costs no parse work, no session
      // and no progress line. `root` is already disclosed by the zero-files
      // message and the discovery line below.
      if (files.length > maxTasks) {
        throw new EvalUsageError(
          `found ${files.length} tasks in ${root}, more than the ${maxTasks}-task limit; ` +
            `pass --max-tasks ${files.length} or higher to run them all`,
        );
      }
      const parses = files.map(parseTask);
      assertUniqueIds(parses);
      const tasks = await loadTasks(parses);
      opts.onProgress?.(
        `discovered ${parses.length} task${parses.length === 1 ? '' : 's'} in ${root}`,
      );

      // Phase 1: every oracle scores (durationMs finalized here — two-phase
      // is what makes the differential-invariance property hold) before
      // phase 2 (the challenge) is even considered.
      const scored: ScoredRow[] = [];
      const models = new Set<string>();
      const createdAt = new Date(now()).toISOString();
      for (const [index, task] of tasks.entries()) {
        const outcome = await scoreTask(task);
        scored.push(outcome);
        if (outcome.model !== null) models.add(outcome.model);
        const { row } = outcome;
        const cost =
          row.volatile.costUsd === null ? '' : ` (${formatUsd(row.volatile.costUsd)})`;
        const label = row.pass ? `pass${cost}` : `fail (${row.failureKind ?? 'unknown'})${cost}`;
        opts.onProgress?.(`[${index + 1}/${parses.length}] ${row.id} … ${label}`);
      }

      const { redactSecrets } = deps;
      const verification =
        deps.verifier === undefined
          ? undefined
          : await runChallengePhase(
              scored,
              { redactSecrets, verifier: deps.verifier },
              opts.onProgress,
            );

      const rows = scored.map((s) => s.row);
      const sorted = [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return {
        schemaVersion: 1,
        producer: 'golden',
        meta: {
          createdAt,
          harnessVersion,
          ...portableTaskDir(root, invocationCwd),
          models: [...models].sort(),
        },
        rows: sorted,
        totals: computeTotals(sorted),
        ...(verification !== undefined && { verification }),
      };
    },
  };
}
