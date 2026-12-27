import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { EvalUsageError, toCanonicalJson, UNKNOWN_HARNESS_VERSION } from '../eval/index.js';
import type { HookEventRecord, HookRuntime } from '../hooks/index.js';
import { GuardedReadError, refuseLinkedStore, refuseSymlink } from '../internal/guarded-read.js';
import { boundEcho, loadJsonSettings } from '../internal/settings.js';
import { isBudgetUsd } from '../internal/limits.js';
import { stripBidi, stripInvisibles, TERMINAL_UNSAFE } from '../internal/sanitize.js';
import {
  createPermissionEvaluator,
  createSandbox,
  hasGlobCharacter,
  hasJudgeKey,
  hasSdkKey,
  ownCodeWarnings,
  JudgeSettingsError,
  mergeLayers,
  mergeSandboxLayers,
  parseJudgeSettings,
  parseSdkAllowedMcpServers,
  parseSdkSettings,
  parsePermissionSettings,
  parseSandboxSettings,
  isBlockedFirstToken,
  PermissionSettingsError,
  permissionHook,
  SandboxSettingsError,
  SdkSettingsError,
  sandboxHook,
} from '../security/index.js';
import type { EvaluatorOptions, GrantPolicy, JudgeSettings, RedactResult, SandboxConfig, SettingSource } from '../security/index.js';
import { JUDGE_MODEL } from '../session/index.js';
import type { QueryFn, SpawnChildFn } from '../session/index.js';
import { DEFAULT_ROUTING_TABLE, TASK_SENSITIVITIES, TASK_SHAPES } from '../router/index.js';
import { retainedHookReason, TELEMETRY_EVENT_TYPES } from '../telemetry/index.js';
import { BudgetSettingsError, grantPolicyFor, hasBudgetKey, parseBudgetSettings, builtInDenyHooks, redactErrorText } from '../security/index.js';
import type { ProtectedRoots } from '../security/index.js';
import type { TelemetryEventInput } from '../telemetry/index.js';

/** Default scorecard output directory, shared by eval and redteam (both are
 *  scorecard producers writing through the same `writeScorecard` helper). */
export const EVAL_OUT_DIR = join('.harness', 'eval');

/**
 * Prefix of the warning lines `run` and `eval` compose in the two command
 * files: the settings warnings, the telemetry-record failure, the session
 * onWarning relay, eval's oracle notice and its taskDir suppression. README's
 * Settings section quotes it; src/readme-settings.test.ts pins the quote to
 * this constant and asserts neither command file spells its own prefix. One
 * warning is composed elsewhere: the golden runner's `--challenge` notice
 * (src/eval/golden/runner.ts) carries its own literal and reaches stderr
 * through onProgress, because the runner sits below the CLI in the enforced
 * dependency direction (issue #100).
 */
export const WARNING_PREFIX = 'warning: ';

/** Says why, and returns true, when the database lies behind a link in the project. Opening it refuses that too, but as a crash. */
export function storeRefused(dbPath: string): boolean {
  try {
    refuseLinkedStore(dbPath);
    return false;
  } catch (error: unknown) {
    if (!(error instanceof GuardedReadError)) throw error;
    process.stderr.write(`refusing to run: ${sanitizeDiagnostic(error.message)}\n`);
    return true;
  }
}

// The `--type` values are DERIVED from TELEMETRY_EVENT_TYPES, not hand-copied:
// a fifth event type appears in the usage text without anyone remembering to
// come here. Before this, `--type <t>` was discoverable only by guessing wrong
// and reading `parseTelemetryArgs`'s rejection message (src/cli.ts), which
// renders the same array — so both surfaces now come from one source and
// cannot disagree about what is valid.
// The run line's --shape/--sensitivity lists derive from TASK_SHAPES /
// TASK_SENSITIVITIES the same way (issue #88): the router's validator and
// the usage text share one source for what is valid, so they cannot drift
// apart the way two hand-copied lists would (the in-process-mutation
// residual is issue #123).
// The redteam line's --judge-model list derives from the router TABLE the
// same way (issue #96, U-6): the ids, deduplicated in first-appearance
// order. `parseRedteamArgs` validates against this same array, so a tier
// bump that retires an id changes the usage text and the rejection together.
// The router is not USED for the judge (ADR-0016 decision 6); only its list
// of known ids is read.
// JUDGE_MODEL is appended (issue #242): the judge is decoupled from the
// router, so a router refresh no longer has to carry the measured judge's id
// in its table for an operator to be able to name it. The Set deduplicates if
// a later table names it again. Frozen: a push would widen the validator.
export const JUDGE_MODEL_IDS: readonly string[] = Object.freeze([
  ...new Set<string>([...DEFAULT_ROUTING_TABLE.map((rule) => rule.model), JUDGE_MODEL]),
]);

export const USAGE =
  `Usage: agent-harness-ja run "<prompt>" [--skills-dir <dir>] [--db <path>] [--max-turns <n>] [--shape <${TASK_SHAPES.join('|')}>] [--sensitivity <${TASK_SENSITIVITIES.join('|')}>] [--expected-tokens <n>] [--expected-output-tokens <n>] [--max-budget-usd <usd>] [--os-sandbox] [--no-claude-files-block]\n` +
  '       agent-harness-ja eval [taskDir] [--challenge] [--max-tasks <n>] [--os-sandbox] [--no-claude-files-block]\n' +
  '       agent-harness-ja eval review-catch [--dry-run | --keyed --max-total-usd <usd>] [--items <n>] [--samples <n>]\n' +
  `       agent-harness-ja redteam [--out <dir>] [--update-baseline] [--baseline <path>] [--judge] [--judge-model <${JUDGE_MODEL_IDS.join('|')}>] [--holdout <path>] [--samples <n>]\n` +
  `       agent-harness-ja telemetry export [--db <path>] [--out <file>] [--session <id>] [--type <${TELEMETRY_EVENT_TYPES.join('|')}>] [--scrub-prefix <abs-path>]...\n` +
  '       agent-harness-ja telemetry cost [--db <path>] [--since <YYYY-MM-DD>] [--by model|session|day] [--estimate]\n' +
  '       agent-harness-ja init [dir] [--replace | --rollback | --check]\n' +
  '       agent-harness-ja permissions list\n' +
  '       agent-harness-ja skills lint <dir>\n' +
  '       agent-harness-ja --version';

/** What `--help` prints. The notes are left out of USAGE, which every usage error repeats. */
export const HELP =
  `${USAGE}\n\n` +
  "  --os-sandbox             macOS: Bash calls run in the CLI's own sandbox. It replaces the block around the whole CLI, so MCP servers and the CLI's own programs are not held by it\n" +
  '  --no-claude-files-block  macOS: start the CLI without that block, which closes your Claude files to every program the agent starts';

/**
 * The integer-flag parse the `run` and `eval` flags share (issue #128):
 * digits only, then `parseInt`, then `Number.isSafeInteger`. Returns
 * `undefined` for anything else; the CALLER applies its own floor and words
 * its own message, because the floors differ (`--max-turns` and `--max-tasks`
 * need 1, `--expected-tokens` accepts 0) and the messages are pinned.
 *
 * isSafeInteger, not isInteger: above 2^53 `parseInt` silently rewrites the
 * digits (code lens on 472b1eb), and a bound the operator never typed is worse
 * than a rejection. `redteam --samples` deliberately does not use this: its
 * regex also rejects a leading zero and its range is 1 to 10.
 */
export function parseSafeInt(value: string): number | undefined {
  if (!/^\d+$/.test(value)) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/**
 * The `--max-budget-usd` parse (issue #187): plain decimal digits only (no
 * sign, exponent, leading or trailing dot), then the shared `isBudgetUsd`
 * rule, so `0`, `1e3` and a digit run that overflows to Infinity are all
 * refused. Returns `undefined` for anything else; the caller words the error.
 */
export function parseUsd(value: string): number | undefined {
  if (!/^\d+(\.\d+)?$/.test(value)) return undefined;
  const parsed = Number(value);
  return isBudgetUsd(parsed) ? parsed : undefined;
}

// TERMINAL_UNSAFE itself now lives in src/internal/sanitize.ts, beside the
// JSON_TEXT_UNSAFE that derives from it: the zero-dep leaf is the only home
// reachable by src/eval/**, which eslint blocks from importing src/cli/**.
// The FUNCTION stays here, where all forty-odd of its callers are.

export function sanitizeForTerminal(text: string): string {
  return text.replace(TERMINAL_UNSAFE, ' ');
}

/**
 * `sanitizeForTerminal` plus the bidi controls and every default-ignorable code
 * point, for STDERR DIAGNOSTICS that echo an operator- or repo-named string (a
 * task directory, a skills directory, a baseline path). Issue #127,
 * security-model section 5.
 *
 * A SEPARATE function rather than a fold into `sanitizeForTerminal`, because
 * that one also guards stdout PROSE (model text via `onText`, rendered
 * reports), where ZWJ (emoji sequences), ZWNJ (Persian, Indic), VS16 (emoji
 * presentation) and LRM/RLM (genuine RTL text) are legitimate. Bidi stripping
 * is opt-in per sink (src/internal/sanitize.ts); every stderr diagnostic opts in.
 *
 * Reuses the two existing leaf strippers rather than a third charset:
 * `stripBidi` (bidi controls to a space, so reordered text cannot hide) then
 * `stripInvisibles` (`\p{Default_Ignorable_Code_Point}` plus U+FFF9-FFFB,
 * deleted, so a zero-width byte leaves the visible name intact). The property
 * class is a superset of `\p{Bidi_Control}`; shared.test.ts sweeps both.
 */
export function sanitizeDiagnostic(text: string): string {
  return sanitizeForTerminal(stripInvisibles(stripBidi(text)));
}


// `prefix` names the producer (issue #96): the judge arm writes
// `judge-scorecard-<stamp>.json` beside the heuristic `scorecard-<stamp>.json`,
// so two writes in one second cannot collide.
/** Filesystem-safe scorecard timestamp (spec: arbiter condition 2 — no colons). */
export function scorecardFilename(nowMs: number, prefix = 'scorecard'): string {
  const stamp = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/:/g, '-');
  return `${prefix}-${stamp}.json`;
}

/**
 * A malicious repo must not redirect the scorecard write (spec decision #21):
 * refuse a symlink at the output-dir path. Missing is fine (we mkdir it).
 *
 * The lstat primitive lives in `src/internal/guarded-read.ts` since the
 * settings loader became its third consumer (ADR-0034 decision 4); this
 * keeps the eval layer's error type and message. A stat failure other than
 * ENOENT now surfaces as a message-bearing `GuardedReadError` rather than the
 * raw fs error; both call sites (writeScorecard, the eval pre-flight) map
 * both errors this can raise to a message and an exit 2.
 */
export function refuseSymlinkedDir(path: string): void {
  try {
    refuseSymlink(path, 'directory');
  } catch (error: unknown) {
    if (error instanceof GuardedReadError && error.refusal === 'symlink') {
      throw new EvalUsageError(`refusing to write scorecards: ${path} is a symlink`);
    }
    throw error;
  }
}

/**
 * Write the canonical scorecard under outDir. Every failure maps to a message,
 * never a throw: a failed write means no scorecard was produced, which the
 * caller must surface as exit 2 (ADR-0017 decision #4) — bubbling to the
 * generic exit-1 handler would report it on the code reserved for "ran, at
 * least one row failed". Not just symlink refusals: ENOTDIR (a regular file
 * committed at the output path), EACCES, and ENOSPC all end here too.
 *
 * The file is created with `wx`, so nothing already at a name is ever
 * followed or overwritten (issue #150). A symlink, directory or anything
 * else that is not a regular file at a candidate name is refused with a
 * message naming it. A regular file there (an earlier
 * scorecard from the same second: `redteam` and `eval` share the default
 * out dir and the `scorecard` prefix) is kept, and the new card takes the
 * next free `-<k>` suffix, up to `MAX_SCORECARD_SUFFIX`.
 *
 * Generic over any scorecard envelope (golden, redteam, redteam-judge, ...):
 * the same constraint `toCanonicalJson` requires, so every scorecard
 * producer writes through this one helper instead of duplicating it. The
 * optional filename `prefix` (default `scorecard`) is how the judge arm's
 * write in the same second as the heuristic one lands on its own name.
 */
export function writeScorecard<T extends { rows: ReadonlyArray<{ id: string }> }>(
  scorecard: T,
  outDir: string,
  nowMs: number = Date.now(),
  prefix = 'scorecard',
): { ok: true; path: string } | { ok: false; message: string } {
  const base = scorecardFilename(nowMs, prefix);
  try {
    // ADR-0051: the project's .harness too, and before the mkdir. The agent of an eval task can swap it for a link to
    // a closed place after the pre-flight; the mkdir and the card would then land behind it. Any other parent is the
    // user's own choice of `--out`, and may be a link (`/tmp` on macOS).
    const parent = dirname(outDir);
    if (basename(parent) === '.harness') refuseSymlinkedDir(parent);
    mkdirSync(outDir, { recursive: true });
    // Re-checks only the leaf path (outDir); it narrows the TOCTOU window
    // opened by mkdir but does not close it — an in-process oracle can write
    // anywhere regardless (security-model R-10).
    refuseSymlinkedDir(outDir);
    const json = toCanonicalJson(scorecard);
    for (let k = 0; k <= MAX_SCORECARD_SUFFIX; k += 1) {
      const path = join(outDir, k === 0 ? base : base.replace(/\.json$/, `-${k}.json`));
      // `wx` (O_CREAT|O_EXCL) refuses anything already at the exact name, a
      // symlink included (dangling or not), without following it.
      if (writeExclusive(path, json)) return { ok: true, path };
      // Only an earlier scorecard (a regular file) is stepped past; a
      // symlink, directory or anything else at the name is refused.
      if (!lstatSync(path).isFile()) {
        return { ok: false, message: `refusing to overwrite ${path}: something other than a scorecard is at that name; remove it and re-run` };
      }
    }
    return {
      ok: false,
      message: `refusing to overwrite ${join(outDir, base)}: it and every suffix to -${MAX_SCORECARD_SUFFIX} exist; move them or re-run in another second`,
    };
  } catch (error: unknown) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** Highest `-<k>` suffix a same-second scorecard may take before the write is refused. */
export const MAX_SCORECARD_SUFFIX = 9;

/** Create `path` exclusively; false when something already exists there. Other errors throw. */
function writeExclusive(path: string, data: string): boolean {
  try {
    writeFileSync(path, data, { flag: 'wx' });
    return true;
  } catch (error: unknown) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

/** The one SDK package; the CLI root is the only place it is imported (ADR-0010 decision 1). */
export const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';

export type ImportSdk = () => Promise<{ query: unknown }>;

/**
 * Test seams for `main` and `runEval` (issue #96 PR-B1). `userDir`: the user
 * settings layer, which a vitest worker cannot redirect through HOME because
 * `os.homedir()` reads libuv's environment (lesson 2026-08-28). `importSdk`:
 * the SDK loader, so a test drives the run path with a fake `query` (D8a).
 * Production passes none of them.
 */
export interface CliSeams {
  userDir?: string;
  importSdk?: ImportSdk;
  /** The eval scorecard directory; defaults to `EVAL_OUT_DIR`. A vitest worker cannot chdir, so a test redirects the write here. */
  evalOutDir?: string;
  /** Installs the `run` interrupt handler; defaults to `installSigintHandler`. A test triggers the handler directly instead of signalling the worker. */
  onInterrupt?: (handler: () => void) => () => void;
  /** How the `run` session and each `eval` task session start the bundled CLI (#251, #265); defaults to the session's own, a Node spawn. A test's fake `query` starts no real process, so it passes a stand-in. The `--challenge` adversary does not read it. */
  spawnChild?: SpawnChildFn;
}

const defaultImportSdk: ImportSdk = () => import(SDK_PACKAGE) as Promise<{ query: unknown }>;

/**
 * The CLI's SDK load-and-guard, hoisted on its third consumer (run, eval,
 * redteam --judge; architecture lens A-3, the ADR-0034 rule). An import
 * rejection propagates, so each caller keeps its own policy for it; a module
 * without `query()` is reported on stderr and read as `null`.
 */
export async function loadSdkQuery(importSdk: ImportSdk = defaultImportSdk): Promise<QueryFn | null> {
  const sdk = await importSdk();
  if (typeof sdk.query !== 'function') {
    process.stderr.write(`The installed ${SDK_PACKAGE} does not export query(); check the SDK version.\n`);
    return null;
  }
  return sdk.query as QueryFn;
}

/** The key refusal every keyed command prints; `requiredFor` says why this command needs it (A-3). */
export function apiKeyMissingMessage(requiredFor?: string): string {
  const reason = requiredFor === undefined ? '' : ` (${requiredFor})`;
  return (
    `ANTHROPIC_API_KEY is not set${reason}.\n\n` +
    'Export it, then re-run:\n' +
    '  export ANTHROPIC_API_KEY=sk-ant-...\n\n' +
    'Get a key at https://console.anthropic.com/settings/keys\n'
  );
}

export function readPackageVersion(): string {
  try {
    const raw = readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : UNKNOWN_HARNESS_VERSION;
  } catch {
    return UNKNOWN_HARNESS_VERSION;
  }
}

/** Path-prefixed settings failures from the composition root's combined loader. */
export class SettingsLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettingsLoadError';
  }
}

export interface SecurityComposition {
  permissions: EvaluatorOptions;
  /**
   * Which tools a rule allow must not grant (D-8, #211): every CODE_EXECUTING_TOOLS
   * member, except the `commands`-gated one (Bash) while the USER layer's
   * sandbox has a non-empty `commands` list (`grantPolicyFor`, #218), so the argv check runs before any
   * explicit SDK allow. Computed once; registerSecurityHooks
   * passes it to permissionHook.
   */
  grantPolicy: GrantPolicy;
  sandbox: SandboxConfig;
  /**
   * The session judge (issue #96 PR-B1, spec D1), from the USER layer only;
   * null when absent or `off`. Read by every command that composes security,
   * used only by `run` (D2, R5).
   */
  judge: JudgeSettings | null;
  /**
   * The Claude Code settings sources the SDK child may load (#140, ADR-0040
   * D2), from the USER layer's `sdk.settingSources` only; `[]` (the default)
   * isolates the child. Read by `run` and `eval`. `allowedMcpServers` (#225,
   * ADR-0045), also USER layer only: the MCP servers whose tools the
   * unreviewed-tool deny lets through; `[]` (the default) refuses every MCP tool.
   */
  sdk: { settingSources: SettingSource[]; allowedMcpServers: string[] };
  /**
   * The run's dollar ceiling (#187, ADR-0041 D3), from the USER layer's
   * `budget.maxUsd` only; null means the session default. Read by `run` and `eval`.
   */
  budget: { maxUsd: number | null };
  /** Startup notices for the operator (prompter gaps, risky allowlists, an ignored project judge key). */
  warnings: string[];
}

export const SDK_USER_INHERIT_WARNING =
  'claude code settings: the "user" source is inherited, so the operator\'s ~/.claude settings, hooks and plugins apply to this run (ADR-0040)';
export const SDK_PROJECT_INHERIT_WARNING =
  'claude code settings: the "project" or "local" source is inherited, so the working directory\'s .claude files and CLAUDE.md apply to this run as trusted input (ADR-0040)';
/**
 * #225 (ADR-0045): `sdk.allowedMcpServers` set while no Claude Code settings
 * are inherited. The harness passes the SDK no MCP servers and sets
 * `strictMcpConfig`, so no configured server loads; only a server the CLI
 * adds on its own could match (whether one connects headless is inference).
 */
export const SDK_MCP_UNUSED_WARNING =
  'claude code settings: sdk.allowedMcpServers is set but sdk.settingSources is empty, so no configured MCP server is loaded; only a server the bundled CLI adds on its own could match the list (ADR-0045)';

/**
 * The one settings-time site for what inheriting Claude Code settings implies
 * (#229, architecture review 05/11/2026): every operator warning keyed on the
 * USER layer's `sdk.*` keys is decided here. The agent-file scan is NOT here:
 * it runs in the session (ADR-0046), because a library caller passes
 * `settingSources` straight to `createSession`, and because the managed agents
 * directory loads even when no source is inherited.
 */
export function inheritedSettingsWarnings(sdk: { readonly settingSources: readonly SettingSource[]; readonly allowedMcpServers: readonly string[] }): string[] {
  const warnings: string[] = [];
  if (sdk.settingSources.includes('user')) warnings.push(SDK_USER_INHERIT_WARNING);
  if (sdk.settingSources.includes('project') || sdk.settingSources.includes('local')) warnings.push(SDK_PROJECT_INHERIT_WARNING);
  if (sdk.allowedMcpServers.length > 0 && sdk.settingSources.length === 0) warnings.push(SDK_MCP_UNUSED_WARNING);
  return warnings;
}

export interface ComposeSecurityDeps {
  /**
   * Test seam only, passed through to the shared loader. Omitted, every
   * loader reads through `readSettingsFile`, the guarded reader (symlink
   * refusal, byte cap, O_NOFOLLOW, regular-file check; ADR-0034 decision 5),
   * which is pinned at the `main()` entrypoint for both `run` and `eval`.
   */
  readFile?: (path: string) => string;
  userDir: string;
  projectDir: string;
  /** The harness's package folder. Default: the one the running module is in. A seam for tests. */
  installDir?: string | undefined;
}

/**
 * Loads and merges both security settings layers, and reads the judge from
 * the user layer only (spec D1). Each file is read ONCE and its parsed doc
 * feeds the key-parsers (permissions ADR-0014, sandbox
 * ADR-0015). Module parse errors are re-tagged SettingsLoadError so the
 * shared loader path-prefixes them and main() has one failure type to map to
 * exit 2. Extracted from main() so the composition logic is unit-testable
 * without an SDK or API key.
 */
export function composeSecurity(deps: ComposeSecurityDeps): SecurityComposition {
  const userPath = join(deps.userDir, '.harness', 'settings.json');
  const projectPath = join(deps.projectDir, '.harness', 'settings.json');
  const load = (path: string, isUser: boolean) =>
    loadJsonSettings(
      path,
      (doc) => {
        try {
          return {
            permissions: parsePermissionSettings(doc),
            sandbox: parseSandboxSettings(doc),
            // Decision 9: the project layer's `judge` key is never parsed,
            // so a malformed one can never exit 2; it is only detected.
            judge: isUser ? parseJudgeSettings(doc) : null,
            judgeKeyPresent: hasJudgeKey(doc),
            // D-2: the same rule for `sdk`; the project layer's key is only
            // detected, so a malformed one can never exit 2 or widen sources.
            sdk: isUser ? parseSdkSettings(doc) : [],
            // #225: MCP servers are allowed from the USER layer only, so a cloned repo cannot list one.
            allowedMcpServers: isUser ? parseSdkAllowedMcpServers(doc) : [],
            sdkKeyPresent: hasSdkKey(doc),
            // #187 D3: the same rule for `budget`; a project cap is never parsed.
            budget: isUser ? parseBudgetSettings(doc) : null,
            budgetKeyPresent: hasBudgetKey(doc),
          };
        } catch (error: unknown) {
          if (
            error instanceof PermissionSettingsError ||
            error instanceof SandboxSettingsError ||
            error instanceof JudgeSettingsError ||
            error instanceof SdkSettingsError ||
            error instanceof BudgetSettingsError
          ) {
            throw new SettingsLoadError(error.message);
          }
          throw error;
        }
      },
      { permissions: { rules: [] }, sandbox: {}, judge: null, judgeKeyPresent: false, sdk: [], allowedMcpServers: [], sdkKeyPresent: false, budget: null, budgetKeyPresent: false },
      SettingsLoadError,
      deps.readFile,
    );
  const user = load(userPath, true);
  const project = load(projectPath, false);
  const permissions = mergeLayers(user.permissions, project.permissions);
  const sandbox = mergeSandboxLayers(user.sandbox, project.sandbox);

  const warnings: string[] = ownCodeWarnings(deps.installDir);
  if (project.judgeKeyPresent) {
    warnings.push(`ignoring "judge" in ${projectPath}: the judge is configured only in ~/.harness/settings.json`);
  }
  if (project.sdkKeyPresent) {
    warnings.push(`ignoring "sdk" in ${projectPath}: Claude Code settings sources are configured only in ~/.harness/settings.json`);
  }
  if (project.budgetKeyPresent) {
    warnings.push(`ignoring "budget" in ${projectPath}: the budget is configured only in ~/.harness/settings.json`);
  }
  warnings.push(...inheritedSettingsWarnings({ settingSources: user.sdk, allowedMcpServers: user.allowedMcpServers }));
  // No prompter is wired yet (no interactive mode), so every 'ask' resolves
  // to deny — fail closed, but tell the settings author (ADR-0014 §4).
  if (
    (permissions.rules ?? []).some((r) => r.decision === 'ask') ||
    permissions.defaultDecision === 'ask'
  ) {
    warnings.push(
      "settings contain 'ask' permissions but no prompter is configured; 'ask' will deny (ADR-0014 §4)",
    );
  }
  // Shell runners, argv-passthrough exec wrappers and shell builtins are DENIED by the sandbox
  // regardless of the allowlist; surface the conflict at startup. Uses the same
  // predicate the gate enforces with, so the warning never drifts from the
  // blocklist (ADR-0015 §3).
  const blocked = (sandbox.commands?.allow ?? []).filter((entry) => isBlockedFirstToken(entry));
  if (blocked.length > 0) {
    warnings.push(
      `sandbox command allowlist includes ${blocked.join(', ')} — shell runners, exec wrappers and shell builtins (exec, eval, command, builtin, source, .) defeat first-token enforcement and are always denied (ADR-0015 §3)`,
    );
  }
  // Path entries are prefix-matched, so a glob-shaped one is matched
  // literally: it allows only a directory with that exact name (usually none
  // exists), and everything under the intended prefix is denied with no signal (issue #107, ADR-0034 decision 2). Warn
  // only; the entry still parses and still denies. Each layer is checked
  // BEFORE the intersection merge, which would drop an entry the other layer
  // lacks, and the warning names the file so the author knows where to edit.
  warnings.push(
    ...globPathWarnings(user.sandbox, userPath),
    ...globPathWarnings(project.sandbox, projectPath),
  );
  // USER layer only (ADR-0040 D-8): the merge (intersectDimension) returns the project list when the
  // user has none, so a cloned repo's commands list must not unlock the grant. The merged list stays the gate.
  const grantPolicy = grantPolicyFor(user.sandbox);
  return {
    permissions,
    grantPolicy,
    sandbox,
    judge: user.judge,
    sdk: { settingSources: user.sdk, allowedMcpServers: user.allowedMcpServers },
    budget: { maxUsd: user.budget },
    warnings,
  };
}

/**
 * Registers the security pre-tool hooks in their ONE shipped order, for every
 * command that builds a session (`run`, `eval`). The three built-in denies
 * come first, from `builtInDenyHooks` in its order: self-protection (#188,
 * ADR-0042), the tool-name deny (#230: the code-execution, ungated-tool and
 * unreviewed-tool denies of #211, #219 and #225, given the USER layer's
 * `sdk.allowedMcpServers`), and the argument deny (the remote-agent deny,
 * #225, ADR-0045, and the background-Bash deny, #250, in one hook). They
 * read no settings themselves, so no rule, grant or absent sandbox dimension
 * can let a call they deny through, and
 * their reason is the one reported. Then permissions, then the sandbox as the
 * backstop: the deny outcome is identical (the runtime denies
 * on the first throw), but rule-attributed permission reasons are more
 * actionable, so they get first say (ADR-0015 section 4). The sandbox also
 * runs after a grant is returned, so a sandbox deny always overrides it
 * (ADR-0040 D3). `security.grantPolicy` is passed through unchanged.
 */
export function registerSecurityHooks(
  hooks: Pick<HookRuntime, 'register'>,
  security: Pick<SecurityComposition, 'permissions' | 'grantPolicy' | 'sandbox' | 'sdk'>,
  protectedRoots: ProtectedRoots,
): void {
  for (const deny of builtInDenyHooks(protectedRoots, { allowedMcpServers: security.sdk.allowedMcpServers })) hooks.register('pre-tool', deny);
  hooks.register('pre-tool', permissionHook(createPermissionEvaluator(security.permissions), undefined, security.grantPolicy));
  hooks.register('pre-tool', sandboxHook(createSandbox(security.sandbox)));
}

/**
 * The fixed form of a glob-shaped path entry, only when it is exact: a
 * trailing `/*` or `/**` stripped to a remainder that is itself glob-free and
 * non-empty. Anything else (`/x/a?b`, `/*`, `/x/*\/y`) gets no suggestion.
 */
function prefixFixFor(entry: string): string | null {
  const stripped = entry.replace(/\/\*{1,2}$/, '');
  return stripped !== entry && stripped !== '' && !hasGlobCharacter(stripped) ? stripped : null;
}

function globPathWarnings(sandbox: SandboxConfig, settingsPath: string): string[] {
  return (sandbox.paths?.allow ?? []).filter(hasGlobCharacter).map((entry) => {
    const fix = prefixFixFor(entry);
    const hint = fix === null ? '' : `; write '${boundEcho(fix)}' to allow that directory and everything under it`;
    return `sandbox path entry '${boundEcho(entry)}' in ${boundEcho(settingsPath)} contains a glob character, but the path allowlist is prefix-based and matches the entry literally, so it allows only a directory with that exact name, not what the pattern suggests${hint} (ADR-0015 §2)`;
  });
}

/**
 * Telemetry sentinel when the secret redactor fails (fail-closed, never raw).
 * Third copy of this literal (src/session/session.ts, src/eval/scorecard/
 * sanitize.ts); each site pins it by test, and ADR-0008's Revisit-if fires at
 * the FOURTH copy: extract to src/internal/ then, not before.
 */
const REDACTION_FAILED = '[REDACTION FAILED]';

/**
 * REQUIRED, not optional, on purpose: an optional redactor with a raw fallback
 * is exactly the standing trap this closes (the memory seam has one because
 * the session's redactor is an injected optional dep; here the composition
 * root always holds `redact`, so the type can demand it). This is a
 * compile-time pin against OMISSION (a caller cannot leave the redactor out),
 * not a runtime guarantee about what the supplied redactor does.
 */
export interface HookTelemetryDeps {
  redactSecrets: (text: string) => RedactResult;
}

/**
 * Redact THEN bound, in that order (session.ts's transform-then-truncate
 * contract): truncating first can slice a secret at the boundary into a
 * fragment too short for its rule to match. The cap itself belongs to
 * telemetry (`retainedHookReason`, HOOK_EVENT_REASON_MAX): the module that
 * owns the payload shape owns its bound, and the memory copy of the same
 * string is designed to the same ceiling (see the constant's doc comment for
 * the one-unit convention difference). The WHOLE transform sits inside the
 * try and the result is type-checked: a redactor that throws, or returns
 * anything but a string, stores the sentinel. Either failure escaping here
 * would reach the hook sink, which swallows throws (src/hooks/runtime.ts),
 * and the row would be dropped silently.
 * Control characters are not stripped here: the store's write-path
 * sanitizer already does that for every payload string.
 */
/**
 * An escaped error's message for a command-line sink, redacted (issue #251,
 * owner ruling 20/11/2026). The session puts the last bytes of the bundled
 * CLI's stderr on the error it rejects with, as the CLI wrote them, and what
 * the CLI can write there is not known in full. A library caller gets that
 * error untouched; the command line passes the whole message through the
 * redactor before it prints it. Fail-closed like `retainedReason`: a redactor
 * that throws, or returns anything but a string, gives the fixed sentinel.
 */
export function redactedErrorMessage(error: unknown, redactSecrets: (text: string) => RedactResult): string {
  const message = error instanceof Error ? error.message : String(error);
  try {
    // Invisibles and control characters come out BEFORE the redactor looks (`redactErrorText` says why).
    const { redacted } = redactErrorText(message, redactSecrets);
    return typeof redacted === 'string' ? redacted : REDACTION_FAILED;
  } catch {
    return REDACTION_FAILED;
  }
}

/** The line the entry point prints for an error that escaped a command: redacted, then cleared of control characters. */
export function fatalErrorLine(error: unknown, redactSecrets: (text: string) => RedactResult): string {
  return `error: ${sanitizeDiagnostic(redactedErrorMessage(error, redactSecrets))}`;
}

function retainedReason(reason: string, deps: HookTelemetryDeps): ReturnType<typeof retainedHookReason> {
  try {
    const { redacted } = deps.redactSecrets(reason);
    // An array or array-like with a small .length passes a length cut
    // without throwing; the store would then reject the non-string reason
    // with a throw the sink swallows, and the row would vanish silently.
    return retainedHookReason(typeof redacted === 'string' ? redacted : REDACTION_FAILED);
  } catch {
    return retainedHookReason(REDACTION_FAILED);
  }
}

/**
 * Maps a hook runtime record onto telemetry's structural hook-event payload.
 * Lives in cli/shared.ts (not hooks/ or telemetry/) so those two modules stay
 * import-free peers (ADR-0011); cli.ts (and any other cli/ command module)
 * imports it from here.
 *
 * The `reason` of a denied-by-hook or hook-error row is ANY registered hook's
 * throw message, so it is attacker-influenced in principle even though the
 * shipped hooks emit value-free reasons (ADR-0031 decision 1). It passes the
 * same ORDER of redact-then-truncate as the memory summary's `denied[]` copy,
 * to the same ceiling (ADR-0031 decision 4; issue #75). The sibling `tool`
 * field is model-requested too; it is control-char sanitized by the store but
 * neither redacted nor length-bound here, outside #75's scope, named so this
 * mapper is not read as bounding every attacker-influenced string on the row.
 *
 * A `granted-by-rule` row is the audit trail of every `allow` the session
 * returned to the SDK (ADR-0040 D3): the session's SDK-facing reason is one
 * source-neutral literal, so the rule identity lives only on this row.
 */
export function hookRecordToTelemetryInput(
  record: HookEventRecord,
  ids: { sessionId: string; turnId: string },
  deps: HookTelemetryDeps,
): TelemetryEventInput {
  const base = { type: 'hook-event' as const, sessionId: ids.sessionId, turnId: ids.turnId };
  if (record.kind === 'denied-by-hook' || record.kind === 'granted-by-rule') {
    return {
      ...base,
      payload: {
        kind: record.kind,
        event: record.event,
        tool: record.tool,
        ...retainedReason(record.reason, deps),
        handlerIndex: record.handlerIndex,
      },
    };
  }
  if (record.kind === 'hook-error') {
    return {
      ...base,
      payload: {
        kind: record.kind,
        event: record.event,
        ...retainedReason(record.reason, deps),
        handlerIndex: record.handlerIndex,
      },
    };
  }
  return {
    ...base,
    payload: { kind: record.kind, event: record.event, handlersFired: record.handlersFired },
  };
}
