import type { Readable, Writable } from 'node:stream';

import type { ModelChoice, TaskDescriptor } from '../router/index.js';
import type { FireResult, HookEvent, HookPayloadMap, HookRuntime } from '../hooks/index.js';
import type { MemoryStore } from '../memory/index.js';
import type { LoadResult, SkillError } from '../skills/index.js';
import type { TelemetryStore } from '../telemetry/index.js';
import type { AgentScanResult, ClaudeFiles, InitCheck, JudgeCallResult, RedactResult, RootsSnapshot, ScanResult, SettingsChange, SettingsEnvRefusal, SettingsEnvSource, SettingSource } from '../security/index.js';

/**
 * Minimal structural view of the Claude Agent SDK surface the session uses.
 * The SDK's own types are not imported here so tests can inject plain fakes
 * and the harness only depends on the fields it actually reads.
 */

export interface SdkTextBlock {
  type: 'text';
  text: string;
}

export interface SdkSystemMessage {
  type: 'system';
  subtype: string;
  session_id?: string;
}

export interface SdkAssistantMessage {
  type: 'assistant';
  message: { content: unknown[] };
}

export interface SdkUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

/**
 * Minimal structural view of the SDK's `SDKPermissionDenial` (sdk.d.ts:3893),
 * read from the result message's `permission_denials` (issue #209, ADR-0040).
 * `tool_input` is deliberately NOT modelled: it is untrusted and may carry
 * secrets, and the harness drops it at the parse, so the type forbids reading
 * it. Parity-pinned in sdk-types.test.ts.
 */
export interface SdkPermissionDenial {
  tool_name: string;
  tool_use_id: string;
}

/** One entry of the result's `modelUsage` (sdk.d.ts `ModelUsage`; #212). */
export interface SdkModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  cacheCreationEphemeral5mInputTokens?: number;
  cacheCreationEphemeral1hInputTokens?: number;
  webSearchRequests: number;
  costUSD: number;
}

export interface SdkResultMessage {
  type: 'result';
  subtype: string;
  result?: string;
  /** With `terminal_reason`, how the CLI reports a run it ended at a full context (#258, `context-stop.ts`). Optional so drift reads as absent. */
  is_error?: boolean;
  terminal_reason?: string;
  session_id: string;
  /** Declared optional (unlike the SDK) so drift yields null, not undefined-typed-as-number. */
  num_turns?: number;
  total_cost_usd?: number;
  usage?: SdkUsage;
  /**
   * Per-model usage and the CLI's own cost for each (#212). Declared optional
   * so drift yields null; the parse tolerates any shape at runtime, since the
   * stream is untrusted.
   */
  modelUsage?: Record<string, SdkModelUsage>;
  /**
   * Why the model stopped. The SDK declares this on BOTH result variants
   * (success and error) as an open `string | null`; declared optional here so
   * drift yields null rather than undefined-typed-as-string. `'refusal'` is the
   * value this harness branches on (ADR-0025).
   */
  stop_reason?: string | null;
  /**
   * Declared on BOTH result variants. The owner's keyed capture of 27/10/2026
   * (46899fd) observed it carrying the CLI floor's `ask` refusal of a Bash call
   * (isolated-floor) AND the harness's own PreToolUse hook denial of a Bash call
   * under the same tool_use_id (cli-denied-overlap): the array is a union, not
   * only the CLI's refusals (issue #209). Declared optional here so drift yields an
   * empty list; the parse additionally tolerates a non-array or malformed
   * entries at runtime, since the stream is untrusted.
   */
  permission_denials?: SdkPermissionDenial[];
}

/**
 * The SDK's two refusal banners (ADR-0025). `model_refusal_no_fallback` ends the
 * turn as an error; `model_refusal_fallback` means the turn was retried on
 * `fallback_model` and the swap was made persistent for the session, so the
 * answering model is NOT the one the router chose.
 *
 * Both are documented by the SDK as absent from older CLIs, which is why
 * `SdkResultMessage.stop_reason` is read as a second, independent channel.
 * `api_refusal_explanation` and the banners' required `content` field are
 * deliberately not modelled: both are model-authored prose (the SDK calls the
 * explanation unstable, display-only) and capturing either would open a new
 * untrusted channel into two retained sinks. ADR-0025 decision 2.
 *
 * `original_model` is declared but deliberately unread, which is a narrow
 * exception to ADR-0010's "only the fields the harness reads": it is part of the
 * banner contract this type documents, and the test fixtures set it for
 * fidelity. The harness does NOT reconcile it against `modelChoice.model`; the
 * answering model is reported via `fallback_model` instead.
 */
export interface SdkModelRefusalMessage {
  type: 'system';
  subtype: 'model_refusal_no_fallback' | 'model_refusal_fallback';
  original_model?: string;
  fallback_model?: string;
  /** Open string: new categories ship on the wire ahead of schema updates. */
  api_refusal_category?: string | null;
  session_id?: string;
}

/**
 * Minimal structural view of the SDK's `SDKUserMessage` (sdk.d.ts:4292), read
 * by the in-band rewrite verifier (issue #84, D4). Only the fields the harness
 * reads are modelled: the message envelope (whose `content` carries the
 * `tool_result` blocks) and `parent_tool_use_id`. `content` is `unknown`
 * because the SDK types it `string | Array<ContentBlockParam>` and the verifier
 * walks it structurally. Parity-pinned both directions in sdk-types.test.ts.
 */
export interface SdkUserMessage {
  type: 'user';
  message: { content: unknown };
  parent_tool_use_id?: string | null;
}

export type SdkMessage =
  | SdkSystemMessage
  | SdkAssistantMessage
  | SdkModelRefusalMessage
  | SdkResultMessage
  | SdkUserMessage
  | { type: string };

/**
 * Structural views of the SDK's tool-hook inputs (ADR-0010 decision 2: minimal
 * views, no SDK import in this layer). The field names MUST match the installed
 * SDK's `PreToolUseHookInput` / `PostToolUseHookInput`; `src/session/sdk-types.test.ts`
 * pins that parity at compile time. In particular the post-tool result arrives as
 * `tool_response` (a `tool_output` field the SDK never sends silently blinded the
 * whole post-tool security path, issue #83).
 */
export interface SdkPreToolUseInput {
  hook_event_name: 'PreToolUse';
  tool_name: string;
  tool_input: unknown;
  tool_use_id?: string;
  session_id?: string;
  /** The CLI's working folder at the call. */
  cwd?: string;
}

export interface SdkPostToolUseInput {
  hook_event_name: 'PostToolUse';
  tool_name: string;
  tool_input: unknown;
  tool_response: unknown;
  tool_use_id?: string;
  session_id?: string;
}

/**
 * Structural view of the SDK's `PostToolUseFailureHookInput` (sdk.d.ts:2146),
 * fired instead of PostToolUse when a tool call FAILS (issue #84, D8, S-1). The
 * model receives `error` as the tool result; the harness scans and (data-plane)
 * redacts it, and annotates on a verdict, but CANNOT rewrite it — the failure
 * hook has no `updatedToolOutput` channel. Parity-pinned like the other two
 * inputs.
 */
export interface SdkPostToolUseFailureInput {
  hook_event_name: 'PostToolUseFailure';
  tool_name: string;
  tool_input: unknown;
  tool_use_id?: string;
  error: string;
  is_interrupt?: boolean;
  session_id?: string;
}

/**
 * Structural view of the SDK's `UserPromptSubmitHookInput` (issue #251): what
 * the CLI hands a prompt hook. The session's canary reads none of it.
 * Parity-pinned like the tool-hook inputs. It is not a member of
 * `SdkHookInput`, which is the union of the TOOL hook inputs.
 */
export interface SdkUserPromptSubmitInput {
  hook_event_name: 'UserPromptSubmit';
  prompt: string;
  session_id?: string;
}

/** A prompt hook's output: empty, or the SDK's fields for adding context to the prompt or blocking it. */
export interface SdkUserPromptSubmitOutput {
  decision?: 'block';
  reason?: string;
  hookSpecificOutput?: { hookEventName: 'UserPromptSubmit'; additionalContext?: string };
}

/** Structural view of the SDK's `SpawnOptions` (issue #251): what the SDK hands a spawn function. Parity-pinned. */
export interface SdkSpawnOptions {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string | undefined>;
  /** The SDK's forwarded signal: it aborts only after stdin has been closed and about two seconds have passed. */
  signal: AbortSignal;
}

/** Structural view of the SDK's `SpawnedProcess` (issue #251): what a spawn function returns. A Node `ChildProcess` with stdin and stdout pipes is one. Parity-pinned. */
export interface SdkSpawnedProcess {
  /** The OS process id. A stop signals this process's children by it (#269), so a process without one is not swept. A test stand-in that sets it must also pass stop seams to `createChildOwner`, or the stop signals real processes. */
  readonly pid?: number | undefined;
  stdin: Writable;
  stdout: Readable;
  readonly killed: boolean;
  readonly exitCode: number | null;
  readonly signalCode?: NodeJS.Signals | null;
  kill(signal: NodeJS.Signals): boolean;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  once(event: 'error', listener: (error: Error) => void): void;
  off(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  off(event: 'error', listener: (error: Error) => void): void;
}

/** A function that starts the bundled CLI: the SDK's `spawnClaudeCodeProcess`. */
export type SpawnChildFn = (options: SdkSpawnOptions) => SdkSpawnedProcess;

/** How to start a CLI without tools, the judge's or the eval adversary's, beside a session whose agent can write `claudeFiles.own` (ADR-0051). */
export interface ToollessCli {
  /** Its config folder and its working folder. */
  readonly dir: string;
  /** Starts it: with `claudeFilesBlock`, in a block of its own. */
  readonly spawn: SpawnChildFn;
}

/** A prompt hook as the SDK calls it: the input, no tool-use id, and the hook's abort signal. */
export type SdkUserPromptSubmitCallback = (
  input: SdkUserPromptSubmitInput,
  toolUseID: string | undefined,
  context: { signal: AbortSignal },
) => Promise<SdkUserPromptSubmitOutput>;

export interface SdkUserPromptSubmitMatcher {
  hooks: SdkUserPromptSubmitCallback[];
  timeout?: number;
}

/**
 * Structural view of the SDK's `ConfigChangeHookInput` (issue #264): what the
 * CLI hands a hook when a settings file it watches has changed, BEFORE it
 * applies the file. `source` is typed as the SDK's five literals and read as
 * an open string: a name the SDK does not list stops the run too.
 * Parity-pinned. Not a member of `SdkHookInput`.
 */
export interface SdkConfigChangeInput {
  hook_event_name: 'ConfigChange';
  source: 'user_settings' | 'project_settings' | 'local_settings' | 'policy_settings' | 'skills';
  file_path?: string;
  session_id?: string;
}

/** A config-change hook's output: empty, or a block, which keeps the CLI from applying the changed file (not honoured for a policy file). */
export interface SdkConfigChangeOutput {
  decision?: 'block';
  reason?: string;
}

/** A config-change hook as the SDK calls it. */
export type SdkConfigChangeCallback = (
  input: SdkConfigChangeInput,
  toolUseID: string | undefined,
  context: { signal: AbortSignal },
) => Promise<SdkConfigChangeOutput>;

export interface SdkConfigChangeMatcher {
  hooks: SdkConfigChangeCallback[];
  timeout?: number;
}

/** Structural view of the SDK's `PreCompactHookInput` (issue #258). The session's callback reads none of it. Parity-pinned. Not a member of `SdkHookInput`. */
export interface SdkPreCompactInput {
  hook_event_name: 'PreCompact';
  trigger: 'manual' | 'auto';
  session_id?: string;
}

/** A pre-compact hook as the SDK calls it. */
export type SdkPreCompactCallback = (
  input: SdkPreCompactInput,
  toolUseID: string | undefined,
  context: { signal: AbortSignal },
) => Promise<{ decision?: 'block'; reason?: string }>;

export interface SdkPreCompactMatcher {
  hooks: SdkPreCompactCallback[];
  timeout?: number;
}

export type SdkHookInput =
  | SdkPreToolUseInput
  | SdkPostToolUseInput
  | SdkPostToolUseFailureInput;

export interface SdkPreToolDenyOutput {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse';
    permissionDecision: 'deny';
    permissionDecisionReason: string;
  };
}

/**
 * ADR-0040 D3: the explicit allow the session returns when the hook runtime
 * reports a pre-tool grant (any handler may grant, so the reason is source-neutral). `permissionDecisionReason` is always the one fixed
 * harness literal (`HARNESS_HOOK_ALLOW_REASON`), never the evaluator's reason.
 */
export interface SdkPreToolAllowOutput {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse';
    permissionDecision: 'allow';
    permissionDecisionReason: string;
  };
}

/**
 * Post-tool rewrite output (issue #84, D1/D2). On a SUCCESSFUL call either
 * channel may fire: `updatedToolOutput` replaces the model-facing copy (secret
 * redaction), `additionalContext` adds the harness injection notice. Written as
 * a union requiring AT LEAST ONE of the two keys, because the harness never
 * returns an identity rewrite — every returned rewrite is a chance for the SDK
 * to silently drop one (spike p2/p3). `updatedToolOutput: unknown` still admits
 * `undefined` as a value, so "unspellable" is not claimed (G-13).
 */
export type SdkPostToolRewriteOutput = {
  hookSpecificOutput:
    | { hookEventName: 'PostToolUse'; updatedToolOutput: unknown; additionalContext?: string }
    | { hookEventName: 'PostToolUse'; updatedToolOutput?: unknown; additionalContext: string };
};

/**
 * Failure-hook annotation output (issue #84, D8). A failed call has NO rewrite
 * channel — `PostToolUseFailureHookSpecificOutput` (sdk.d.ts:2159) declares
 * `additionalContext` only — so the harness can annotate but never rewrite it.
 */
export type SdkPostToolFailureAnnotateOutput = {
  hookSpecificOutput: { hookEventName: 'PostToolUseFailure'; additionalContext: string };
};

// Per-event output unions (D6, G-8). Each event's callback returns exactly the
// outputs valid for that event, plus the empty no-op.
// ADR-0040: the pre-tool output gains the allow arm. The SDK declares four
// decisions ('allow' | 'deny' | 'ask' | 'defer'); the view declares 'allow' and
// 'deny'. U-8 narrowing survives because BOTH arms declare `permissionDecision`.
export type SdkPreToolOutput =
  | SdkPreToolDenyOutput
  | SdkPreToolAllowOutput
  | { hookSpecificOutput?: undefined };
export type SdkPostToolOutput = SdkPostToolRewriteOutput | { hookSpecificOutput?: undefined };
export type SdkPostToolFailureOutput =
  | SdkPostToolFailureAnnotateOutput
  | { hookSpecificOutput?: undefined };

/**
 * The bare/default hook output, kept SOURCE-COMPATIBLE with the pre-#84
 * definition (deny-or-empty). A value typed by the BARE `SdkHookCallback` must
 * still narrow `out.hookSpecificOutput?.permissionDecision` (U-8): several test
 * sites cast `matcher.hooks as SdkHookCallback[]` and read it. A union that also
 * carried the rewrite/annotate arms would make `.permissionDecision`
 * inaccessible (only the deny arm declares it), so those members live on the
 * per-event outputs above, never here. `SdkHookOutputFor<SdkHookInput>` resolves
 * to this type.
 */
export type SdkHookOutput = SdkPreToolOutput;

/**
 * Maps a hook INPUT event to its valid output (D6). Non-distributive
 * (`[I] extends [...]`) so the BARE case (`I = SdkHookInput`, the whole union)
 * falls through to `SdkHookOutput` — the widest output that still narrows
 * `permissionDecision` (U-8) — rather than distributing member by member.
 */
export type SdkHookOutputFor<I extends SdkHookInput> = [I] extends [SdkPreToolUseInput]
  ? SdkPreToolOutput
  : [I] extends [SdkPostToolUseInput]
    ? SdkPostToolOutput
    : [I] extends [SdkPostToolUseFailureInput]
      ? SdkPostToolFailureOutput
      : SdkHookOutput;

export type SdkHookCallback<I extends SdkHookInput = SdkHookInput> = (
  input: I,
  toolUseID: string | undefined,
  context: { signal: AbortSignal },
) => Promise<SdkHookOutputFor<I>>;

export interface SdkHookMatcher<I extends SdkHookInput = SdkHookInput> {
  hooks: SdkHookCallback<I>[];
  /**
   * Seconds for every hook in this matcher, the SDK's
   * `HookCallbackMatcher.timeout`. Set on the two tool matchers only when a
   * judge is configured, to `JUDGE_HOOK_TIMEOUT_S` (issue #96 PR-B1, spec
   * D5); absent otherwise, so the judge-off matchers are exactly today's.
   */
  timeout?: number;
  /** What a hook that throws does. The SDK's default lets the tool call go ahead, so every PreToolUse matcher sets `'block'` (ADR-0050). */
  onFailure?: 'continue' | 'block';
}

/** The part of the SDK's `SandboxSettings` the harness sets (issue #271). A type, not an interface: the SDK's has an index signature. */
export type SdkSandbox = {
  enabled: boolean;
  failIfUnavailable: boolean;
  autoAllowBashIfSandboxed: boolean;
  allowUnsandboxedCommands: boolean;
  allowAppleEvents: boolean;
  filesystem: { disabled: boolean; denyWrite: string[]; deny: string[] };
  credentials: { preset: 'standard'; files: { path: string; mode: 'deny' }[] };
  network: { strictAllowlist: boolean };
};

export interface QueryOptions {
  model?: string;
  systemPrompt?: string;
  maxTurns?: number;
  // The SDK's isolation keys (issue #96, ADR-0036 D3; G-1/G-2): structural
  // mirrors of `Options` in the pinned SDK, parity-pinned one per key in
  // sdk-types.test.ts. The array types are MUTABLE as the SDK declares them
  // (G-5). The judge passes all five; the session passes `settingSources`,
  // `strictMcpConfig` and `tools` (#105) from `buildSessionIsolation`
  // (ADR-0040) and neither `skills` nor `persistSession`.
  /** `[]` disables every filesystem settings layer (SDK isolation mode). */
  settingSources?: ('user' | 'project' | 'local')[];
  /** `true` ignores `.mcp.json`, settings-declared and plugin MCP servers. */
  strictMcpConfig?: boolean;
  /** The built-in tools the child has; any other is absent, except StructuredOutput, which the CLI adds for an output format. `[]` disables them all. MCP tools are not affected. */
  tools?: string[];
  /** `[]` loads no discovered skills. */
  skills?: string[];
  /** `false` writes no transcript under `CLAUDE_CONFIG_DIR`. */
  persistSession?: boolean;
  /** `true` sends the prompt text to the model as written. Every child the harness starts passes `true`. */
  verbatimPrompts?: boolean;
  /**
   * The SDK's dollar ceiling for the query (issue #187, ADR-0041). The
   * session's primary query always passes one (`SessionConfig.maxBudgetUsd`,
   * else `DEFAULT_MAX_BUDGET_USD`); the judge and the eval adversary pass none.
   */
  maxBudgetUsd?: number;
  /** The child's working directory (#244). The review-catch reviewer passes one, and so does a `ToollessCli`; the session inherits the process's. */
  cwd?: string;
  /** How hard the model thinks (#244). Only the review-catch reviewer passes one. */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /**
   * The child process environment, the SDK's `Options.env` (issue #250). The
   * SDK REPLACES the child's environment with it rather than merging, so the
   * session's primary query passes `buildChildEnv(process.env)`: the inherited
   * variables minus the vendor's own names that are not on a keep list (issue
   * #251), plus the harness's forced table. Since issues #254 and #255 the
   * judge and the eval adversary pass an environment and the forced table
   * too (`tools: []` did not stop a scheduled job or an `@path` expansion in
   * either); since #251 theirs is an allowlist, `buildToollessChildEnv`.
   */
  env?: Record<string, string | undefined>;
  /**
   * Flag settings for the child, the SDK's `Options.settings` (issue #250).
   * The primary query passes `buildChildSettings(claudeFilesDenyRules(files), sources)`:
   * the CLI's own deny rules for the user's Claude files (ADR-0051), and an
   * `env` block repeating the forced table. That table's value won over the user, project and local
   * settings files and the global config file (observed); that it is applied
   * later is inferred from that. The judge and the eval adversary pass the
   * same table (issues #254, #255). Since #251 the table also holds the CLI's
   * bare mode off. `disableAllHooks` is `true` in every child with no setting source: no hook command
   * and no plug-in runs in it; the callbacks in `hooks` still do.
   */
  settings?: { env: Record<string, string>; permissions?: { deny: string[] }; disableAllHooks?: boolean };
  /**
   * How `settings` (and `sandbox`, which the SDK merges into it) reach the CLI
   * (ADR-0050). Every child passes `'initialize'`: over stdin, off the command
   * line, and the SDK ends the session if the CLI does not confirm them.
   */
  settingsDelivery?: 'initialize';
  /** The CLI's operating-system sandbox for Bash (issue #271, ADR-0048). Only the primary query passes one, and only when `SessionConfig.osSandbox` is set. */
  sandbox?: SdkSandbox;
  /** Beside `sandbox`, from `buildOsSandbox` (ADR-0051): only the CLI's managed settings may then take a command out of the sandbox, or reopen a path. */
  managedSettings?: { sandbox: { allowManagedExcludedCommandsOnly: boolean; filesystem: { allowManagedReadPathsOnly: boolean } } };
  /**
   * The SDK's cancellation channel (issue #96 PR-B1, spec D4). `buildJudge`
   * always passes one, linked to the scanner's per-call signal; since #187
   * the session's primary query passes one too, linked to
   * `SessionConfig.signal` (ADR-0041), and since #261 `buildAdversary` passes
   * one, linked to the verifier's timeout signal. A consumer-supplied `QueryFn` must honour it
   * for the judge's abort to take effect; one that ignores it gets PR-A's
   * behaviour (the call is abandoned, not stopped), and because a judge slot
   * is released only when its call settles, four such hung calls stop all
   * judging for the run (ADR-0037).
   */
  abortController?: AbortController;
  /**
   * The SDK's `Options.spawnClaudeCodeProcess` (issue #251): the function the
   * SDK calls to start the bundled CLI in place of its own spawn. The
   * primary query passes its run's `ChildOwner.spawn`, so the session holds
   * the process and a missed hook canary can kill it itself (the SDK's
   * abort waits about two seconds); the judge and the eval adversary pass
   * the harness's spawn function too. A consumer-supplied `QueryFn` MUST
   * start its process by calling it, before it yields an init or assistant
   * message: a turn that starts with no process held is stopped
   * (`ChildNotOwned`).
   */
  spawnClaudeCodeProcess?: SpawnChildFn;
  // Typed per event so a callback that reads a post-only field (`tool_response`)
  // cannot be registered under `PreToolUse`, and so each callback returns only
  // the outputs valid for its event (D6). `PostToolUseFailure` is the failure
  // seam (D8): the SDK routes a failed call there, never to PostToolUse (S-1).
  hooks?: {
    PreToolUse?: SdkHookMatcher<SdkPreToolUseInput>[];
    PostToolUse?: SdkHookMatcher<SdkPostToolUseInput>[];
    PostToolUseFailure?: SdkHookMatcher<SdkPostToolUseFailureInput>[];
    /**
     * The session's hook canary (issue #251), typed as the SDK types a prompt
     * hook. The primary query always registers one matcher with one callback
     * that ignores its input and returns an empty output; the judge and the
     * eval adversary register none. A consumer-supplied `QueryFn` must call
     * it before it yields an init or assistant message, as the CLI does, or
     * the session stops the run (`HookCanaryMissed`).
     */
    UserPromptSubmit?: SdkUserPromptSubmitMatcher[];
    /**
     * The settings-change stop (issue #264). The primary query always
     * registers one matcher with one callback: the CLI calls it when a
     * settings file it watches has changed and before it applies the file,
     * and the callback stops the run (`SettingsChangeDetected`). The judge
     * and the eval adversary register none.
     */
    ConfigChange?: SdkConfigChangeMatcher[];
    /** The full-context stop (issue #258). The primary query always registers one matcher with one callback, which stops the run. */
    PreCompact?: SdkPreCompactMatcher[];
  };
}

/**
 * The injected SDK `query` (ADR-0010). The shipped composition passes the
 * SDK's own `query`. Contract for a consumer-supplied one (issue #96 PR-B1,
 * spec D4, U-5): it must honour `options.abortController` (stop iterating and
 * reject when it aborts), or the judge's abort never reaches the call; see
 * `QueryOptions.abortController` and ADR-0037. Since issue #251 it must also,
 * before it yields an init or assistant message, start its process by
 * calling `options.spawnClaudeCodeProcess` and call every
 * `options.hooks.UserPromptSubmit` callback, as the SDK and the bundled CLI
 * do: the session stops a run that does neither (`ChildNotOwned`,
 * `HookCanaryMissed`).
 */
export type QueryFn = (args: {
  prompt: string;
  options?: QueryOptions;
}) => AsyncIterable<SdkMessage>;

/**
 * What the session needs to watch the CLI's settings files for one run
 * (issue #264). `settingsWatchFor` in `settings-watch.ts` builds the real one.
 * No method throws, but `record`.
 */
export interface SettingsWatch {
  /** Where the marker is; named in the stop's lines. */
  readonly markerPath: string;
  /**
   * The marker's entries that refuse THIS run: those whose path is not back
   * in the state it was in at the start of the run that saw it change, and
   * that are either a user, global or managed entry or name a path on this
   * run's own settings list. Only an entry whose path is back in that state
   * is dropped from the marker. `'unreadable'` when a marker exists and
   * cannot be read as one, which refuses the run too.
   */
  pending(): readonly SettingsChange[] | 'unreadable';
  /**
   * The files as they are now. `changes()` then returns EVERY difference
   * from that (`force`: read a global config file whatever was read lately),
   * and `baselineOf` the start state of a path, in the marker's form. The
   * skills, commands, agents, workflows and `.mcp.json` the CLI loads (issue #270) are
   * two more snapshots, split by what a change in them does to a run with
   * these setting sources: stop it, or be named in a warning at its end.
   */
  snapshot(settingSources: readonly SettingSource[]): {
    changes(force?: boolean): SettingsChange[];
    baselineOf(path: string): string;
    readonly stoppingRoots: RootsSnapshot;
    readonly warnedRoots: RootsSnapshot;
  };
  /** The present state of a path the CLI named in a config-change event, as a change to record; the guard fills in its baseline. */
  reported(source: SettingsEnvSource, path: string): SettingsChange;
  /**
   * Adds these changes to the marker, one entry per path; none is ever
   * dropped. `'over-cap'` when the marker now holds more entries than a
   * reader accepts: it then reads as unreadable and refuses every run.
   * Throws when the marker cannot be written.
   */
  record(changes: readonly SettingsChange[]): 'ok' | 'over-cap';
}

export interface SessionDeps {
  query: QueryFn;
  hooks: HookRuntime;
  memory: MemoryStore;
  loadSkills: (dir: string) => LoadResult;
  route: (descriptor: TaskDescriptor) => ModelChoice;
  /** Optional durable metrics sink (ADR-0011). Failures warn, never abort. */
  telemetry?: Pick<TelemetryStore, 'record'>;
  /**
   * Optional prompt-injection scanner (S-1). Runs on each tool output (and, per
   * issue #84 D8, on a FAILED call's error text); the result feeds the
   * post-tool hook's `scan` field. On a `block`/`ask` verdict the harness
   * ANNOTATES the model-facing copy with a plain-language note via the SDK's
   * `additionalContext` channel (issue #84, D2). When `judge` is configured the
   * judge also runs on these two hooks and may tighten the verdict (issue #96
   * PR-B1); with `judge.withhold: 'block'` a SUCCESSFUL result the judge itself
   * classified `block` is WITHHELD instead, its non-empty string leaves (bar a literal the SDK's
   * declared output types pin for its key on a built-in tool, issue #203) replaced by a
   * placeholder through `updatedToolOutput` (issue #145, ADR-0039), off by
   * default and never on the failure hook; a walk that cannot run or that
   * finds no replaceable string leaf withholds nothing and says so (`outputRewrites`). The INPUT side stays
   * observe-and-log (D3). Failures warn, never abort, and add no annotation
   * (fail open, ADR-0026 decision 7).
   */
  scanInjection?: (text: string) => ScanResult;
  /**
   * Optional secret redactor (S-2). Applied to tool inputs (pre-tool,
   * observe-only, D3), tool outputs (both the telemetry row AND, per issue #84
   * D1, the model-facing copy rewritten in place through the SDK's
   * `updatedToolOutput` channel — a SUCCESSFUL call only; a failed call's error
   * text is redacted for telemetry but cannot be rewritten, D8), the memory
   * summary (`prompt`, `resultText`, `denied[]` reasons) and each assistant text
   * block before `onText` (issue #91). When absent, none of those are redacted:
   * both CLI composition roots inject `redact`; a library caller must too.
   * Failures fail CLOSED per leaf/sink to the `[REDACTION FAILED]` sentinel,
   * never the raw text. The rewrite verifier (ADR-0035 D4) confirms `applied`
   * only for `[REDACTED:<rule_id>]` markers built from the returned findings,
   * so a redactor must emit that marker for each finding (#207). Whatever the
   * redactor, assistant text also passes the session's private-key carry
   * first (#111), so the rest of a key split across text blocks is replaced
   * in the later blocks (the opening block is the redactor's to replace).
   */
  redactSecrets?: (text: string) => RedactResult;
  /**
   * The agent-definition scan (#229, ADR-0046), run at the start of every
   * `run()` with the config's setting sources. Default: the real directories
   * the CLI loads from (the managed directory always). A seam for tests; a
   * library caller should leave it unset.
   */
  scanAgents?: (settingSources: readonly SettingSource[]) => AgentScanResult;
  /**
   * The settings-env scan (#250), run at the start of every `run()` with the
   * config's setting sources: the run is refused (`SettingsEnvRefused`) when a
   * settings file the CLI would load names, in its `env` block, a variable
   * the harness forces into the child or, since #251, any variable in the
   * vendor namespace.
   * Default: the real files (the managed
   * and global ones always). A seam for tests; a library caller should leave
   * it unset.
   */
  scanSettingsEnv?: (settingSources: readonly SettingSource[]) => readonly SettingsEnvRefusal[];
  /**
   * How the bundled CLI is started (issue #251). The session wraps it in a
   * per-run owner and passes that to the SDK as `spawnClaudeCodeProcess`, so
   * the session holds the process it may have to kill. Default:
   * `spawnChildProcess`, a Node spawn. A seam for tests, whose fake queries
   * must not start a real process; a library caller should leave it unset.
   * The stderr tail on an exit error is kept by `spawnChildProcess` itself,
   * so a function given here that does not start its process through it
   * gets an empty tail.
   */
  spawnChild?: SpawnChildFn;
  /**
   * The settings-change watch (issue #264): the marker an earlier stop left,
   * read at the start of every `run()`, and the snapshot of the CLI's
   * settings files that the run is compared with until its child exits. A
   * difference stops the run (`SettingsChangeDetected`). Default: the real
   * files for the current user's home directory, this process's working
   * directory and environment, with the marker under `<home>/.harness`. A
   * seam for tests; a library caller should leave it unset.
   *
   * Precedence, for a caller that reads the rejection. A caller's own
   * interrupt (`SessionConfig.signal` aborted) comes first: the run rejects
   * as the interrupt does, the stop's lines are still warned and the marker
   * is still written, but the rejection is NOT a `SettingsChangeDetected`,
   * so a caller that interrupts must not take its absence as "no change".
   * Otherwise a settings stop comes before a missed hook canary and before
   * any error of the stream's own.
   */
  watchSettings?: SettingsWatch;
  /**
   * The S-5 judge (issue #96 PR-B1, spec D3, R1): the call and the per-run
   * cap. When present, every non-block PostToolUse and PostToolUseFailure
   * result is judged once on the copy the model receives (redacted),
   * tighten-only and annotate-only; the cap, the four-slot concurrency bound
   * and the early stop are per `run()`. Requires `scanInjection` and
   * `redactSecrets`: `createSession` throws a `TypeError` at construction
   * otherwise. A consumer-supplied `QueryFn` behind `call` must honour
   * `abortController` (see `QueryOptions.abortController`). Build the
   * measured judge with `buildJudge(query, JUDGE_MODEL)`.
   */
  judge?: SessionJudge;
}

export interface SessionConfig {
  /** Directory to load skills from, or null to run with no skills at all —
   *  loading is skipped entirely: no read, no skill-load warnings. */
  skillsDir: string | null;
  descriptor?: TaskDescriptor;
  maxTurns?: number;
  /**
   * The run's dollar ceiling, passed to the SDK as `maxBudgetUsd` (issue #187,
   * ADR-0041). Absent means `DEFAULT_MAX_BUDGET_USD`; any other value must be
   * a finite number greater than 0, or `createSession` throws.
   */
  maxBudgetUsd?: number;
  /**
   * Cancels the run (issue #187, D5): aborting it aborts the SDK query; the
   * turn-cost row is still recorded (`interrupted: true`, cost usually null:
   * the SDK reports none for an aborted run), the stop hook fires, and `run`
   * rejects with the SDK's abort error, unless the stream had already ended,
   * in which case it returns a result with `interrupted: true`. An abort after
   * the stream ended (during the stop hook) is not an interrupt.
   */
  signal?: AbortSignal;
  /**
   * Operator's guess at total output tokens for the run, used only by the
   * pre-run cost estimate (#192). Distinct from `descriptor.expected_tokens`,
   * which is routing-only. Absent means the estimate uses a named default.
   */
  outputGuess?: number;
  /**
   * Streams assistant text as it arrives, after secret redaction (S-2) when
   * `redactSecrets` is injected: fail-closed to `[REDACTION FAILED]` on a
   * redactor throw or non-string, never the raw text (issue #91).
   */
  onText?: (text: string) => void;
  /** Non-fatal problems: skill load errors, memory write failure, hook errors. */
  onWarning?: (message: string) => void;
  /** Injected clock (epoch ms) for deterministic tests. */
  now?: () => number;
  /** Injected id source for the harness-side session id. */
  generateId?: () => string;
  /**
   * Turn-scoped telemetry correlation id. The composition root (cli) supplies
   * it so hook-sink events and session events share one id; defaults to an
   * independent randomUUID (never `generateId` — a constant-closure
   * generateId must not collapse turnId onto the session id).
   */
  turnId?: string;
  /**
   * Injected source for the per-run skill-section delimiter nonce (ADR-0028,
   * issue #45). Tests inject a constant to keep byte-exact prompt assertions
   * readable.
   *
   * Deliberately SEPARATE from `generateId`, for the same reason `turnId` is:
   * the CLI injects a constant-closure `generateId`, and reusing it here would
   * make the delimiter a fixed, publishable string — which is the entire
   * property the nonce exists to have. A caller who overrides this owns that
   * choice; the default is a fresh 64-bit value per run from `randomBytes`.
   */
  generateNonce?: () => string;
  /**
   * Injected source for the per-CALL withhold nonce (issue #145 review3 H1,
   * ADR-0039): exactly 8 lowercase hex characters, called once per withhold
   * (so a token disclosed for one call verifies no other call). Tests inject a constant; the default is
   * `randomBytes(4)` per call. Held in memory only, like the verifier's spans.
   */
  generateWithholdNonce?: () => string;
  /** Claude Code settings sources the SDK child may load (ADR-0040). Absent or `[]` is isolated; the CLI passes the user file's `sdk.settingSources`. Copied, never held by reference. */
  settingSources?: SettingSource[];
  /**
   * Runs the CLI's Bash calls in its operating-system sandbox (issue #271,
   * ADR-0048). macOS only: `createSession` throws elsewhere. `denyWrite` lists
   * paths no command may write, on top of the CLI's own list. No command may
   * read or write `claudeFiles` either (ADR-0051). A settings file
   * the CLI would load that has a `sandbox` key then refuses the run.
   */
  osSandbox?: { denyWrite: readonly string[] };
  /**
   * The user's own Claude files (ADR-0051): the CLI's own deny rules, `osSandbox` and `claudeFilesBlock` close them to the
   * agent. Default, from `operatorClaudeFiles`: `~/.claude`, `~/.claude.json` and its copies, the macOS Keychains, Claude's app
   * data and logs, the folder `CLAUDE_CONFIG_DIR` names, and what links in these lead to. Read when `run()` starts; with the block, once, by `createSession`.
   */
  claudeFiles?: SessionClaudeFiles;
  /**
   * Starts the whole CLI, and so every program the agent runs, in a macOS sandbox that cannot read or change those files
   * (ADR-0051). `createSession` throws where it could not hold: off macOS, with `osSandbox`, with the `user` settings
   * source, with a child config folder or a working folder among those files, with a judge and no `claudeFiles.judge`,
   * where macOS does not start it, or when the child's temporary folder, `/private/tmp/agent-harness-<uid>`, is there but
   * not private to the user. The judge's CLI starts in a block of its own, which closes `claudeFiles.own` to it as well.
   */
  claudeFilesBlock?: boolean;
}

/** The files a session keeps from its agent (ADR-0051), and where the CLI of its judge keeps its own. */
export interface SessionClaudeFiles extends ClaudeFiles {
  /**
   * The folder of the judge's CLI, for its config and to work in: a new, empty one with mode 0700 that is also one of
   * `folders`. Nothing is scanned before that CLI starts, and a program the agent runs can write `own`, the project and the
   * folders on PATH; so of PATH it gets the system's own folders only, and its login must come from the environment. Absent,
   * it shares `own`, the working folder and PATH.
   */
  readonly judge?: string;
}

export interface DeniedToolCall {
  tool: string;
  reason: string;
}

/**
 * A tool call the Claude Code CLI's own permission check refused (issue #209,
 * ADR-0040), read from the result message's `permission_denials`. Tool name and
 * id only: the SDK's `tool_input` is dropped at the parse. Both strings are
 * cleaned and bounded like the other SDK tokens.
 */
export interface CliDeniedToolCall {
  tool: string;
  /** Null when the SDK sent no usable id (absent, non-string, or cleaned to nothing). */
  toolUseId: string | null;
}

/**
 * Which channel the refusal was detected on. `system-event` is the richer one
 * (it can carry a category and a fallback model); `result-stop-reason` is the
 * fallback channel that still works on CLIs old enough to omit the banner.
 */
export type RefusalSource = 'result-stop-reason' | 'system-event';

/**
 * A model-side refusal, surfaced so a consumer can tell it apart from an empty
 * success (ADR-0025, residual risk R-14).
 */
export interface SessionRefusal {
  source: RefusalSource;
  /** Refusal category ('cyber', 'bio', …), sanitized at capture. Null when the channel carried none. */
  category: string | null;
  /**
   * The model the turn was retried on, when the SDK reported a persistent
   * fallback swap. Non-null here means the answer did NOT come from
   * `SessionResult.modelChoice.model` (ADR-0025 §4).
   */
  fallbackModel: string | null;
}

export interface SessionResult {
  /**
   * The SDK's final result text, redacted with the session's `redactSecrets`
   * (issue #112), like the memory copy and each `onText` block (issue #91):
   * the sentinel `[REDACTION FAILED]` when the redactor throws or returns a
   * non-string (with a warning: only the error class on a throw), and the text as
   * is only when no redactor is configured (the CLI always configures one). The
   * built-in redactor scans at most 128 KiB and replaces the rest with a
   * marker, so a longer result comes back cut there. An eval oracle reads this
   * redacted text. The memory copy is the same redacted text, truncated.
   */
  resultText: string | null;
  /**
   * SDK result subtype, e.g. 'success' or 'error_max_turns'; null if no result message arrived.
   * One value is the harness's own: 'error_context_full', a run that ended because its context
   * was full (issue #258). When the harness had to stop such a run itself, no result message
   * arrived and the cost, usage and turn fields are null.
   */
  resultSubtype: string | null;
  /** Raw SDK `stop_reason` passthrough; null if absent or no result message arrived. */
  stopReason: string | null;
  /**
   * Non-null when the model refused. Distinguishing a refusal from an empty
   * success is the whole point (ADR-0025): `resultText` stays null on a refusal
   * and the banner's prose is never laundered into it. Note that a *successful*
   * fallback still reports `resultSubtype: 'success'` with a real answer, so
   * `refusal !== null` does not by itself mean the run failed.
   */
  refusal: SessionRefusal | null;
  /** SDK session id when the stream provided one, else the harness-generated id. */
  sessionId: string;
  modelChoice: ModelChoice;
  usage: SdkUsage | null;
  costUsd: number | null;
  /**
   * The run's cost priced by the harness's own table from the result's
   * per-model usage (#212), or null when it cannot be priced whole. `costUsd`
   * above is the SDK's figure, which the bundled CLI at 0.3.201 priced about
   * 1.5x high for Sonnet 5 (0.3.312 prices it at list, keyed run 03/11/2026, #219).
   */
  pricedCostUsd: number | null;
  /** The dollar ceiling this run passed the SDK (issue #187): the config's, else the default. */
  maxBudgetUsd: number;
  /**
   * True when `SessionConfig.signal` had aborted by the time the stream ended
   * (issue #187 D5). Usually the run then rejects instead of returning; a
   * returned result carries `true` only when the abort raced the end of the
   * stream.
   */
  interrupted: boolean;
  numTurns: number | null;
  denied: DeniedToolCall[];
  /**
   * Tool calls the CLI's own permission check refused, from the last result
   * message's `permission_denials` (issue #209). Separate from `denied`, which
   * counts only the harness's own pre-tool denials. The raw array is a union of
   * the CLI's refusals and the harness's own hook denials (observed, keyed
   * capture 46899fd, 27/10/2026), so the session drops every entry whose
   * tool_use_id it denied itself; an entry with no id cannot be matched and is
   * kept. Empty means "the result named none", not "the
   * CLI blocked nothing": a stream with no result message or a CLI that omits
   * the array reads the same. Not persisted to memory. `tool_input`'s absence is
   * asserted on the result, the memory row and the warnings only.
   */
  cliDenied: readonly CliDeniedToolCall[];
  /**
   * The run-time check of the SDK's init message (#229, ADR-0046): `not-run`
   * when no init message with tool and agent lists arrived, `clean`, or `found`
   * with the unruled tools and the agents no scanned file or bundled definition
   * names (both still refused), and in a run with no setting source the plugins
   * that are not the CLI's own (ADR-0051). Names are cleaned and bounded.
   */
  initCheck: InitCheck;
  memoryEntryId: string | null;
  skillErrors: SkillError[];
  /**
   * Skills that loaded but were kept OUT of the system prompt (ADR-0026).
   * Reported structurally, not only as a warning, so an eval oracle can
   * assert enforcement without scraping stderr. A dropped skill is still
   * present in the loader's result — the drop is a prompt-assembly decision,
   * not a load failure, which is why it is not a `SkillError`.
   */
  droppedSkills: DroppedSkill[];
  /**
   * Model-facing secret-redaction rewrites of SUCCESSFUL tool output (issue
   * #84, D1/D5), one per pass that ran on a call: the redaction pass (`kind: 'redact'`)
   * for a detectable secret, a leaf failed closed, an oversized leaf, or a
   * skipped/unrewritten walk, and the withhold pass (`kind: 'withhold'`, issue
   * #145, ADR-0039) for a result the judge classified `block` behind
   * `judge.withhold: 'block'`. Reported structurally so an eval oracle asserts
   * enforcement without scraping stderr.
   *
   * `outputRewrites.length === 0` means "no successful call carried a detectable
   * secret in a rewritable leaf" — NOT "the model saw no secret" (U-3, U-17). A
   * `leaked`/`unobserved`/`unrewritten` row, or ANY failed call (which cannot be
   * rewritten, D8), each mean the model may have seen a raw secret. The input
   * side stays observe-only (D3). A `withhold` row's `applied` is the only
   * in-band proof a withhold landed; `leaked`, `unobserved`, `skipped` or
   * `unrewritten` on it means the model may hold the raw bytes (spec D4, D5).
   */
  outputRewrites: OutputRewrite[];
  /**
   * Injection-scanner verdicts surfaced to the model as a note (issue #84,
   * D2/D5): `block`/`ask` on a successful call (phase 'post-tool') or a failed
   * call (phase 'post-tool-failure'). A withheld result (issue #145) records its annotation here too, `judge-block` among its rule ids; its landing is an `outputRewrites` row with `kind: 'withhold'`. With a judge configured, a note the judge path caused carries `judge-ask`, `judge-block`, `judge-oversized`, `judge-redacted` or `judge-refused` (issue #152: the provider refused to judge the result, annotated `ask`, never a judgement) among its rule ids.
   */
  outputAnnotations: OutputAnnotation[];
  /**
   * The judge's run summary (issue #96 PR-B1, spec D7), or null when no
   * judge was configured. A `run()` that throws loses it (K-8); the
   * `judge-call` telemetry rows already written are then the record of spend.
   */
  judge: JudgeSummary | null;
}

/** Outcome of a model-facing tool-output rewrite (issue #84, D4/D5). */
export type OutputRewriteOutcome =
  /** A `[REDACTED:<id>]` marker was observed in the model's copy, no raw span. */
  | 'applied'
  /** A raw secret span survived into the model's copy (verifier alarm). */
  | 'leaked'
  /** The rewrite could not be confirmed in band; the row's `reason` says why (`REWRITE_UNOBSERVED_REASONS`, rewrite.ts). */
  | 'unobserved'
  /** The telemetry pass found a secret the per-leaf model pass did not (blind spot, G-9). On a `withhold` row: nothing was replaced, or an object key that can carry text was left. */
  | 'unrewritten'
  /** Non-JSON or over-bound output: the walk was skipped, output left raw (D1). */
  | 'skipped'
  /** A leaf redaction failed closed to the sentinel and the blackout was delivered (A-1). */
  | 'failed-closed';

/**
 * Which pass produced a model-facing rewrite (issue #145 B2a, spec D5): the
 * #84 secret redaction (`redact`) or the judge-block withhold (`withhold`, a
 * shape-preserving placeholder behind `judge.withhold: 'block'`, ADR-0039).
 * Telemetry mirrors it as `ToolRewriteKind`; a presence-record drift test in
 * session.test.ts keeps the two equal (G-10).
 */
export type OutputRewriteKind = 'redact' | 'withhold';

/**
 * A model-facing rewrite decision (issue #84). `tool_use_id` is the SDK's id
 * when it arrived, else null. `findings` is the per-leaf model-pass count;
 * `truncated` is true when an oversized leaf carried the redactor's
 * `[REDACTED:oversized-input]` marker. `kind` says which pass wrote the row; a
 * withheld call that also took the redaction pass's `unrewritten` or skipped
 * path carries one row per pass (spec D4, S6), and a withhold that left an
 * object key able to carry text has an `unrewritten` row beside its landing row.
 */
export interface OutputRewrite {
  tool: string;
  tool_use_id: string | null;
  findings: number;
  truncated: boolean;
  outcome: OutputRewriteOutcome;
  kind: OutputRewriteKind;
}

/** A model-facing injection-verdict annotation (issue #84, D2/D5). */
export interface OutputAnnotation {
  tool: string;
  tool_use_id: string | null;
  phase: 'post-tool' | 'post-tool-failure';
  verdict: 'block' | 'ask';
  ruleIds: string[];
}

/** The session's judge seam (issue #96 PR-B1, R1): the call, not a scanner, so the cap can live per `run()`. */
export interface SessionJudge {
  /**
   * One judge completion; `buildJudge(query, JUDGE_MODEL)` builds the measured one. `cli` is there when `claudeFiles.judge`
   * is: a call that starts a CLI must start it with that function and in that folder.
   */
  call: (text: string, signal?: AbortSignal, cli?: ToollessCli) => Promise<JudgeCallResult>;
  /** Model calls attempted per `run()`: an integer from 1 to `MAX_JUDGE_CALLS_PER_RUN` (1000). */
  maxCallsPerRun: number;
  /**
   * Issue #145 B2a (spec D3, ADR-0039): `'block'` withholds a SUCCESSFUL tool
   * result the judge ITSELF classified `block` (never `ask`, never a
   * heuristic-only block, never on the failure hook, never in a degraded
   * judge state), replacing the model's copy with a shape-preserving
   * placeholder through `updatedToolOutput`. Absent is ADR-0037's
   * annotate-only path. `createSession` refuses any other value.
   */
  withhold?: 'block';
}

/**
 * What happened to one tool result on the judge path (spec D6, D7).
 * `judged` is the only state whose judge verdict was composed in; every
 * other state ran on the heuristic floor, except `oversized` and `refused`
 * (at least `ask`: decision 8, and issue #152 for a provider refusal, which
 * is composed as at least `ask`, with `judge-refused` only where that raised
 * the floor, and never a judgement).
 * Telemetry mirrors it as `JudgeCallState`.
 */
export type JudgeSessionState =
  | 'not-escalated'
  | 'oversized'
  | 'judged'
  | 'timed-out'
  | 'failed'
  | 'refused'
  | 'cap-reached'
  | 'hook-cancelled'
  | 'stopped'
  | 'queue-timed-out';

/** `SessionResult.judge` (spec D7, K-6). */
export interface JudgeSummary {
  cap: number;
  /** Reserved slots: model calls attempted (a released queue slot never counts). */
  calls: number;
  byState: Record<JudgeSessionState, number>;
  /** Judge-path results whose notice was DELIVERED (composed ask or block, hook not cancelled). */
  annotated: number;
  /** Of those, the ones whose composed verdict is stricter than the heuristic's. */
  tightened: number;
  /**
   * Judge-path results the harness DECIDED to withhold and returned the
   * placeholder for (issue #145 B2a, spec D5). A decision count, never a
   * landing count: landings are `outputRewrites` rows with `kind: 'withhold'`
   * and `outcome: 'applied'`.
   */
  withholdsDecided: number;
  /** Sum of known call costs in USD; NOT included in `SessionResult.costUsd`. */
  costUsd: number;
  /** Reserved slots whose cost is unknown to the run (timed out, aborted, still pending). */
  costUnknown: number;
  /** Judge-path hooks still running when the drain bound ran out (spec D3 step 7). */
  pendingAtEnd: number;
}

/** Why a loaded skill did not reach the system prompt. */
export type SkillDropReason =
  /** Injection scan returned a high-confidence `block` on its description or body. */
  | 'injection-block'
  /** Aggregate skill budget exhausted before this skill (pre-existing behaviour). */
  | 'prompt-budget';

/**
 * Which scan point (ADR-0026) blocked a skill. `session.ts` is the only author
 * of these literals, so the union lives here at the origin, mirroring its
 * sibling `SkillDropReason` above. Telemetry's structural mirror
 * (`SkillDropPayload.channels`, src/telemetry/types.ts) stays `string[]`:
 * narrowing the origin type does not obligate every structural mirror to
 * narrow too.
 *
 * ADDING A MEMBER HAS TWO CONSEQUENCES — one the compiler catches, one it
 * cannot:
 *
 * 1. `SKILL_DROP_CHANNEL_TEXT` (session.ts) is a `Record` over this union, so
 *    a new member is a COMPILE ERROR at the scan site. Deliberate: the array
 *    literal it replaced compiled clean and left the new channel unscanned.
 * 2. `SKILL_DROP_CHANNELS_MAX` (src/telemetry/types.ts) hand-copies this
 *    union's CARDINALITY, and no compiler can see that link — layering forbids
 *    telemetry importing session, so nothing derives one from the other. Leave
 *    it stale and a drop naming the new channel exceeds the cap, fails
 *    `isSkillDropPayload`, throws in `assertValidInput`, and `recordTelemetry`
 *    downgrades it to a single stderr warning: the row is gone and the suite
 *    is green. `session.test.ts` re-derives the equality — bump the cap in the
 *    same commit as the union.
 *
 * Member ORDER is observable: it is the scan order, the order of
 * `DroppedSkill.channels`, and the order the drop warning joins them in.
 */
export type SkillDropChannel = 'description' | 'body' | 'assembled section';

export interface DroppedSkill {
  name: string;
  /**
   * Absolute source path, run through `escapePathUnsafe` (src/internal/
   * sanitize.ts) rather than deleted/space-substituted like `name`. Carried
   * because skill NAMES are not unique — the loader applies no cross-file
   * uniqueness constraint, so two files may both declare `name: helper` and
   * only the path disambiguates them. Escaping, not stripping, matters here
   * specifically because of that: an invisible character renders as nothing
   * whether it is present or deleted, so deleting it buys no visibility
   * while destroying the one thing this field exists for — a hostile
   * `/skills/he<U+200B>lper.md` would otherwise collapse onto a benign
   * `/skills/helper.md` and misdirect an operator, following the drop
   * warning's own remediation instruction, to edit the wrong file (round-1
   * fix, issue #46 Finding 1).
   */
  path: string;
  /**
   * OUT-OF-BAND marker: true when the RAW path carried at least one
   * control/bidi/invisible character that `escapePathUnsafe` escaped.
   * It describes the PRE-IMAGE, not the `path` string above. Mirrors
   * SkillDropPayload.pathHasEscapes (telemetry/types.ts), which is the same
   * flag under the same contract. See `escapePathUnsafe`'s doc comment for
   * why escaping (not deletion) is the right transform for this field.
   *
   * Two things a consumer must not get wrong:
   *
   * Backslash-doubling alone does NOT set it. Doubling is lossless
   * formatting applied unconditionally so that a file literally named
   * `\u{200B}` cannot forge a real escape; it neutralises nothing, and on
   * win32 every separator doubles, so flagging those would make the signal
   * useless. `escapePathUnsafe('C:\Users\f.md')` reports `escaped: false`
   * (asserted in sanitize.test.ts).
   *
   * Do NOT re-derive it by scanning `path` for `\u{`. Besides the forgery
   * problem (a legitimately named file can contain that literal text), the
   * stored path is truncated AFTER escaping and `boundSkillDropPath` drops a
   * straddling token whole, so a stored path can legitimately contain zero
   * escape tokens while this flag is correctly true. A re-derived value
   * would silently disagree with the recorded one.
   */
  pathHasEscapes: boolean;
  reason: SkillDropReason;
  /**
   * Which scanned channels blocked the skill; empty for 'prompt-budget'.
   * Carried because the stderr warning names the channel and, without this,
   * the durable telemetry record would be strictly LESS informative than the
   * transient warning it exists to replace (issue #46).
   */
  channels: SkillDropChannel[];
  /**
   * Rule ids that triggered the block, cleaned at capture (`cleanSkillText`,
   * session.ts) — unlike `path`, a rule id identifies nothing on disk, so
   * deletion is the right transform here, the same as for `name`. Empty for
   * `prompt-budget`. `scanInjection` is caller-supplied (`SessionDeps`), not
   * the shipped rule table, so a rule id is untrusted input like any other.
   */
  ruleIds: string[];
}

export interface Session {
  run(prompt: string): Promise<SessionResult>;
}

export type { FireResult, HookEvent, HookPayloadMap };
