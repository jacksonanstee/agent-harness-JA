import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';

import {
  createGoldenRunner,
  createVerifier,
  DEFAULT_MAX_TASKS,
  EvalUsageError,
  toMarkdown,
} from '../eval/index.js';
import type { AdversaryFn, AdversaryResult, TaskSessionConfig, Verifier } from '../eval/index.js';
import { createHookRuntime } from '../hooks/index.js';
import { buildChildSettings, buildToollessChildEnv, childConfigDir } from '../internal/child-env.js';
import { GuardedReadError } from '../internal/guarded-read.js';
import { OS_SANDBOX_START_LINE, osSandboxRefusal, osSandboxRefusedKeys } from '../internal/os-sandbox.js';
import { createMemoryStore } from '../memory/index.js';
import type { MemoryStore } from '../memory/index.js';
import { route } from '../router/index.js';
import { agentScanFor, assertNoPendingSettingsChange, ChildNotOwned, ClaudeFilesBlockRefused, createSession, HookCanaryMissed, SettingsChangeDetected, settingsEnvScanFor, SettingsNotInEffect, settingsWatchFor } from '../session/index.js';
// #251: off the session barrel on purpose (it is not package API); the adversary is a CLI child like the judge.
import { spawnChildProcess } from '../session/child-process.js';
import type { SpawnChildFn, ToollessCli } from '../session/index.js';
import type { QueryFn, SdkHookCallback, SdkMessage, SdkResultMessage, Session } from '../session/index.js';
import {
  AgentDefinitionRefused,
  SettingsEnvRefused,
  redact,
  scan,
  buildProtectedRoots,
} from '../security/index.js';
import { load as loadSkills } from '../skills/index.js';
import { createTelemetryStore, openTelemetryDatabase } from '../telemetry/index.js';
import type { TelemetryStore } from '../telemetry/index.js';
import { withClaudeFiles } from './claude-files-start.js';
import type { ClaudeFilesStart } from './claude-files-start.js';
import {
  apiKeyMissingMessage,
  composeSecurity,
  EVAL_OUT_DIR,
  hookRecordToTelemetryInput,
  loadSdkQuery,
  parseSafeInt,
  readPackageVersion,
  registerSecurityHooks,
  refuseSymlinkedDir,
  sanitizeDiagnostic,
  sanitizeForTerminal,
  SettingsLoadError,
  USAGE,
  WARNING_PREFIX,
  writeScorecard,
} from './shared.js';
import type { CliSeams, SecurityComposition } from './shared.js';

export interface EvalArgs {
  command: 'eval';
  taskDir: string;
  challenge: boolean;
  /** Pre-flight pack-size limit; the runner's default unless --max-tasks is passed. */
  maxTasks: number;
  /** `--os-sandbox` (#271); key absent when not given. */
  osSandbox?: true;
  /** `--no-claude-files-block` (ADR-0051); key absent when not given. */
  noClaudeFilesBlock?: true;
}

/**
 * Local ParseResult-shaped return: eval-command.ts must not import from
 * ../cli.js (that would be a real import cycle, since cli.ts imports this
 * module for EvalArgs/parseEvalArgs/runEval).
 */
type EvalParseResult =
  | { ok: true; value: EvalArgs }
  | { ok: false; error: string };

export function parseEvalArgs(argv: string[]): EvalParseResult {
  // Hand-written if-ladder on purpose, not a parser library: 4 flags
  // (three booleans, and --max-tasks with a value) plus one positional. Revisit at 10
  // flags in one parser. --max-tasks uses the shared parseSafeInt (#128).
  let taskDir = './eval/golden';
  let positionalSeen = false;
  let challenge = false;
  let osSandbox = false;
  let noClaudeFilesBlock = false;
  // The default is the runner's own constant, imported rather than hand-copied,
  // so the flagless limit cannot drift from what run() enforces (issue #95).
  let maxTasks: number = DEFAULT_MAX_TASKS;
  // Indexed, not for...of: --max-tasks takes a value from argv[i + 1]. A
  // repeated flag reassigns, so the last value wins, as every run flag does.
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) break;
    if (arg === '--challenge') {
      challenge = true;
      continue;
    }
    if (arg === '--os-sandbox') {
      osSandbox = true;
      continue;
    }
    if (arg === '--no-claude-files-block') {
      noClaudeFilesBlock = true;
      continue;
    }
    if (arg === '--max-tasks') {
      const value = argv[i + 1];
      if (value === undefined) {
        return { ok: false, error: `Missing value for ${arg}. ${USAGE}` };
      }
      // Floor 1: zero tasks is not a run.
      const parsed = parseSafeInt(value);
      if (parsed === undefined || parsed < 1) {
        return { ok: false, error: `--max-tasks must be a positive integer. ${USAGE}` };
      }
      maxTasks = parsed;
      i += 1;
      continue;
    }
    // Any dash: a mistyped flag must not read as a folder name (write `./-x`).
    if (arg.startsWith('-')) {
      return { ok: false, error: `Unknown flag '${arg}'. ${USAGE}` };
    }
    if (positionalSeen) {
      return { ok: false, error: `Unexpected extra argument '${arg}'. ${USAGE}` };
    }
    taskDir = arg;
    positionalSeen = true;
  }
  return { ok: true, value: { command: 'eval', taskDir, challenge, maxTasks, ...(osSandbox ? { osSandbox } : {}), ...(noClaudeFilesBlock ? { noClaudeFilesBlock } : {}) } };
}

// E-4: the adversary is a de-fanged single completion — maxTurns 1 bounds the
// agentic loop, the deny-all PreToolUse hook fail-closes any tool call the
// model attempts in its one turn. Never wrapped in createSession (no memory/
// telemetry pollution). Both controls exist in the typed QueryOptions today.
// #140 D-4: always isolated (never the operator's settingSources), the judge's five keys.
// #254, #255: those keys do not stop the CLI running a scheduled job or expanding an `@path` in
// the prompt, so the child gets the forced environment on both layers too, read at call time.
// ADR-0051: `cli`, when given, is how its CLI is started beside the task sessions': its own folder and spawn function.
export const buildAdversary =
  (query: QueryFn, model: string, cli?: ToollessCli): AdversaryFn =>
  async (prompt: string, signal?: AbortSignal): Promise<AdversaryResult> => {
    const denyAll: SdkHookCallback = async () => ({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'adversary calls are tool-free (E-4, ADR-0020)',
      },
    });
    // #261: without this a timed-out call's CLI child runs on until the endpoint answers.
    const abortController = new AbortController();
    const onAbort = (): void => abortController.abort();
    if (signal?.aborted === true) abortController.abort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    let text = '';
    let costUsd: number | null = null;
    try {
      for await (const message of query({
        prompt,
        options: {
          model,
          maxTurns: 1,
          settingSources: [],
          strictMcpConfig: true,
          tools: [],
          skills: [],
          persistSession: false,
          verbatimPrompts: true,
          // #251: the adversary runs no tool, so it inherits an allowlist and not the operator's environment.
          env: buildToollessChildEnv(process.env, cli?.dir),
          ...(cli === undefined ? {} : { cwd: cli.dir }),
          settings: buildChildSettings(),
          settingsDelivery: 'initialize',
          // #251: every CLI child is started by the harness's own spawn function.
          spawnClaudeCodeProcess: cli?.spawn ?? spawnChildProcess,
          hooks: { PreToolUse: [{ hooks: [denyAll], onFailure: 'block' }] },
          abortController,
        },
      })) {
        const m = message as SdkMessage;
        if (m.type === 'result') {
          const r = m as SdkResultMessage;
          text = r.result ?? '';
          costUsd =
            typeof r.total_cost_usd === 'number' && Number.isFinite(r.total_cost_usd)
              ? r.total_cost_usd
              : null;
        }
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    return { text, costUsd };
  };

export interface EvalSessionFactoryDeps {
  query: QueryFn;
  security: SecurityComposition;
  telemetry: TelemetryStore;
  memory: MemoryStore;
  /** Test seam: the session factory (R5 pin). Default `createSession`. */
  create?: typeof createSession;
  /** Where the protected `.harness` directories are (#188); each task adds its own skills root. */
  selfProtection: { userDir: string; projectDir: string; claudeConfigDir: string | undefined };
  /** Test seam (#251): how each task session starts the bundled CLI. Default: the session's own, a Node spawn. */
  spawnChild?: SpawnChildFn;
  /** `--os-sandbox` (#271): every task session's Bash calls run in the CLI's sandbox. */
  osSandbox?: boolean;
  /** What the command decided about the user's Claude files (ADR-0051): the same for every task session. */
  claudeFiles: ClaudeFilesStart;
}

/**
 * One eval task's session (moved out of runEval for the R5 pin, issue #96
 * PR-B1). Eval stays heuristic: `security.judge` is read (a malformed user
 * block exits 2 on eval too, G-5) and deliberately never used; the deps carry
 * no `judge` key (ADR-0037).
 */
export function makeEvalSessionFactory(deps: EvalSessionFactoryDeps): (config: TaskSessionConfig) => Session {
  const { query, security, telemetry, memory } = deps;
  const create = deps.create ?? createSession;
  return (config) => {
    const sessionId = randomUUID();
    const turnId = randomUUID();
    const hooks = createHookRuntime({
      onEvent: (record) => {
        const result = telemetry.record(
          hookRecordToTelemetryInput(record, { sessionId, turnId }, { redactSecrets: redact }),
        );
        if (!result.ok) {
          process.stderr.write(
            `${WARNING_PREFIX}telemetry hook-event record failed: ${sanitizeDiagnostic(result.error.message)}\n`,
          );
        }
      },
    });
    // #188: eval's DB is in memory; the project .harness (the operator's real
    // telemetry DB, scorecards) is protected as a directory anyway.
    // `./skills` as well as the task's own: a later `run` in this directory loads it by default.
    const protectedRoots = buildProtectedRoots({
      ...deps.selfProtection,
      privateDirs: deps.claudeFiles.files.folders,
      skillsDir: ['./skills', ...(config.skillsDir === null ? [] : [config.skillsDir])],
      dbPath: null,
    });
    registerSecurityHooks(hooks, security, protectedRoots);
    return create(
      {
        query,
        hooks,
        memory,
        // ADR-0051: read before the first session; a program an earlier task left running could have swapped the folder since.
        loadSkills: (dir) => config.skills ?? loadSkills(dir),
        route,
        telemetry,
        scanInjection: (text) => scan(text),
        redactSecrets: (text) => redact(text),
        // #229: the same home directory the settings were read from.
        scanAgents: agentScanFor(deps.selfProtection.userDir),
        scanSettingsEnv: settingsEnvScanFor(deps.selfProtection.userDir),
        // #264: the settings-change watch, with its marker under the same home directory.
        watchSettings: settingsWatchFor(deps.selfProtection.userDir),
        ...(deps.spawnChild === undefined ? {} : { spawnChild: deps.spawnChild }),
      },
      {
        skillsDir: config.skillsDir,
        settingSources: security.sdk.settingSources,
        claudeFiles: deps.claudeFiles.files,
        claudeFilesBlock: deps.claudeFiles.block,
        ...(deps.osSandbox === true ? { osSandbox: { denyWrite: protectedRoots.roots.flatMap((r) => r.forms) } } : {}),
        maxTurns: config.maxTurns,
        // #187: the user file's cap, like run; none leaves the session default.
        ...(security.budget.maxUsd === null ? {} : { maxBudgetUsd: security.budget.maxUsd }),
        ...(config.descriptor !== undefined && { descriptor: config.descriptor }),
        generateId: () => sessionId,
        turnId,
        // No onText: eval's stdout is the scorecard, nothing else.
        onWarning: (message) =>
          process.stderr.write(`${WARNING_PREFIX}${sanitizeDiagnostic(message)}\n`),
      },
    );
  };
}

export async function runEval(args: EvalArgs, seams: CliSeams = {}): Promise<number> {
  const sandboxRefusal = args.osSandbox === true ? osSandboxRefusal(process.platform) : null;
  if (sandboxRefusal !== null) {
    process.stderr.write(`refusing to run: ${sandboxRefusal}\n`);
    return 2;
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    process.stderr.write(apiKeyMissingMessage('required for eval'));
    return 2;
  }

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

  const about = { settingSources: security.sdk.settingSources, home: seams.userDir ?? homedir(), secondCli: args.challenge };
  return withClaudeFiles(args, about, (claudeFiles) => startEval(args, seams, security, claudeFiles));
}

/** The rest of `eval`, with the child's config folder set. */
async function startEval(args: EvalArgs, seams: CliSeams, security: SecurityComposition, claudeFiles: ClaudeFilesStart): Promise<number> {
  const evalOutDir = seams.evalOutDir ?? EVAL_OUT_DIR;
  const osSandbox = args.osSandbox === true;

  // Pre-flight, before any spend: the write path must be trustworthy. A
  // symlink is an EvalUsageError; a directory that cannot be stat'ed at all
  // (EACCES, ENOTDIR) is a GuardedReadError since ADR-0034 and is mapped to
  // the same exit 2 with its message, where it used to crash uncaught.
  try {
    refuseSymlinkedDir('.harness');
    refuseSymlinkedDir(evalOutDir);
  } catch (error: unknown) {
    if (error instanceof EvalUsageError || error instanceof GuardedReadError) {
      process.stderr.write(`${sanitizeDiagnostic(error.message)}\n`);
      return 2;
    }
    throw error;
  }

  // #229 (ADR-0046): the same agent-file scan every task's session runs, once
  // up front, so a refused file is exit 2 with no scorecard, as on `run`; the
  // per-task scan stays as the backstop for a file that changes mid-eval.
  const agentScan = agentScanFor(seams.userDir ?? homedir())(security.sdk.settingSources);
  if (agentScan.refusals.length > 0) {
    process.stderr.write(`refusing to run: ${sanitizeDiagnostic(new AgentDefinitionRefused(agentScan.refusals).message)}\n`);
    return 2;
  }

  // #250: the same pre-flight for the settings-env scan; the per-task scan stays as the backstop.
  const settingsEnvRefusals = settingsEnvScanFor(seams.userDir ?? homedir())(security.sdk.settingSources, osSandboxRefusedKeys(osSandbox));
  if (settingsEnvRefusals.length > 0) {
    process.stderr.write(`refusing to run: ${sanitizeDiagnostic(new SettingsEnvRefused(settingsEnvRefusals).message)}\n`);
    return 2;
  }

  // #264: the same pre-flight for the marker an earlier settings-change stop left; each task's session checks it again.
  try {
    assertNoPendingSettingsChange(settingsWatchFor(seams.userDir ?? homedir()), (line) => process.stderr.write(`${WARNING_PREFIX}${sanitizeDiagnostic(line)}\n`));
  } catch (error: unknown) {
    if (!(error instanceof SettingsChangeDetected)) throw error;
    process.stderr.write(`refusing to run: ${sanitizeDiagnostic(error.message)}\n`);
    return 2;
  }

  const query = await loadSdkQuery(seams.importSdk);
  if (query === null) return 2;
  if (osSandbox) process.stderr.write(`${OS_SANDBOX_START_LINE}\n`);

  // Report-only second pass over already-passed tasks (E-4): the adversary is
  // routed the same way any other task descriptor is, and both the AdversaryFn
  // and the model id recorded on the scorecard come from the SAME route()
  // result — never re-derived separately, so they can't drift apart.
  let verifier: Verifier | undefined;
  if (args.challenge) {
    const adversaryChoice = route({ shape: 'review', sensitivity: 'low', expected_tokens: 8_000 });
    verifier = createVerifier({
      adversary: buildAdversary(query, adversaryChoice.model, claudeFiles.toollessCli?.(seams.spawnChild ?? spawnChildProcess)),
      adversaryModelId: adversaryChoice.model,
    });
  }

  // Oracle execution is arbitrary in-process code from the task directory
  // (docs/security-model.md R-10) — say so before the first import.
  process.stderr.write(
    `${WARNING_PREFIX}golden-eval oracles are arbitrary code from the task directory, executed in-process — only run eval on repos you trust (security-model R-10)\n`,
  );

  // In-memory DB per eval run: never contaminates the operator's real
  // .harness/telemetry.db (spec decision #15).
  const db = openTelemetryDatabase({ path: ':memory:' });
  try {
    const telemetry = createTelemetryStore(db);
    const memory = createMemoryStore(db);

    const createTaskSession = makeEvalSessionFactory({
      query,
      security,
      telemetry,
      memory,
      osSandbox,
      claudeFiles,
      selfProtection: { userDir: seams.userDir ?? homedir(), projectDir: process.cwd(), claudeConfigDir: childConfigDir(process.env) },
      ...(seams.spawnChild === undefined ? {} : { spawnChild: seams.spawnChild }),
    });

    const runner = createGoldenRunner({
      createTaskSession,
      redactSecrets: (text) => redact(text),
      harnessVersion: readPackageVersion(),
      ...(verifier !== undefined && { verifier }),
    });

    let scorecard;
    try {
      scorecard = await runner.run(args.taskDir, {
        maxTasks: args.maxTasks,
        onProgress: (line) => process.stderr.write(`${sanitizeDiagnostic(line)}\n`),
      });
    } catch (error: unknown) {
      if (error instanceof EvalUsageError) {
        process.stderr.write(`${sanitizeDiagnostic(error.message)}\n`);
        return 2;
      }
      // #264 (owner ruling 5): a settings file changed during a task. The pack stops there, with no scorecard:
      // the file is still on disk, and the next task's child would load it at start-up. #261: a missed hook canary and
      // a child the harness does not hold stop it too, and so do settings the CLI left out and a block that no longer holds (ADR-0051).
      if (error instanceof SettingsChangeDetected || error instanceof HookCanaryMissed || error instanceof ChildNotOwned || error instanceof SettingsNotInEffect || error instanceof ClaudeFilesBlockRefused) {
        process.stderr.write(`eval stopped: ${sanitizeDiagnostic(error.message)}\n`);
        return 2;
      }
      throw error;
    }

    // Write the JSON scorecard BEFORE anything hits stdout: a symlink planted
    // between the pre-flight check and here must still honor the exit-2
    // contract (ADR-0017 decision #4 — exit 2 means no scorecard produced).
    // Once the markdown below reaches stdout that contract can no longer be
    // kept, so writeScorecard maps every failure to a message, none bubble.
    const written = writeScorecard(scorecard, evalOutDir);
    if (!written.ok) {
      process.stderr.write(`${sanitizeDiagnostic(written.message)}\n`);
      return 2;
    }
    process.stderr.write(`scorecard written to ${sanitizeDiagnostic(written.path)}\n`);
    // Operator-facing only: the terminal already saw the absolute root in the
    // discovery progress line above, so this discloses nothing new. The
    // RETAINED artefact is what suppression protects (issue #64, ADR-0030).
    if (scorecard.meta.taskDirForm === 'suppressed') {
      process.stderr.write(
        `${WARNING_PREFIX}${sanitizeDiagnostic(
          'meta.taskDir suppressed in the written scorecard (working directory is not at or above the task directory)',
        )}\n`,
      );
    }

    process.stdout.write(sanitizeForTerminal(toMarkdown(scorecard)));

    // E-4 report-only contract: verification findings AND verification
    // failures never contribute to totals.failed — this line is
    // verifier-independent (differential invariance test pins it).
    return scorecard.totals.failed === 0 ? 0 : 1;
  } finally {
    db.close();
  }
}
