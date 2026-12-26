#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import {
  apiKeyMissingMessage,
  composeSecurity,
  fatalErrorLine,
  hookRecordToTelemetryInput,
  loadSdkQuery,
  redactedErrorMessage,
  parseSafeInt,
  parseUsd,
  readPackageVersion,
  registerSecurityHooks,
  sanitizeDiagnostic,
  sanitizeForTerminal,
  SettingsLoadError,
  USAGE,
  WARNING_PREFIX,
} from './cli/shared.js';
import { childConfigDir } from './internal/child-env.js';
import { DEFAULT_MAX_TURNS } from './internal/limits.js';
import { escapeJsonText } from './internal/sanitize.js';
import { GuardedReadError, refuseAncestorSymlinks, refuseSymlink } from './internal/guarded-read.js';
import { formatUsd } from './internal/money.js';
import { OS_SANDBOX_START_LINE, osSandboxRefusal } from './internal/os-sandbox.js';
import { installSigintHandler } from './cli/interrupt.js';
import { judgeStartLine, judgeSummaryLines, runJudgeDeps } from './cli/run-judge.js';
import {
  formatBudgetGapLine,
  formatBudgetStartLine,
  formatCliDeniedWarning,
  formatInterruptedLine,
  formatRefusalLine,
  formatRunSummaryLine,
  formatTokenField,
} from './cli/run-lines.js';
import { sdkStartLine } from './cli/run-sdk.js';
import type { CliSeams, SecurityComposition } from './cli/shared.js';
import { parseEvalArgs, runEval } from './cli/eval-command.js';
import type { EvalArgs } from './cli/eval-command.js';
import { parseReviewCatchArgs, runReviewCatchCommand } from './cli/review-catch-command.js';
import type { ReviewCatchArgs } from './cli/review-catch-command.js';
import { parseInitArgs, runInit } from './cli/init-command.js';
import type { InitArgs } from './cli/init-command.js';
import { parsePermissionsArgs, runPermissionsList } from './cli/permissions-command.js';
import type { PermissionsListArgs } from './cli/permissions-command.js';
import { parseTelemetryCostArgs, runTelemetryCost } from './cli/telemetry-cost-command.js';
import type { TelemetryCostArgs } from './cli/telemetry-cost-command.js';
import { parseSkillsArgs, runSkillsLint } from './cli/skills-command.js';
import type { SkillsLintArgs } from './cli/skills-command.js';
import { parseRedteamArgs, runRedteamCommand } from './cli/redteam-command.js';
import type { RedteamArgs } from './cli/redteam-command.js';
import { createHookRuntime } from './hooks/index.js';
import { createMemoryStore, DEFAULT_DB_PATH } from './memory/index.js';
import { route, TASK_SENSITIVITIES, TASK_SHAPES } from './router/index.js';
import type { TaskDescriptor, TaskSensitivity, TaskShape } from './router/index.js';
import { agentScanFor, ChildNotOwned, CONTEXT_FULL_SUBTYPE, createSession, DEFAULT_DESCRIPTOR, HookCanaryMissed, SettingsChangeDetected, settingsEnvScanFor, settingsWatchFor } from './session/index.js';
import type { SessionResult } from './session/index.js';
import {
  AgentDefinitionRefused,
  SettingsEnvRefused,
  redact,
  scan,
  buildProtectedRoots,
} from './security/index.js';
import { load as loadSkills } from './skills/index.js';
import {
  createTelemetryStore,
  hasHomeShapedStrings,
  openTelemetryDatabase,
  parseScrubPrefix,
  scrubEvent,
  TELEMETRY_EVENT_TYPES,
} from './telemetry/index.js';
import type { TelemetryEventType, TelemetryFilter } from './telemetry/index.js';

// Pure-move re-exports (E-3 CG8, extended E-4 T8): API-compat only now —
// src/cli.test.ts still imports these from './cli.js', but full behavior
// coverage for parseEvalArgs/parseRedteamArgs moved to their own command
// test files; only reachability through parseArgs is pinned here.
export {
  refuseSymlinkedDir,
  sanitizeForTerminal,
  scorecardFilename,
  writeScorecard,
} from './cli/shared.js';
export { composeSecurity, hookRecordToTelemetryInput, SettingsLoadError } from './cli/shared.js';
export { parseEvalArgs } from './cli/eval-command.js';
export { parseRedteamArgs } from './cli/redteam-command.js';
export type { RedteamArgs } from './cli/redteam-command.js';
export {
  formatBudgetGapLine,
  formatBudgetStartLine,
  formatCliDeniedWarning,
  formatInterruptedLine,
  formatModelClaim,
  formatRefusalLine,
  formatRunSummaryLine,
} from './cli/run-lines.js';

export interface RunArgs {
  command: 'run';
  prompt: string;
  skillsDir: string;
  dbPath: string;
  maxTurns: number;
  /** DEFAULT_DESCRIPTOR plus any --shape/--sensitivity/--expected-tokens overrides (issue #88). */
  descriptor: TaskDescriptor;
  /** `--expected-output-tokens`: CLI-only guess for the cost estimate (#192); key absent when not given. */
  outputGuess?: number;
  /** `--max-budget-usd` (#187); key absent when not given, so user settings, then the session default, apply. */
  maxBudgetUsd?: number;
  /** `--os-sandbox` (#271); key absent when not given. */
  osSandbox?: true;
}

export interface TelemetryExportArgs {
  command: 'telemetry-export';
  dbPath: string;
  /** Output file; null writes JSONL to stdout. */
  out: string | null;
  sessionId: string | null;
  type: TelemetryEventType | null;
  /**
   * Validated `--scrub-prefix` values in argument order (marker ordinals are
   * 1-based positions in this array). Empty means no scrub: the default
   * export body is byte-identical to what it was before the flag existed.
   */
  scrubPrefixes: string[];
}

export type CliArgs = RunArgs | TelemetryExportArgs | TelemetryCostArgs | EvalArgs | ReviewCatchArgs | RedteamArgs | InitArgs | PermissionsListArgs | SkillsLintArgs;

export type ParseResult =
  | { ok: true; value: CliArgs }
  | { ok: false; error: string };

export function parseArgs(argv: string[]): ParseResult {
  if (argv[0] === 'telemetry') {
    return parseTelemetryArgs(argv.slice(1));
  }
  if (argv[0] === 'eval' && argv[1] === 'review-catch') {
    return parseReviewCatchArgs(argv.slice(2));
  }
  if (argv[0] === 'eval') {
    return parseEvalArgs(argv.slice(1));
  }
  if (argv[0] === 'redteam') {
    return parseRedteamArgs(argv.slice(1));
  }
  if (argv[0] === 'init') {
    return parseInitArgs(argv.slice(1));
  }
  if (argv[0] === 'permissions') {
    return parsePermissionsArgs(argv.slice(1));
  }
  if (argv[0] === 'skills') {
    return parseSkillsArgs(argv.slice(1));
  }
  return parseRunArgs(argv);
}

function parseTelemetryArgs(argv: string[]): ParseResult {
  // Hand-written if-ladder on purpose, not a parser library: 5 flags, all
  // value flags in one branch. Revisit at 10 flags in one parser, where the
  // ladder stops fitting a screen. Integers go through parseSafeInt (#128).
  const [subcommand, ...rest] = argv;
  if (subcommand === 'cost') return parseTelemetryCostArgs(rest);
  if (subcommand !== 'export') {
    return { ok: false, error: `Unknown telemetry subcommand '${subcommand ?? ''}'. ${USAGE}` };
  }

  let dbPath = DEFAULT_DB_PATH;
  let out: string | null = null;
  let sessionId: string | null = null;
  let type: TelemetryEventType | null = null;
  const scrubPrefixes: string[] = [];

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === undefined) break;
    if (
      arg === '--db' ||
      arg === '--out' ||
      arg === '--session' ||
      arg === '--type' ||
      arg === '--scrub-prefix'
    ) {
      const value = rest[i + 1];
      if (value === undefined) {
        return { ok: false, error: `Missing value for ${arg}. ${USAGE}` };
      }
      if (arg === '--db') dbPath = value;
      if (arg === '--out') out = value;
      if (arg === '--session') sessionId = value;
      if (arg === '--type') {
        if (!(TELEMETRY_EVENT_TYPES as readonly string[]).includes(value)) {
          return {
            ok: false,
            error: `--type must be one of ${TELEMETRY_EVENT_TYPES.join('|')}. ${USAGE}`,
          };
        }
        type = value as TelemetryEventType;
      }
      if (arg === '--scrub-prefix') {
        const parsedPrefix = parseScrubPrefix(value);
        if (!parsedPrefix.ok) {
          return { ok: false, error: `${parsedPrefix.error}. ${USAGE}` };
        }
        scrubPrefixes.push(parsedPrefix.value);
      }
      i += 1;
    } else {
      return { ok: false, error: `Unexpected argument '${arg}'. ${USAGE}` };
    }
  }

  return {
    ok: true,
    value: { command: 'telemetry-export', dbPath, out, sessionId, type, scrubPrefixes },
  };
}

export function parseRunArgs(argv: string[]): ParseResult {
  // Hand-written if-ladder on purpose, not a parser library: 9 flags,
  // the value flags in one branch, plus the prompt positional. Revisit at 10 flags
  // in one parser. Integers go through parseSafeInt (#128), floors per flag;
  // the dollar cap through parseUsd (#187).
  const [command, ...rest] = argv;
  if (command !== 'run') {
    return { ok: false, error: `Unknown command '${command ?? ''}'. ${USAGE}` };
  }

  let prompt: string | null = null;
  let skillsDir = './skills';
  let dbPath = DEFAULT_DB_PATH;
  let maxTurns: number = DEFAULT_MAX_TURNS;
  // Descriptor defaults are the session's own fallback values, imported
  // rather than hand-copied, so the flagless route cannot drift (issue #88).
  let shape = DEFAULT_DESCRIPTOR.shape;
  let sensitivity = DEFAULT_DESCRIPTOR.sensitivity;
  let expectedTokens = DEFAULT_DESCRIPTOR.expected_tokens;
  let outputGuess: number | undefined;
  let maxBudgetUsd: number | undefined;
  let osSandbox = false;

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === undefined) break;
    if (
      arg === '--skills-dir' ||
      arg === '--db' ||
      arg === '--max-turns' ||
      arg === '--shape' ||
      arg === '--sensitivity' ||
      arg === '--expected-tokens' ||
      arg === '--expected-output-tokens' ||
      arg === '--max-budget-usd'
    ) {
      const value = rest[i + 1];
      if (value === undefined) {
        return { ok: false, error: `Missing value for ${arg}. ${USAGE}` };
      }
      if (arg === '--skills-dir') skillsDir = value;
      if (arg === '--db') dbPath = value;
      if (arg === '--max-turns') {
        const parsed = parseSafeInt(value);
        if (parsed === undefined || parsed < 1) {
          return { ok: false, error: `--max-turns must be a positive integer. ${USAGE}` };
        }
        maxTurns = parsed;
      }
      if (arg === '--shape') {
        if (!(TASK_SHAPES as readonly string[]).includes(value)) {
          return { ok: false, error: `--shape must be one of ${TASK_SHAPES.join('|')}. ${USAGE}` };
        }
        shape = value as TaskShape;
      }
      if (arg === '--sensitivity') {
        if (!(TASK_SENSITIVITIES as readonly string[]).includes(value)) {
          return {
            ok: false,
            error: `--sensitivity must be one of ${TASK_SENSITIVITIES.join('|')}. ${USAGE}`,
          };
        }
        sensitivity = value as TaskSensitivity;
      }
      if (arg === '--expected-tokens') {
        // 0 is valid: route() accepts any non-negative finite number and the
        // golden-task schema says minimum 0. This bound matches the layer the
        // value feeds, deliberately unlike --max-turns's >= 1.
        const parsed = parseSafeInt(value);
        if (parsed === undefined) {
          return { ok: false, error: `--expected-tokens must be a non-negative integer. ${USAGE}` };
        }
        expectedTokens = parsed;
      }
      if (arg === '--expected-output-tokens') {
        const parsed = parseSafeInt(value);
        if (parsed === undefined) {
          return { ok: false, error: `--expected-output-tokens must be a non-negative integer. ${USAGE}` };
        }
        outputGuess = parsed;
      }
      if (arg === '--max-budget-usd') {
        const parsed = parseUsd(value);
        if (parsed === undefined) {
          return { ok: false, error: `--max-budget-usd must be a number of US dollars greater than 0, such as 2.50. ${USAGE}` };
        }
        maxBudgetUsd = parsed;
      }
      i += 1;
    } else if (arg === '--os-sandbox') {
      osSandbox = true;
    } else if (arg.startsWith('--')) {
      return { ok: false, error: `Unknown flag '${arg}'. ${USAGE}` };
    } else if (prompt === null) {
      prompt = arg;
    } else {
      return { ok: false, error: `Unexpected extra argument '${arg}'. ${USAGE}` };
    }
  }

  if (prompt === null || prompt.trim() === '') {
    return { ok: false, error: `A non-empty prompt is required. ${USAGE}` };
  }

  return {
    ok: true,
    value: {
      command: 'run',
      prompt,
      skillsDir,
      dbPath,
      maxTurns,
      descriptor: { shape, sensitivity, expected_tokens: expectedTokens },
      ...(outputGuess === undefined ? {} : { outputGuess }),
      ...(maxBudgetUsd === undefined ? {} : { maxBudgetUsd }),
      ...(osSandbox ? { osSandbox } : {}),
    },
  };
}

function runTelemetryExport(args: TelemetryExportArgs): number {
  const db = openTelemetryDatabase({ path: args.dbPath });
  try {
    const store = createTelemetryStore(db);
    const filter: TelemetryFilter = {};
    if (args.sessionId !== null) filter.sessionId = args.sessionId;
    if (args.type !== null) filter.type = args.type;
    const events = store.query(filter);
    // JSON.stringify escapes C0 controls and lone surrogates and NOTHING ELSE:
    // U+007F, the whole C1 block, U+2028/U+2029 and every bidi/invisible
    // character reach the output RAW (swept, internal/sanitize.test.ts).
    // `sessionId`/`turnId` are REFUSED on the write path since issue #51, so
    // they no longer arrive here verbatim through `record()`. This escape is
    // still load-bearing, for the residual that fix left: rows written by a
    // binary older than #51, or by another writer straight into the shared
    // SQLite file, which is what rowToEvent's "never trust a shared DB file
    // blindly" validation exists for. Do not read the #51 gate as making this
    // redundant, and do not "fix" the residual by sanitizing ids on write:
    // ADR-0011 R-k records why refusal, not substitution, is correct for an
    // identity column.
    //
    // escapeJsonText
    // re-encodes each of those as a `\uXXXX` JSON escape: valid JSON that
    // parses back to the identical value, so the export stays lossless for
    // machine consumers while the file is safe to `cat`. Lossless holds for
    // the DEFAULT export only: `--scrub-prefix` is the one opt-in LOSSY
    // transform, applied to the events before this stringify pass and
    // signalled per emitted row (ADR-0031 decision 7).
    //
    // Applied ONCE to the whole body so the two sinks are byte-identical. The
    // previous stdout-only `sanitizeForTerminal` pass was both insufficient
    // (bidi passed straight through) and lossy (it substituted a space, so the
    // stdout copy of a row parsed to a DIFFERENT value than the --out copy).
    // It is not kept as a second pass: JSON_TEXT_UNSAFE is derived from
    // TERMINAL_UNSAFE, so it is a superset by construction and the pass would
    // be a no-op. The containment test enforces that instead.
    const scrubbing = args.scrubPrefixes.length > 0;
    let lines: string;
    if (scrubbing) {
      let scrubbedRows;
      try {
        scrubbedRows = events.map((event, index) => {
          try {
            return scrubEvent(event, args.scrubPrefixes);
          } catch (error: unknown) {
            const reason = error instanceof Error ? error.message : String(error);
            throw new Error(
              `--scrub-prefix refused row ${index + 1} of ${events.length}: ${reason}`,
              { cause: error },
            );
          }
        });
      } catch (error: unknown) {
        // A hostile row (depth bomb, key-collision plant) refuses the WHOLE
        // scrubbed export, loudly, with the row's position so the operator can
        // filter it out via --session/--type — the rowToEvent precedent: never
        // emit a partial artefact. The message carries no untrusted bytes by
        // construction; sanitize anyway, this is a terminal sink.
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`error: ${sanitizeDiagnostic(message)}\n`);
        return 1;
      }
      lines = scrubbedRows.map((row) => JSON.stringify(row)).join('\n');
      if (scrubbedRows.some((row) => hasHomeShapedStrings(row))) {
        // Survivor nudge: the scrub ran but home-shaped paths remain (wrong or
        // misspelt prefix, case variant, NFC/NFD mismatch). Observe-only,
        // stderr, no row data echoed; stdout/--out bytes are untouched.
        process.stderr.write(
          'note: home-directory-shaped paths remain after --scrub-prefix; ' +
            'the prefix must match the stored bytes exactly (case and unicode form included).\n',
        );
      }
    } else {
      lines = events.map((event) => JSON.stringify(event)).join('\n');
      if (events.some((event) => hasHomeShapedStrings(event))) {
        // One static stderr line, echoing no row data; stdout/--out bytes are
        // untouched, so forgetting the flag stays visible without becoming a
        // silent transform (design E v2, finding 16). Runs on RAW event values:
        // review executed the serialised form and JSON's backslash-doubling
        // made the Windows arm unmatchable here.
        process.stderr.write(
          'note: this export contains home-directory-shaped paths in cleartext; ' +
            're-run with --scrub-prefix <path> to replace a prefix in the export copy.\n',
        );
      }
    }
    const body = escapeJsonText(events.length > 0 ? `${lines}\n` : '');
    if (args.out !== null) {
      writeFileSync(args.out, body);
    } else {
      process.stdout.write(body);
    }
    return 0;
  } finally {
    db.close();
  }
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

const EXIT_INTERRUPTED = 130;
/** 128 plus SIGPIPE's number: what a shell reports for a command stopped because its reader had gone. */
const EXIT_READER_GONE = 141;
const HELP_WORDS: readonly (string | undefined)[] = ['--help', '-h', 'help'];

export async function main(argv: string[], seams: CliSeams = {}): Promise<number> {
  if (HELP_WORDS.includes(argv[0])) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (argv[0] === '--version') {
    process.stdout.write(`${readPackageVersion()}\n`);
    return 0;
  }
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    // Parse errors echo the offending argv verbatim (e.g. an attacker-named
    // entry pulled in by a glob); sanitize before it reaches the terminal,
    // same as every command's own output sinks.
    process.stderr.write(`${sanitizeDiagnostic(parsed.error)}\n`);
    return 2;
  }

  if (parsed.value.command === 'telemetry-export') {
    return runTelemetryExport(parsed.value);
  }

  if (parsed.value.command === 'telemetry-cost') {
    return runTelemetryCost(parsed.value, {
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
    });
  }

  if (parsed.value.command === 'review-catch') {
    return runReviewCatchCommand(parsed.value, seams);
  }
  if (parsed.value.command === 'eval') {
    return runEval(parsed.value, seams);
  }

  if (parsed.value.command === 'redteam') {
    // Async since issue #96 (`--judge` awaits the judge arm); `main` already
    // awaits `runEval` the same way.
    return await runRedteamCommand(parsed.value, { userDir: seams.userDir ?? homedir() });
  }

  if (parsed.value.command === 'init') {
    return runInit(parsed.value, undefined, { userDir: seams.userDir ?? homedir() });
  }

  if (parsed.value.command === 'permissions-list') {
    return runPermissionsList(parsed.value, undefined, { userDir: seams.userDir ?? homedir() });
  }

  if (parsed.value.command === 'skills-lint') {
    return runSkillsLint(parsed.value);
  }

  if (!process.env.ANTHROPIC_API_KEY) {
    process.stderr.write(apiKeyMissingMessage());
    return 2;
  }

  const { prompt, skillsDir, dbPath, maxTurns, descriptor, outputGuess, maxBudgetUsd: flagBudget, osSandbox } = parsed.value;

  const sandboxRefusal = osSandbox === true ? osSandboxRefusal(process.platform) : null;
  if (sandboxRefusal !== null) {
    process.stderr.write(`refusing to run: ${sandboxRefusal}\n`);
    return 2;
  }

  // A malicious clone can commit its skills directory as a symlink whose
  // target escapes the project; load() realpaths the root and scans the
  // target, injecting skill-shaped files into the system prompt at
  // system-prompt authority (issue #92, ADR-0006). Refuse a symlink AT the
  // named directory, or on the way to it below cwd (issue #114), before the
  // SDK is reached. This is deliberately narrower
  // than the eval path's containSkillsDir (ADR-0017): on the run path the
  // OPERATOR chooses the directory and may legitimately point it outside cwd
  // (`--skills-dir /abs/dir`, whose ancestors like macOS /tmp are OS-owned
  // symlinks), so containment against cwd would reject a valid choice; the
  // components below cwd are the repo-committable ones when cwd is the clone's
  // root (a run from a subdirectory is not covered, R-20). A
  // non-symlink error (unreadable) is NOT made fatal here: load() already
  // treats a directory it cannot stat as a non-fatal empty load, and lstat
  // failing means load() cannot follow a symlink silently either, so the gap
  // does not reopen.
  try {
    refuseSymlink(resolve(skillsDir), 'skills directory');
    refuseAncestorSymlinks(resolve(skillsDir), process.cwd());
  } catch (error: unknown) {
    if (error instanceof GuardedReadError && error.refusal !== 'unreadable') {
      process.stderr.write(`refusing to load skills: ${sanitizeDiagnostic(error.message).replace(/\r/g, '\\r').replace(/\n/g, '\\n')}\n`);
      return 2;
    }
    if (!(error instanceof GuardedReadError)) throw error;
  }

  // Security settings composition (permissions ADR-0014, sandbox ADR-0015).
  // A present-but-malformed file aborts the run before any tool executes —
  // fail loud, never fail open.
  let security: SecurityComposition;
  try {
    security = composeSecurity({
      userDir: seams.userDir ?? homedir(),
      projectDir: process.cwd(),
    });
  } catch (error: unknown) {
    if (error instanceof SettingsLoadError) {
      process.stderr.write(`${sanitizeDiagnostic(error.message)}\n`);
      return 2;
    }
    throw error;
  }
  for (const warning of security.warnings) {
    process.stderr.write(`${WARNING_PREFIX}${sanitizeDiagnostic(warning)}\n`);
  }

  const query = await loadSdkQuery(seams.importSdk);
  if (query === null) return 2;
  if (security.judge !== null) process.stderr.write(`${judgeStartLine(security.judge)}\n`);
  const sdkLine = sdkStartLine(security.sdk.settingSources);
  if (sdkLine !== null) process.stderr.write(`${sdkLine}\n`);
  if (osSandbox === true) process.stderr.write(`${OS_SANDBOX_START_LINE}\n`);

  // One shared connection: openTelemetryDatabase runs the migration runner,
  // which owns the shared-DB schema (memory's DDL is migration 001).
  const db = openTelemetryDatabase({ path: dbPath });
  const telemetry = createTelemetryStore(db);

  // Pre-generated correlation ids: hook events fire before the SDK reports
  // its session id, so every telemetry writer keys on the harness-side ids.
  const harnessSessionId = randomUUID();
  const turnId = randomUUID();
  const hooks = createHookRuntime({
    onEvent: (record) => {
      const result = telemetry.record(
        hookRecordToTelemetryInput(record, { sessionId: harnessSessionId, turnId }, { redactSecrets: redact }),
      );
      if (!result.ok) {
        process.stderr.write(
          `${WARNING_PREFIX}telemetry hook-event record failed: ${sanitizeDiagnostic(result.error.message)}\n`,
        );
      }
    },
  });
  // Order (the built-in denies from builtInDenyHooks, then permissions, then
  // sandbox) lives in registerSecurityHooks. #188: the run's own state is protected.
  const protectedRoots = buildProtectedRoots({
    userDir: seams.userDir ?? homedir(),
    projectDir: process.cwd(),
    skillsDir,
    dbPath,
    // The same CLAUDE_CONFIG_DIR the child is handed (round 3 of the #254/#255 review).
    claudeConfigDir: childConfigDir(process.env),
  });
  registerSecurityHooks(hooks, security, protectedRoots);

  // #187 D3: flag > user settings > the session's default. Only absence
  // falls through: both sources are already validated by isBudgetUsd.
  const maxBudgetUsd = flagBudget ?? security.budget.maxUsd ?? undefined;
  // Security fold (#187): a cap from the flag or the settings file is named
  // in every `run` transcript (eval applies the settings cap silently).
  if (maxBudgetUsd !== undefined) {
    const source = flagBudget !== undefined ? '--max-budget-usd' : '~/.harness/settings.json';
    process.stderr.write(`${formatBudgetStartLine(maxBudgetUsd, source)}\n`);
  }
  const interrupt = new AbortController();

  const session = createSession(
    {
      query,
      hooks,
      memory: createMemoryStore(db),
      loadSkills,
      route,
      telemetry,
      scanInjection: (text) => scan(text),
      redactSecrets: (text) => redact(text),
      // #229: the agent-file scan reads the same home directory as the settings.
      scanAgents: agentScanFor(seams.userDir ?? homedir()),
      // #250: the settings-env scan reads the same home directory.
      scanSettingsEnv: settingsEnvScanFor(seams.userDir ?? homedir()),
      // #264: the settings-change watch reads the same files, and keeps its marker under the same home directory.
      watchSettings: settingsWatchFor(seams.userDir ?? homedir()),
      ...(seams.spawnChild === undefined ? {} : { spawnChild: seams.spawnChild }),
      ...runJudgeDeps(security.judge, query),
    },
    {
      settingSources: security.sdk.settingSources,
      ...(osSandbox === true ? { osSandbox: { denyWrite: protectedRoots.roots.flatMap((r) => r.forms) } } : {}),
      skillsDir,
      maxTurns,
      descriptor,
      ...(outputGuess === undefined ? {} : { outputGuess }),
      ...(maxBudgetUsd === undefined ? {} : { maxBudgetUsd }),
      signal: interrupt.signal,
      generateId: () => harnessSessionId,
      turnId,
      onText: (text) => process.stdout.write(`${sanitizeForTerminal(text)}\n`),
      onWarning: (message) => process.stderr.write(`${WARNING_PREFIX}${sanitizeDiagnostic(message)}\n`),
    },
  );

  // #187 D5: the first Ctrl-C aborts the run (stop hook and turn-cost row
  // still written); a second one kills the process (installSigintHandler).
  const uninstallInterrupt = (seams.onInterrupt ?? installSigintHandler)(() => interrupt.abort());
  // A closed stdout (`| head`) stops the run the same way, or it would spend on to its cap with nobody reading.
  // It is noticed at the next text the run prints, not before.
  let readerGone = false;
  const onStdoutError = (error: NodeJS.ErrnoException): void => {
    ignoreClosedPipe(error);
    if (readerGone) return;
    readerGone = true;
    process.stderr.write('[harness] stdout was closed, so the run is being stopped\n');
    interrupt.abort();
  };
  process.stdout.on('error', onStdoutError);
  const interruptedCode = (): number => (readerGone ? EXIT_READER_GONE : EXIT_INTERRUPTED);
  let result: SessionResult;
  try {
    result = await session.run(prompt);
  } catch (error: unknown) {
    // #229: a loadable agent file the harness cannot vouch for refuses the run before the SDK is called.
    if (error instanceof AgentDefinitionRefused) {
      process.stderr.write(`refusing to run: ${sanitizeDiagnostic(error.message)}\n`);
      return 2;
    }
    // #250: a settings file whose env block would undo a forced child variable refuses the run the same way.
    if (error instanceof SettingsEnvRefused) {
      process.stderr.write(`refusing to run: ${sanitizeDiagnostic(error.message)}\n`);
      return 2;
    }
    // #251: the CLI began the turn without running the session's prompt hook, or was not started through
    // the harness's spawn function; the session stopped the run. (Thrown only when the operator did not interrupt.)
    if (error instanceof HookCanaryMissed || error instanceof ChildNotOwned) {
      process.stderr.write(`run stopped: ${sanitizeDiagnostic(error.message)}\n`);
      return 2;
    }
    // #264: a settings file the CLI loads changed during the run and the session stopped it, or an earlier
    // stop's marker still matches (or a folder is too large to watch, #270) and the run was refused before the SDK was called. The lines naming the file
    // were warned already. (Thrown only when the operator did not interrupt.)
    if (error instanceof SettingsChangeDetected) {
      process.stderr.write(`${error.killOutcome === null ? 'refusing to run' : 'run stopped'}: ${sanitizeDiagnostic(error.message)}\n`);
      return 2;
    }
    // #251: the error may carry the tail of the CLI's stderr, raw. Nothing leaves `run` unredacted: the message
    // the entry point prints is the redacted one. (A library caller of `createSession` gets the error as thrown.)
    // eslint-disable-next-line preserve-caught-error -- the caught error is the unredacted text; a `cause` would carry it out with this one
    if (!interrupt.signal.aborted) throw new Error(redactedErrorMessage(error, redact));
    process.stderr.write(`${formatInterruptedLine(null)}\n`);
    return interruptedCode();
  } finally {
    uninstallInterrupt();
    process.stdout.removeListener('error', onStdoutError);
  }

  process.stdout.write(formatRunSummaryLine(result));
  const stopLine = formatStopLine(result);
  if (stopLine !== null) process.stderr.write(`${stopLine}\n`);
  const budgetGapLine = formatBudgetGapLine(result);
  if (budgetGapLine !== null) process.stderr.write(`${budgetGapLine}\n`);
  // The interrupt raced the end of the stream: the run returned, but it was
  // still the operator's Ctrl-C, so the exit says so (review fold).
  const interruptedLine = result.interrupted ? formatInterruptedLine(result.costUsd) : null;

  const cliDeniedWarning = formatCliDeniedWarning(result.cliDenied);
  if (cliDeniedWarning !== null) process.stderr.write(`${cliDeniedWarning}\n`);

  // ADR-0025: a refusal must never read as an empty success. This can fire
  // alongside exit 0, when a fallback swap produced a genuine answer.
  const refusalLine = formatRefusalLine(result.refusal, result.stopReason);
  if (refusalLine !== null) process.stderr.write(`${refusalLine}\n`);

  // Issue #84 (D5/U-5) and #145 B2a (spec D5): a one-line summary of the model-facing
  // controls, and a WARNING line whenever a rewrite did not land clean or a failed
  // call's output could only be annotated (never rewritten). Counts only — no secret
  // bytes. `rewrite(s) applied` counts the redaction pass only; an applied withhold
  // is counted once, under its own word (r2 N3b). The problem clause stays kind-blind.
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
  process.stderr.write(
    `[harness] model-facing: ${appliedRewrites} rewrite(s) applied, ` +
      `${result.outputAnnotations.length} injection note(s)` +
      `${appliedWithholds > 0 ? `, ${appliedWithholds} withhold(s) applied` : ''}\n`,
  );
  if (problemRewrites > 0 || failureAnnotations > 0) {
    process.stderr.write(
      `${WARNING_PREFIX}model-facing enforcement incomplete: ${problemRewrites} rewrite(s) ` +
        `leaked/unobserved/unrewritten/failed-closed, ${failureAnnotations} failed-call result(s) ` +
        `annotated but NOT rewritten (no rewrite channel on a failed call, #84)\n`,
    );
  }

  // Issue #96 PR-B1 (spec D7): the judge's own line, after the model-facing one; its spend is not in cost= above.
  if (result.judge !== null) {
    const lines = judgeSummaryLines(result.judge);
    process.stderr.write(`${lines.summary}\n`);
    if (lines.capWarning !== null) process.stderr.write(`${WARNING_PREFIX}${lines.capWarning}\n`);
  }

  if (interruptedLine !== null) {
    process.stderr.write(`${interruptedLine}\n`);
    return interruptedCode();
  }
  return result.resultSubtype === 'success' ? 0 : 1;
}

/** npx and a global install start this file through a symlink, and `node dist/cli` leaves out `.js`: `resolve` handles both. */
function isEntryPoint(): boolean {
  try {
    const started = createRequire(import.meta.url).resolve(process.argv[1] ?? '');
    return realpathSync(started) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false; // argv[1] is not a file: this module was imported
  }
}

/**
 * `process.exit` drops what a pipe has not taken yet, so both streams are
 * written out first.
 */
function exitWhenWritten(code: number): void {
  process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
}

/** A reader that has gone (`| head`) is no failure: the command keeps its own exit code (`run` stops, see `onStdoutError`). Any other write error still ends the process. */
function ignoreClosedPipe(error: NodeJS.ErrnoException): void {
  if (error.code !== 'EPIPE') throw error;
}

if (isEntryPoint()) {
  // Before `main`: the error of a first write is raised before its promise settles.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', ignoreClosedPipe);
  main(process.argv.slice(2)).then(exitWhenWritten, (error: unknown) => {
    process.stderr.write(`${fatalErrorLine(error, redact)}\n`);
    exitWhenWritten(1);
  });
}
