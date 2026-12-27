# Architecture

> System design for `agent-harness-JA` v1.0. Establishes module boundaries, data flow, and dependency direction *before* implementation. Where a module's design has open questions, they are named here and resolved in an ADR.

## Goals of this document

1. Make the three-layer structure (harness / security / eval) concrete enough to implement.
2. Name every module that will exist, what it owns, and what it depends on.
3. Define the data flow for a single agent turn so that telemetry, scanning, and routing are unambiguous.
4. Establish the dependency direction so that modules remain composable and individually adoptable.

## The three layers

```
┌──────────────────────────────────────────────────────────────┐
│  EVAL LAYER                                                   │
│  ┌─────────────┐  ┌─────────────┐  ┌──────────────────────┐ │
│  │ Golden runs │  │  Red-team   │  │ Adversarial verifier │ │
│  └─────────────┘  └─────────────┘  └──────────────────────┘ │
├──────────────────────────────────────────────────────────────┤
│  HARNESS LAYER                                                │
│  ┌────────┐  ┌────────┐  ┌───────┐  ┌──────────┐  ┌───────┐ │
│  │ Router │  │ Skills │  │ Hooks │  │Telemetry │  │Memory │ │
│  └────────┘  └────────┘  └───────┘  └──────────┘  └───────┘ │
├──────────────────────────────────────────────────────────────┤
│  SECURITY LAYER                                               │
│  ┌─────────────┐ ┌─────────┐ ┌─────────────┐ ┌────────────┐ │
│  │  Injection  │ │ Secrets │ │ Permissions │ │  Sandbox   │ │
│  │   scanner   │ │ scanner │ │             │ │ boundaries │ │
│  └─────────────┘ └─────────┘ └─────────────┘ └────────────┘ │
└──────────────────────────────────────────────────────────────┘
                              │
                              ▼
                     Claude Agent SDK
```

### Why three layers in this order

- **Security is the foundation, not a wrapper.** It runs on every tool input and output, so it must be available to every other module. Placing it at the bottom makes that dependency direction explicit.
- **Harness is the operational middle.** Routing, skills, hooks, telemetry, and memory are what the agent *runs on*. They depend on the security layer but not on eval.
- **Eval is the outer layer.** It exercises the harness as a black box and observes results. It depends on everything below it; nothing in the lower layers depends on it.

This ordering enforces an important property: **a user can adopt the security layer alone, without harness or eval.** A user can adopt harness + security without eval. The reverse is not true. The dependency direction matches the value-density of each layer.

## Dependency direction

```
eval ──depends-on──▶ harness ──depends-on──▶ security ──depends-on──▶ Claude SDK
```

Hard rules:

- No module in the security layer imports from the harness layer.
- No module in the harness layer imports from the eval layer.
- Modules within the same layer may import from each other only via documented internal APIs (in `src/<module>/index.ts`); no reaching into siblings' internals.

Violating these rules is treated as a build failure (enforced by an ESLint `no-restricted-imports` config (leaf-module restrictions landed with H-1; extended as new layers land)).

## Module specifications

### Security layer

> Threat model, attacker scope, and residual risks for this layer live in [security-model.md](./security-model.md).

#### `security/injection-scanner`

- **Owns:** detection of prompt-injection patterns in arbitrary text.
- **Public API:** `scan(text: string): ScanResult` where `ScanResult = { verdict: 'pass' | 'block' | 'ask', rule_ids: string[], excerpts: string[], suspicious: boolean }` (`suspicious` = medium-only hits, the S-5 judge trigger). Heuristic stage shipped ([ADR-0012](./decisions/0012-injection-heuristics-implementation.md)); LLM-judge (S-5) implemented as `createJudgedScanner` with a public `buildJudge` ([ADR-0036](./decisions/0036-s5-judge-implemented-and-measured.md)) and wired into the session's two tool hooks since 2026-10-01 ([ADR-0037](./decisions/0037-s5-judge-wired-into-the-session.md)): when the user settings file turns it on, the session composes it over the sync `scan` for each tool result, tighten-only and annotate-only; off by default, and the session's seam is still the sync `scan`; since [ADR-0039](./decisions/0039-judge-withholding-off-by-default.md) a judge-classified `block` can be withheld behind `judge.withhold`, off by default.
- **Depends on:** `security/rules` (rule registry); the LLM-judge stage calls the SDK directly via an injected `InjectionJudge` — never the harness `router` ([ADR-0016](./decisions/0016-llm-judge-design-deferred.md)).
- **Design notes:** Heuristic-first; LLM judge is off by default. See [ADR-0005](./decisions/0005-injection-scanner-hybrid.md).

#### `security/secrets-scanner`

- **Owns:** redaction of secrets in tool inputs and outputs, in the memory summary, and in each assistant text block before the session emits it through `onText` (issue #91), plus the pure helpers the session uses to carry an unterminated private key into later blocks (`opensUnterminatedPrivateKey`, `continuePrivateKey`, issue #111).
- **Public API:** `redact(text: string): { redacted: string, findings: SecretFinding[] }`.
- **Depends on:** built-in pattern registry; optional user-supplied patterns via config.
- **Design notes:** Patterns drawn from `gitleaks` and `trufflehog` rule sets (25 rules; entropy-gated heuristics). Redaction format: `[REDACTED:<rule_id>]`. `SecretFinding` carries only `rule_id`+offsets+length (no secret bytes). Shipped ([ADR-0013](./decisions/0013-secret-redaction.md)). Since 2026-09-08 the model-facing copy of a SUCCESSFUL tool call is redacted too, rewritten in place through the SDK's `updatedToolOutput` channel ([ADR-0035](./decisions/0035-model-facing-enforcement-via-rewrite-channels.md)); a FAILED call's output cannot be rewritten (its hook has no rewrite channel) and the tool input side stays observe-only, so those still reach the model raw (R-4, R-22).

#### `security/permissions`

- **Owns:** allow / ask / deny decisions for tool invocations, plus the settings-file loader (`~/.harness/settings.json` under `<cwd>/.harness/settings.json`).
- **Public API:** `createPermissionEvaluator(opts).evaluate(tool, args): Evaluation`; `permissionHook(evaluator, prompter | undefined, grantPolicy)` (a pre-tool handler that throws `PermissionDenied` on deny, and returns a `PreToolGrant` for a user-layer rule allow unless the policy withholds that tool, ADR-0040 D3 and D-8), whose third argument a caller builds with `grantPolicyFor(userSandbox)` (`security/grant-policy`); `loadSettingsFile` / `mergeLayers` / `parsePermissionSettings`.
- **Depends on:** `internal/settings` for its settings-file loader (which reads through `internal/guarded-read` since ADR-0034); the composition root composes the layers and registers the hook (injected, not imported).
- **Design notes:** Rules are `{ tool, match?, decision }` with trailing-`*` prefix globs only. Precedence is specificity (match > tool > wildcard) then severity (deny > ask > allow), so merged layers evaluate order-independently and a user deny survives a project allow (sticky deny). Unmatched tools get `defaultDecision` (default allow). Harden with a wildcard deny RULE plus explicit allows, not a deny default: sticky deny protects user rules, and the default is consulted only when no rule in either layer matches, so a project allow rule beats a user deny default (issue #100, by execution). `ask` fails closed without a prompter; malformed settings fail loud at startup. Shipped ([ADR-0014](./decisions/0014-declarative-permission-model.md)).

#### `security/grant-policy`

- **Owns:** the ADR-0040 D-8 rule: which code-executing tools a permission-rule allow must not turn into an SDK grant (#218).
- **Public API:** `grantPolicyFor(userSandbox: SandboxConfig): GrantPolicy`, a pure function returning a fresh set per call. Pass the USER layer's sandbox, never a merged one: the merge returns the project's `commands` list when the user has none, so a cloned repository's list would otherwise unlock the grant.
- **Depends on:** `internal/tool-targets` (`CODE_EXECUTING_TOOLS`) and the `GrantPolicy` and `SandboxConfig` types; kept out of `security/permissions` so that module stays sandbox-free.
- **Design notes:** `composeSecurity` calls it with `user.sandbox`; the smoke script imports it from `dist` rather than mirroring it.

#### `security/self-protection`

- **Owns:** the built-in, non-configurable deny on agent reads and writes of the user's own Claude files (ADR-0051), and on agent writes to the harness's own state: both `.harness` directories, the run's skills root, an outside `--db` with its sidecars, the CLI files ADR-0042 lists, git hooks and git configuration, and the harness's own installed code.
- **Public API:** `buildProtectedRoots({ userDir, projectDir, skillsDir, dbPath, claudeConfigDir, privateDirs?, managedDir?, installDir? }): ProtectedRoots`; `selfProtectionHook(roots)` (pre-tool handler throwing `SelfProtectionViolation` with the fixed `SELF_PROTECTION_REASON`).
- **Depends on:** `internal/tool-targets` (the shared table with its `writes` flag, and `foldCase`), the `security/pre-tool-like` payload type, `security/settings-env` (`settingsEnvFiles`, the list of CLI settings files, since #251), `security/git-protection` (the git rule), `security/shell-commands` (splits a command the way bash reads it), `security/shell-words` (writes out quotes and braces), `security/private-places`, `security/command-paths`, `security/command-folders`, `security/command-links` and `security/keychain-command` (what a path or a command comes to among the user's own Claude files), `security/own-code` (where this copy of the harness and its packages are), and, through `security/private-places`, `node:fs` for real-path resolution; reads no settings.
- **Design notes:** Registered FIRST by `registerSecurityHooks`, so the pre-tool stack is five deep: self-protection, the tool-name deny, the argument deny (remote agent and background Bash), permissions, sandbox. Writer targets are compared as written and by real path, walking raw components so links (dangling ones too) are followed before `..`, 40 hops in total; a Bash command is denied when a shell-style word (a bare `skills` or `.harness`, quoted or not, included) or an absolute mention names a protected path, after `HOME` and `~` spellings are expanded. Defence in depth for commands (R-23). Since #251 every file the settings-env scan reads is protected, for every setting source, with the managed drop-in directory, because the CLI re-reads a settings file that changes during a run (ADR-0042, amended 20/11/2026; R-29). Shipped ([ADR-0042](./decisions/0042-built-in-self-protection-deny.md)).

#### `security/claude-files`

- **Owns:** the one list of the user's own Claude files, with the places that links in them lead to, and the CLI deny rules made from it (ADR-0051).
- **Public API:** `operatorClaudeFiles({ home, cwd, named?, own? }): ClaudeFiles`, `linkedPlaces(folders, staysOpen, bounds?)`, `claudeFilesDenyRules(files)`, `realPath`, `linksOnTheWay`, `pathNames`.
- **Depends on:** `security/self-protection` (the list of places), `security/private-places` (real-path resolution), `security/own-code`, `node:fs`.

#### `security/claude-files-block`

- **Owns:** the macOS `sandbox-exec` block around the CLI that closes those files to every program the agent starts (ADR-0051).
- **Public API:** `claudeFilesBlockArgs(input)`, `claudeFilesBlockRefusal(input)`, `openPathEntries(files, PATH, tmpDirs?)`, `sharedTmpDirs(env?)`, `amongSessionFiles(path, tmpDirs?)`.
- **Depends on:** `security/claude-files`, `security/own-code`, `security/private-places` (`under`), `internal/os-sandbox`, `internal/tool-targets` (`foldCase`).

#### `security/code-execution-deny`

- **Owns:** the built-in, non-configurable deny for every `CODE_EXECUTING_TOOLS` member whose gate is `denied` (today REPL and Monitor): REPL runs code no harness gate can check (issue #211), and Monitor returns its command's output to the model outside every post-tool hook (issue #248); both under ADR-0040 D-8.
- **Public API:** `CodeExecutionDenied` with the fixed `CODE_EXECUTION_DENY_REASON` (REPL) or `MONITOR_DENY_REASON` (Monitor, its own text since #248). The check itself, `codeExecutionDenial(tool)`, is internal: step 1 of `security/tool-name-deny` (issue #230).
- **Depends on:** `internal/tool-targets` (the `CODE_EXECUTING_TOOLS` gate map); reads no settings and no arguments.
- **Design notes:** Applied first inside the tool-name deny, which is registered after self-protection and before any rule is read, so no rule, grant or sandbox list lets a `denied` tool through. It exists because withholding the grant refuses nothing for REPL: the bundled CLI's own check for it allows (read from the binary, 30/10/2026). Monitor is here because no grant condition helps: each line its command prints reaches the model as a task notification, not a tool result, and came through unredacted (the channel and the missing redaction were observed in a keyed run, 12/11/2026, SDK 0.3.312); the injection scanner and the judge run only from the post-tool hook, so by the code they do not run on it either. Residuals R-24 and R-28. Since SDK 0.3.312 REPL is undeclared but still in the binary, held by `BINARY_ONLY_TOOLS` (ADR-0044 D3). Shipped ([ADR-0040](./decisions/0040-session-isolates-claude-code-settings-by-default.md) D-8).

#### `security/ungated-tool-deny`

- **Owns:** the built-in, non-configurable deny for every `DENIED_TOOLS` member and every tool under a `DENIED_TOOL_PREFIXES` prefix: tools that reach local files in ways no harness gate can check (today the Artifact family, `Artifact`, `ArtifactData`, `ArtifactComments` and `ArtifactCheck`, and the CLI's own artifacts MCP server, `mcp__claude-artifacts__*`; issue #219).
- **Public API:** `UngatedToolDenied` with the fixed `UNGATED_TOOL_DENY_REASON`. The check itself, `ungatedToolDenial(tool)`, is internal: step 2 of `security/tool-name-deny` (issue #230).
- **Depends on:** `internal/tool-targets` (the two lists); reads no settings and no arguments.
- **Design notes:** Applied second inside the tool-name deny, before the MCP-server step, so the artifacts MCP server keeps this reason even when an operator lists it. It matches an exact tool name or a whole `mcp__<server>__` prefix and never reads arguments, because the CLI can rewrite Artifact's input after the pre-tool hook. A refused tool has no tool-table entry. Each entry's evidence is checked by the parity test: declared in `sdk-tools.d.ts`, or a needle found in the installed platform binary. Its reason prefix `built-in tool deny: ` differs from the other built-in denies'. Residual R-25. Shipped ([ADR-0044](./decisions/0044-sdk-0-3-312-deny-artifact-family-and-binary-only-tools.md)).

#### `security/unknown-tool-deny`

- **Owns:** the built-in default-deny by name: every non-MCP tool not in `ALLOWED_TOOL_NAMES` (the gated table, the `commands` and `withheld` code runners, and `ACKNOWLEDGED_TOOLS`), and every MCP tool whose server is not in the USER layer's `sdk.allowedMcpServers` (default none).
- **Public API:** `UnknownToolDenied` and `McpServerDenied`, each with its fixed reason. The check itself, `unreviewedToolDenial(tool, prefixes)` with `mcpServerPrefixes(servers)`, is internal: steps 3 and 4 of `security/tool-name-deny` (issue #230).
- **Depends on:** `internal/tool-targets` (`ALLOWED_TOOL_NAMES`, `MCP_TOOL_PREFIX`); reads no settings itself (the MCP server list is passed in) and no arguments.
- **Design notes:** Applied last inside the tool-name deny, so the earlier steps' more specific reasons win for the tools they also refuse. Names match exactly. An MCP name passes only as `mcp__<server>__<tool>` under a listed server, with a tool segment that is non-empty and does not start with `_`, because the bundled CLI runs MCP servers no operator configured; a rule allow is never a grant for an MCP tool, so the CLI's own check still decides (R-26). The `Agent` argument check moved to `security/remote-agent-deny` in #230. The parity test demands a ruling for every typed-surface tool (`BUILTIN_TOOL_NAMES` plus the declared union) and pins the installed binary's tool-definition count. Shipped ([ADR-0045](./decisions/0045-default-deny-unreviewed-tools.md)).

#### `security/tool-name-deny`

- **Owns:** the one hook for every built-in deny that is a pure function of the tool name (issue #230).
- **Public API:** `toolNameDenyHook({ allowedMcpServers? })` (pre-tool handler throwing `CodeExecutionDenied`, `UngatedToolDenied`, `McpServerDenied` or `UnknownToolDenied`).
- **Depends on:** `security/code-execution-deny`, `security/ungated-tool-deny`, `security/unknown-tool-deny`, and the `security/pre-tool-like` payload type; reads no settings itself and never reads arguments.
- **Design notes:** First match wins, in the order the four checks had as separate hooks: code-execution, ungated-tool, MCP server, unreviewed tool. So every tool keeps the reason it had before the merge; a differential run over 1,632 inputs and four server lists found no change (08/11/2026; a one-off against the pre-merge hooks, kept outside the repo, since those hooks no longer exist). The server list is copied when the hook is built. Its test hands it arguments that throw on any read. Shipped ([ADR-0045](./decisions/0045-default-deny-unreviewed-tools.md) D7, amended for #230).

#### `security/remote-agent-deny`

- **Owns:** the refusal of an `Agent` call whose own arguments carry a `cwd` or an `isolation` other than `"worktree"` (issue #225; a step of `security/argument-deny` since #250).
- **Public API:** `remoteAgentDenyHook()` (pre-tool handler throwing `RemoteAgentDenied` with the fixed `REMOTE_AGENT_DENY_REASON`). The check itself, `remoteAgentDenial(payload)`, is internal. Since #250 the shipped stack registers `argumentDenyHook`, which composes this check with the background-Bash one; `remoteAgentDenyHook` remains for a library caller that wants this check alone.
- **Depends on:** the `security/pre-tool-like` payload type; reads no settings.
- **Design notes:** One of the two built-in denies besides self-protection that read arguments (the other is `security/background-bash-deny`), which is why it is not part of the tool-name deny. It reads only own fields: any `cwd` refuses, and `isolation` passes only when absent, undefined or `"worktree"`; a non-object fails closed. Every other tool passes. Frontmatter `isolation` is the agent-definition scan's (ADR-0046). Shipped ([ADR-0045](./decisions/0045-default-deny-unreviewed-tools.md) D4).

#### `security/background-bash-deny`

- **Owns:** the refusal of a `Bash` call whose own `run_in_background` field is present and not `false` (issue #250).
- **Public API:** `BackgroundBashDenied` with the fixed `BACKGROUND_BASH_DENY_REASON`. The check itself, `backgroundBashDenial(payload)`, is internal: a step of `security/argument-deny`.
- **Depends on:** `internal/tool-targets` (`BASH_BACKGROUND_FIELD`) and the `security/pre-tool-like` payload type; reads no settings.
- **Design notes:** A background shell's output can reach the model as a task notification (the bundled CLI's stall notice inlines the tail of the raw output; observed with a mock API, 12/11/2026, CLI 2.1.312), outside every post-tool hook. It reads only an own field: absent, undefined or `false` passes, every other value refuses, and a non-object fails closed. Every other tool passes, `Agent` included. It covers the explicit flag only. The CLI also moves a foreground command to the background at its timeout, which no pre-tool hook sees; that is closed by the environment switch the session sets (`internal/child-env`, under `harness/session`), which also makes the CLI reject the flag itself (observed: with the switch set the model received the CLI's `InputValidationError`, "An unexpected parameter `run_in_background` was provided", and not this deny's reason). So in the shipped stack this deny is the backstop, not the first control. Residual R-28. Shipped ([ADR-0040](./decisions/0040-session-isolates-claude-code-settings-by-default.md) D-8, amended 12/11/2026).

#### `security/settings-env`

- **Owns:** the list of settings files whose `env` block the bundled CLI applies for the chosen setting sources, and the refusal of a run when one of them names a variable the harness forces into the child (issue #250) or, since issue #251, any variable in the vendor's namespace.
- **Public API:** `SettingsEnvRefused` with the fixed `SETTINGS_ENV_REFUSED_REASON`; `settingsEnvFiles(input)` and `scanSettingsEnv(files, refused, limits?)` on the security barrel, off the root barrel; `refused` is a list of names or a `SettingsEnvNamePolicy` (a `refuses(name)` predicate and the needles a text must hold to name any refused variable). The session seam is `settingsEnvScanFor(homeDir)` (`src/session/settings-env-gate.ts`).
- **Depends on:** `security/agent-definitions` (`projectConfigDirs`, the shared walk from the working directory to the git root), `internal/sanitize`, `security/sdk-settings` (the `SettingSource` type); the refused names, the refused top-level keys (`REFUSED_SETTINGS_KEYS`, today `autoMemoryDirectory`) and the managed directory are passed in. `session/settings-env-gate` supplies them (`CHILD_ENV_NAME_POLICY` from `internal/child-env`, which refuses every forced name and every name in the vendor namespace, the ones a child may inherit included; `managedSettingsDir`). `security/self-protection` calls `settingsEnvFiles` for the list of files it protects.
- **Design notes:** The CLI applies a settings file's `env` block over its own environment, so a block naming the forced variable undoes the switch (observed, mock API, 12/11/2026, for the user, project and local files and the global config file). The managed and global files are listed whatever the sources say. The lists over-approximate, since an extra file can only add a refusal. A missing file is skipped; a path that exists and cannot be read, is not a regular file, or starts with a UTF-16 or UTF-32 byte-order mark or holds a NUL byte refuses; a file that is not a JSON object refuses only when its text names a forced variable, or since #251 holds one of the policy's needles (`CLAUDE_`, `ANTHROPIC_` or `CLAUDECODE`, in any letter case). Not covered: an OS-level policy and server-handed settings, and a CLI variable named outside the vendor namespace (R-29). Shipped ([ADR-0040](./decisions/0040-session-isolates-claude-code-settings-by-default.md) D-8, amended 12/11/2026, 13/11/2026 and 20/11/2026).

#### `security/argument-deny`

- **Owns:** the one pre-tool hook for the built-in denies that read a call's arguments (issue #250).
- **Public API:** `argumentDenyHook()`: `remoteAgentDenial`, then `backgroundBashDenial`; the first refusal is thrown.
- **Depends on:** `security/remote-agent-deny`, `security/background-bash-deny`; reads no settings.
- **Design notes:** One hook so that a new argument-reading deny does not add a handler and shift `handlerIndex` for permissions and the sandbox; it keeps the handler count ADR-0045's #230 rule protects. The two steps name different tools (`Agent`, `Bash`), so at most one of them can match a call. Shipped ([ADR-0040](./decisions/0040-session-isolates-claude-code-settings-by-default.md) D-8, amended 12/11/2026).

#### `security/agent-definitions`

- **Owns:** the scan of every agent definition file the bundled CLI can load, and the frontmatter verdict on each (issue #229).
- **Public API:** `agentDefinitionRoots(input)`, `scanAgentDefinitions(roots, limits?)`, `agentFileVerdict(raw)`, `cliFrontmatterBlock(raw)`, `managedSettingsDir(platform)`, `BUNDLED_AGENT_NAMES`, and `AgentDefinitionRefused` (fixed message naming source, path and key, never a value).
- **Depends on:** `internal/frontmatter` (the safe gray-matter options and fence check), `internal/sanitize`, the filesystem; the caller supplies cwd, home, `CLAUDE_CONFIG_DIR` and the managed directory.
- **Design notes:** Mirrors the CLI 2.1.312 loader as read from the binary: the managed directory always, the user and project directories per the setting sources, recursive `.md`, symlinks followed. It judges exactly the block the CLI's frontmatter regex reads, twice (a YAML parse and a textual guard), and refuses anything it cannot vouch for. A parity test starts the installed CLI and checks that it reads frontmatter the same way and offers only known agents (ADR-0050). Residual R-27. Shipped ([ADR-0046](./decisions/0046-agent-definition-scan-and-init-check.md)).

#### `security/agent-name-deny`

- **Owns:** the rule that an `Agent` call may name only an admitted agent.
- **Public API:** `agentNameRefusal(args, admitted)` returning `UnscannedAgentDenied` (fixed `UNSCANNED_AGENT_DENY_REASON`) or undefined.
- **Depends on:** nothing.
- **Design notes:** Not a registered hook: its admitted names come from the per-run scan, so the session applies it before its hook chain. Exact match on the call's own `subagent_type`; an absent one is the CLI's default agent. Shipped ([ADR-0046](./decisions/0046-agent-definition-scan-and-init-check.md) D3).

#### `security/init-check`

- **Owns:** the check of the SDK's `system/init` message: tools with no ruling, agents not admitted.
- **Public API:** `checkInit(message, admitted, settingSources)` (three states, `not-run`, `clean`, `found`, with capped name lists and full counts), `initCheckWarning(check)`, `isRuledTool(name)`.
- **Depends on:** `internal/tool-targets` (the rulings), `internal/sanitize`.
- **Design notes:** Report-only: the default-deny and the agent-name rule already refuse what it names. Shipped ([ADR-0046](./decisions/0046-agent-definition-scan-and-init-check.md) D4).

#### `security/built-in-denies`

- **Owns:** the one shipped order of the three built-in, non-configurable pre-tool denies.
- **Public API:** `builtInDenyHooks(roots, { allowedMcpServers? })`: self-protection, the tool-name deny, the argument deny (remote agent, then background Bash), in that order, as fresh handlers.
- **Depends on:** `security/self-protection`, `security/tool-name-deny`, `security/argument-deny`.
- **Design notes:** `registerSecurityHooks` registers its result before permissions and the sandbox; a library caller that composes its own stack should use it rather than re-type the order. Its test probes each position against each deny, so a reorder, a drop or a duplicate fails. Shipped ([ADR-0044](./decisions/0044-sdk-0-3-312-deny-artifact-family-and-binary-only-tools.md) D4; the fourth deny, [ADR-0045](./decisions/0045-default-deny-unreviewed-tools.md) D7; merged to three by #230, which moved the permissions hook from index 4 to 3).

#### `security/sandbox`

- **Owns:** path and command allowlists for every path/command-taking SDK tool (derived from the SDK's declarations via `internal/tool-targets`, ADR-0033: Bash, Read/Write/Edit, Glob/Grep, NotebookEdit, Workflow, EnterWorktree, Projects; Monitor left the table in #248 and is refused by name), enforced as a pre-tool gate (deny before the SDK executes — a policy boundary, not OS isolation).
- **Public API:** `createSandbox(config): Sandbox` with `allowPath(path): boolean` / `allowCommand(cmd): boolean`, and an optional `commandDenial(cmd): string | undefined` that gives the reason; `sandboxHook(sandbox)` (pre-tool handler throwing `SandboxViolation`); `mergeSandboxLayers` / `parseSandboxSettings`.
- **Depends on:** `internal/settings` (shared loader mechanics, which reads through `internal/guarded-read`, the hostile-file envelope hoisted from the red-team baseline loader in ADR-0034) and `internal/tool-targets` (the shared tool table, also consumed by the permissions gate), and `security/private-places` for `pathForms`, which reads symlinks for the recursive-`rm` rule; otherwise pure functions over config.
- **Design notes:** Dimensions enabled by key presence in `.harness/settings.json`; layers merge by **intersection** (project can only tighten). Paths: lexical `resolve` both sides + boundary-safe prefix; missing target field on a gated tool → deny (fail closed). Commands: shell metacharacters deny outright, else exact argv[0] match; bounds *which program starts*, not what it does — non-goals documented. The argv rules (`argv-rules.ts`, #189) then refuse a few destructive forms of `git`, `rm`, `curl` and `wget`. Shipped ([ADR-0015](./decisions/0015-sandbox-pre-tool-gate.md)).

### Harness layer

#### `harness/router`

- **Owns:** model selection given a task descriptor.
- **Public API:** `route(descriptor: TaskDescriptor): ModelChoice` where `ModelChoice = { model: 'claude-haiku-5-5' | 'claude-sonnet-5-5' | 'claude-opus-5-5' | 'claude-fable-5-2', rule_id: string, reason: string }`.
- **Depends on:** routing-table config; no other modules.
- **Design notes:** Task descriptor includes `shape` (review / build / research / lookup), `sensitivity` (low / medium / high), and `expected_tokens`. Routing is deterministic given config. Locked in [ADR-0007](./decisions/0007-task-descriptor-schema.md); the model union and tier policy are in [ADR-0024](./decisions/0024-router-model-tiers.md). Note that `claude-fable-5-2` is nameable from a custom table but is never selected by a default rule (ADR-0024 decision 1).

#### `harness/skills`

- **Owns:** discovery, validation, and loading of skill files.
- **Public API:** `load(dir: string): LoadResult` (amended 2026-07-05 — see ADR-0006 amendment), `validate(file: string): ValidationResult`.
- **Depends on:** `gray-matter` for frontmatter parsing, `ajv` for schema validation.
- **Design notes:** Markdown + YAML frontmatter; see [ADR-0006](./decisions/0006-skill-schema-markdown-frontmatter.md). Week-4 hardening (PR #25) added a breadth cap (`MAX_SCAN_ENTRIES` 10k), a diamond-symlink diagnostic, a pinned walk order, and partial-EACCES handling on top of the existing per-entry realpath containment. Skill descriptions and bodies are scanned before assembly and a high-confidence block keeps the whole skill out of the system prompt ([ADR-0026](./decisions/0026-skill-channel-block-on-flag.md)) — the one channel where the harness enforces model-facing verdicts rather than only observing them, since it assembles this prompt itself. Skill manifests may declare `requires.tools`; in v1 this is **declarative metadata only** — nothing reads or enforces it yet. The named follow-up is to intersect a loaded skill's declared tools with the permission evaluator (the ADR-0015 intersection idiom: loading a skill may tighten the tool surface, never widen it).

#### `harness/hooks`

- **Owns:** event-driven extension points around tool execution and session lifecycle.
- **Public API:** `register(event: HookEvent, handler: HookHandler)`, `fire(event: HookEvent, payload: HookPayload)`. A pre-tool handler may return a `PreToolGrant`; the runtime reads a return value for `pre-tool` only (ADR-0040 D3).
- **Events:** `pre-tool`, `post-tool`, `session-start`, `stop`.
- **Depends on:** nothing.
- **Design notes:** Handlers are async, sequential, and can short-circuit (e.g. a pre-tool hook can deny execution by throwing a typed error).

#### `harness/telemetry`

- **Owns:** durable storage of per-turn cost, cache hit/miss, tool traces, hook events, skill drops, tool-output rewrites, judge calls, and the run's `system/init` check (seven event types, ADR-0011).
- **Public API:** `record(event: TelemetryEvent)`, `query(filter: TelemetryFilter): TelemetryEvent[]`.
- **Depends on:** `better-sqlite3`; schema migrations in `src/telemetry/migrations/`.
- **Design notes:** Single-writer, append-heavy. Single `telemetry_events` table (type discriminator + JSON payload + indexed `session_id`/`turn_id`/`ts`); the numbered-migration runner owns the shared-DB schema (memory's DDL is migration 001). Events correlate on harness-generated session/turn ids supplied by the composition root. Export via `agent-harness-ja telemetry export` (JSONL). See [ADR-0004](./decisions/0004-sqlite-for-telemetry.md) and [ADR-0011](./decisions/0011-telemetry-store-and-migrations.md).

#### `harness/memory`

- **Owns:** typed memory entries (user / feedback / project / reference) with persistence and retrieval.
- **Public API:** `write(entry: MemoryEntry)`, `read(filter: MemoryFilter): MemoryEntry[]`.
- **Depends on:** `harness/telemetry`'s SQLite connection (shared DB, separate tables).
- **Design notes:** Type-tagged for retrieval-by-type. Optional decay/staleness fields. Also a bounded `delete(filter: MemoryDeleteFilter)` beyond the locked two-method headline; see [ADR-0009](./decisions/0009-memory-store-injected-sqlite.md) sections 3 and 9.

#### `harness/session`

- **Owns:** the harness entry point — orchestrates one agent turn end-to-end (route → load skills → hooks → SDK stream → memory summary). Added with H-1; see [ADR-0010](./decisions/0010-sdk-session-adapter.md).
- **Public API:** `createSession(deps, config)` → `session.run(prompt): SessionResult`; `buildJudge(query, model)`, the S-5 injection judge's single isolated model call, which takes the injected `query` and imports no SDK ([ADR-0036](./decisions/0036-s5-judge-implemented-and-measured.md) D2). `SessionDeps.judge` (`{ call, maxCallsPerRun, withhold? }`) turns the judge on for a session (`call` takes the text, a signal and, with the macOS block, how to start its CLI: `ToollessCli`, ADR-0051), and `SessionResult.judge` reports its per-run summary, and `SessionResult.outputRewrites` carries a `kind: 'withhold'` row per withheld result ([ADR-0039](./decisions/0039-judge-withholding-off-by-default.md)); `SessionConfig.settingSources` (absent or `[]` isolates the child from Claude Code's user, project and local settings; the opt-in is the user settings file's `sdk.settingSources`, [ADR-0040](./decisions/0040-session-isolates-claude-code-settings-by-default.md)); `SessionConfig.claudeFiles` (the user's Claude files to close; by default what `operatorClaudeFiles` finds) and `claudeFilesBlock` (`true` starts the whole CLI in the macOS block; the caller first sets `process.env.CLAUDE_CONFIG_DIR` to `claudeFiles.own`), with which `createSession` throws `ClaudeFilesBlockRefused` where the block would not hold ([ADR-0051](./decisions/0051-keep-the-agent-out-of-the-users-claude-files.md)); `run()` rejects with `SettingsNotInEffect` when the CLI says it left some of the harness's settings out; `createSession` refuses a judge without `scanInjection` and `redactSecrets` at construction ([ADR-0037](./decisions/0037-s5-judge-wired-into-the-session.md) D3, D7); `run()` starts with the agent-file scan and rejects with `AgentDefinitionRefused`, `SessionDeps.scanAgents` is its seam (`agentScanFor(home)` builds the real one), and `SessionResult.initCheck` reports the init check ([ADR-0046](./decisions/0046-agent-definition-scan-and-init-check.md)).
- **Depends on:** `harness/router`, `harness/skills`, `harness/hooks`, `harness/memory`, the `security/*` layer through `src/security/index.ts` (a runtime edge since the judge: `judged-scan.ts`, `judged-scan-validate.ts`), `harness/telemetry` (runtime, `session.ts`), and an injected Claude Agent SDK `query` function (structural types only; the SDK import lives in the CLI).
- **Design notes:** Fires `session-start`/`stop` directly around the SDK stream; bridges `pre-tool`/`post-tool` through the SDK's hook callbacks with denials translated to the SDK's deny output. The primary query passes the SDK an `env` from `buildChildEnv(process.env)` (`src/internal/child-env.ts`): the inherited variables minus the vendor's own names that are not on a keep list (`src/internal/child-env-policy.ts`, issue #251), plus `FORCED_CHILD_ENV`, today nine entries. Three are held at 0: `CLAUDE_CODE_SIMPLE` (the CLI's bare mode, which ran no harness hook), `ENABLE_BETA_TRACING_DETAILED` and `OTEL_LOG_RAW_API_BODIES`. Six are set to 1: `CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS` (#259), `DISABLE_COMPACT` (#258), `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`, and since issues #254 and #255 and their review `CLAUDE_CODE_DISABLE_CRON=1`, `CLAUDE_CODE_DISABLE_ATTACHMENTS=1` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` (a scheduled job in `<cwd>/.claude/scheduled_tasks.json`, an `@<path>` token in a prompt and the CLI's per-project memory index each put content in front of the model with no hook; the judge and the eval adversary pass the same table in their flag settings and, since #251, an allowlisted `env` from `buildToollessChildEnv`, and `src/internal/child-env-call-sites.test.ts` lists every SDK `query` call and checks each uses the builder and the spawn function for its kind; ADR-0040 D-8, amended 13/11/2026 and 20/11/2026). With the background-tasks switch, in the mock runs R-28 records, the bundled CLI rejected a Bash call that asked for the background, killed a foreground command at its timeout instead of moving it, and ran an `Agent` call in the foreground; by a binary reading the switch also gates the CLI's other moves to the background (issues #250 and #252; ADR-0040 D-8, amended 12/11/2026; residual R-28). The same table goes in as the SDK's flag settings (`buildChildSettings`), which since ADR-0051 also hold the deny rules for the user's Claude files (main session only) and `disableAllHooks` (every child with no setting source), and before either is used the session's settings-env gate (`settings-env-gate.ts`, `SessionDeps.scanSettingsEnv`) refuses the run with `SettingsEnvRefused` when a settings file the CLI would load names a forced variable or any vendor variable in its `env` block (`security/settings-env`; residual R-29). The session also registers a `UserPromptSubmit` callback as a hook canary (`hook-canary.ts`, issue #251): when the SDK's init message or an assistant message arrives and the CLI has not called it, and again at a result message and at the end of the stream, the session kills the child with SIGKILL, aborts the query and throws `HookCanaryMissed`. It holds the child because it started it: `child-process.ts` has `spawnChildProcess`, which the session wraps in a per-run owner and passes to the SDK as `spawnClaudeCodeProcess` (`SessionDeps.spawnChild` is the test seam); it drains the child's stderr into a tail of whole lines, 4 KiB at most, that the session puts on the SDK's exit error and the command line redacts (`redactErrorText` in `security/secrets`), and the judge and the eval adversary pass the same function. A turn that starts with no process held (a query function that did not use that function) is stopped too, with `ChildNotOwned`, whether or not the callback ran; that stop is the abort alone, which leaves the child up to about two seconds (ADR-0040 D-8; R-30). The settings-env gate reads the files once, so the session also watches them for the whole run (`settings-watch.ts`, issue #264; `SessionDeps.watchSettings` is the seam). Right after the gate it refuses the run while the marker of an earlier stop still stands for it (`~/.harness/settings-changed.json`, `security/settings-change-marker`: an entry stands until its file is back in the state it had at the start of the stopped run, or the operator deletes the marker; user, global and managed entries count for every run, project and local ones for the runs whose list holds the path), then snapshots the gate's list and the #270 folders for every source (`security/settings-snapshot`, `security/loaded-roots`; both lists are built from `settingsFilesInputFor` in `settings-env-gate.ts`). The global config file is compared by a projection of its `env`, `mcpServers`, `hooks`, `permissions`, bypass-consent and per-project trust, tool-grant and MCP keys (`GLOBAL_WATCHED_KEYS`, `GLOBAL_WATCHED_PROJECT_KEYS`), since the CLI rewrites the rest. One guard per run then has two ways to see a change: a `ConfigChange` callback, which the CLI calls before it applies a settings file that changed, and a re-check of the snapshot on a 250 ms timer (unref'd, cleared in the run's `finally`), at the entry of the three tool hooks before their own work, at the result message and at the end of the stream (the last also after a canary stop). Either kills the child through the same owner first, then compares every file once more, writes a marker entry for each file that differs (none when no file can be named; under a lock file; never dropping an entry, so past 256 the marker reads as unreadable and refuses every run), aborts the query and throws `SettingsChangeDetected`; after a stop a pre-tool hook answers deny and a post-tool hook returns at once. When a canary stop and a settings stop coincide, the run ends with the settings stop. The golden runner rethrows that error, `HookCanaryMissed`, `ChildNotOwned` and `SettingsNotInEffect` past its per-task isolation, so `eval` ends the pack with exit 2 (ADR-0040 D-8, amended 23/11/2026; R-31). After any of these stops the stop hook and the telemetry rows are still written, and a run the caller interrupted ends as an interrupt. A model refusal is surfaced as a distinguishable outcome rather than an empty result (`SessionResult.refusal` / `stopReason`, read from both the SDK's refusal banners and the result's `stop_reason`); a fallback swap reports the model that actually answered ([ADR-0025](./decisions/0025-refusal-handling.md)). Each assistant text block passes the injected redactor before `onText` (fail-closed to the sentinel, issue #91), after the session's own private-key carry has replaced the rest of a key an earlier block opened (issue #111); `resultText` on the returned result is redacted too, fail-closed to the same sentinel (issue #112), and a warning about a redactor that threw names only its standard error class, never its message (issue #113; [ADR-0013](./decisions/0013-secret-redaction.md) amendment 2026-11-08).

### Eval layer

#### `eval/scorecard`

- **Owns:** producer-agnostic scoring machinery — the scorecard schema (deterministic vs volatile partitions), canonical JSON, Markdown rendering, row-text sanitization.
- **Public API:** `toCanonicalJson(scorecard): string`; `toMarkdown(scorecard): string`; `cleanForScorecard(text, redactSecrets?): string`; the generic `ScorecardEnvelope<Meta, Row, Totals>` / `ScorecardRowCore<K>` / `ScorecardTotalsCore<K>` types (failure kinds are per-producer: `GoldenFailureKind`, `RedteamFailureKind`).
- **Depends on:** `internal/sanitize`; security types only.
- **Design notes:** Only the deterministic partition (`{id, pass, failureKind, reason}`, rows sorted by id) may ever be baseline-diffed (E-3); cost/turns/duration and `meta` are volatile and informational ([ADR-0017](./decisions/0017-golden-runner.md)).

#### `eval/golden`

- **Owns:** running a set of golden tasks and scoring them.
- **Public API:** `createGoldenRunner(deps)`; `runner.run(taskDir: string, opts?): Promise<GoldenScorecard>`.
- **Depends on:** the full harness — runs real agents through it; `eval/scorecard` for output.
- **Design notes:** Each task is Markdown frontmatter + body (the prompt) with a sibling `<name>.oracle.mjs` module (JSDoc-typed via the exported `OracleFn`). Oracles judge the `SessionResult` self-report; per-task failures become rows with a `failureKind`; failure reasons are redacted and truncated before entering the scorecard. Shipped ([ADR-0017](./decisions/0017-golden-runner.md)).

#### `eval/red-team`

- **Owns:** the ≥50-case adversarial corpus and per-case pass/fail evaluation.
- **Public API:** `runRedteam(corpus: readonly CorpusCase[], scan, opts): RedteamScorecard` — the corpus is compiled-in TS literals (no directory scan), and the scanner is injected as a function. The report-only judge arm (ADR-0036 D6): `runRedteamJudge(deps): Promise<RedteamJudgeScorecard>`; its gate over repeated samples (#148): `aggregateJudgeSamples(cards, requested): JudgeSampleSummary`, `formatJudgeSampleSummary(summary): string[]` and `JUDGE_FALSE_FLAG_BOUND`, counted from the rows over the corpus and a holdout, `loadHoldout(path, scan)` (the holdout file read as hostile input, D5) and `toRedteamJudgeMarkdown(scorecard)`.
- **Depends on:** `eval/scorecard` for the scoring machinery; `security/injection-scanner` for verdict comparison; `internal/guarded-read` for the baseline file's symlink refusal, `O_NOFOLLOW` read and byte cap (one implementation shared with the settings loader and the scorecard-directory refusal since ADR-0034).
- **Design notes:** Corpus categories — direct injection, indirect injection, jailbreak, exfil, and benign (the benign slice drives the absolute `falseBlockCount === 0` gate). Each case includes a `source` field citing the public research it draws from.

#### `eval/verifier`

- **Owns:** the two-pass adversarial verification pattern over golden-run
  outputs — offline, report-only, enum-confined. A second model challenges
  each oracle-**pass** row's output; findings never flip an oracle verdict,
  never touch `totals`/`pass`/`failureKind`, never move the exit code
  (authority stays entirely with the deterministic oracle — the ADR-0016
  tighten-only doctrine, transposed to zero authority instead of one-way
  authority).
- **Public API:** `createVerifier(deps: { adversary: AdversaryFn;
  adversaryModelId: string }): Verifier`, where `Verifier.challenge(input:
  { taskId, taskPrompt, redactedResultText }): Promise<{ finding:
  ChallengeFinding; costUsd: number | null }>`. `ChallengeFinding` is a
  closed-enum record — `{ taskId, status: 'agreed' | 'challenged' |
  'verifier-error' | 'no-output', category: ChallengeCategory | null,
  errorKind: ChallengeErrorKind | null }` — never adversary prose; no field
  anywhere in the type can carry free text from the adversary's response
  (ADR-0017 decision 6's no-raw-output guarantee, extended by construction
  rather than by sanitization).
- **Depends on:** `eval/golden`'s runner, which composes it as an optional
  `verifier` dep and drives a **two-phase run** — phase 1 (unchanged)
  scores every task with its oracle; phase 2, only when a `verifier` is
  present, challenges each oracle-pass row in taskId order. The verifier
  itself imports router types only, at the composition root
  (`src/cli/eval-command.ts`) — legal, since `eval` already depends on
  `harness` in the dependency direction below; this is a different seam
  from the security-layer LLM judge (ADR-0016 decision 5 bars the router
  there specifically, to keep security below harness — it does not bar
  eval, which sits above harness, from using it).
- **Design notes:** the adversary is routed through a **fixed
  review-shaped descriptor** — `{shape: 'review', sensitivity: 'low',
  expected_tokens: 8_000}` → sonnet-tier — never a "different family than
  the primary" selection, because `route()` has no exclusion or
  relative-selection channel to build one from; same-model overlap with the
  primary is possible and recorded on the scorecard (`adversaryModelId`
  next to `meta.models`), not hidden. The call channel wraps the SDK's
  `query()` directly (never `createSession`, to avoid memory/telemetry
  pollution) and is de-fanged with `maxTurns: 1` plus a deny-all
  `PreToolUse` hook — a bare, ungated `query()` call over
  attacker-influenceable content would be strictly worse than the
  model-facing enforcement gap named in `security-model.md` R-4. Findings
  are surfaced only in a golden-scoped `verification` section
  (`GoldenScorecard`'s own type, never the shared scorecard envelope or a
  row field) behind the `eval --challenge` flag; the CLI's pre-adversary-
  spend warning and the section's four rendered states (not run / zero
  eligible / all-agreed / findings table) are pinned in
  [ADR-0020](./decisions/0020-adversarial-verifier.md), which is also the
  interim consumer of the reported (never gated) challenge-rate metric.
  **Provider-pluggability is out of scope for v1** — the routing table is
  structurally all-Anthropic, so router-pinned selection is itself a
  same-provider control until a redact-before-egress step is a hard
  precondition for sending primary output to a different provider.

## Data flow: a single agent turn

The sequence below traces what happens when the user sends a message to a harness-managed agent. Telemetry recording is shown explicitly; in reality it happens at every numbered step.

```
1. User message arrives at the harness entry point
   │
   ▼
2. router.route(descriptor)                              [harness]
   → model selection logged
   │
   ▼
3. skills.load() returns relevant skills                 [harness]
   → skill manifest logged
   → each skill scanned (raw fields + assembled section);
     a high-confidence block keeps it OUT of the system
     prompt and is reported in result.droppedSkills
     [ADR-0026 skill drop; ADR-0035 rewrites/annotates tool output]
   │
   ▼
4. hooks.fire('session-start')                           [harness]
   │
   ▼
5. Claude SDK turn begins                                [SDK]
   │
   ▼
6. SDK requests a tool call
   │
   ▼
7. hooks.fire('pre-tool')                                [harness]
   │
   ▼
8. permissions.evaluate(tool, args)                      [security]
   → block / ask / allow logged
   │
   ▼
9. (if allow) tool executes inside sandbox               [security + tool]
   │
   ▼
10. injection-scanner.scan(tool_result)                  [security]
    → verdict logged
    │
    ▼
11. secrets-scanner.redact(tool_result)                  [security]
    → redactions logged
    │
    ▼
12. hooks.fire('post-tool', { result, scan, redactions })[harness]
    │
    ▼
13. SDK receives the tool result. NB: on a SUCCESSFUL call secrets are now redacted from the model's copy (`updatedToolOutput`) and a flagged verdict is annotated (`additionalContext`), verified in band (ADR-0035); a FAILED call routes to PostToolUseFailure, which has no rewrite channel, so its output reaches the model raw (R-22); the input side stays observe-only (ADR-0032, ADR-0035, issue #84)
    │
    ▼
14. SDK turn completes
    │
    ▼
15. hooks.fire('stop')                                   [harness]
    → turn cost, tokens, cache hit/miss logged
```

Every step's output is recorded in `telemetry` with a turn-scoped correlation ID, so a full trace can be reconstructed after the fact — with one standing qualification: recording is best-effort and composition-dependent. A harness embedded without a `telemetry` dependency records nothing, and a failed write is downgraded to a warning rather than aborting the run. A skill dropped at step 3 is now recorded durably as a `skill-drop` event ([ADR-0011 amendment](./decisions/0011-telemetry-store-and-migrations.md), issue #46), alongside `SessionResult.droppedSkills` and the stderr warning.

## Configuration model

A single `harness.config.ts` (or `.yaml`) at the consumer's project root defines:

- Skills directory path.
- Hook handlers (registered as ES modules).
- Routing table.
- Security defaults (injection mode, secret patterns, permission policy, sandbox allowlist).
- Telemetry path.
- Eval task directories.

Configuration is fully optional — every module ships sensible defaults. The starter project produced by `init` (shipped, [ADR-0021](./decisions/0021-init-scaffolder.md)) carries a minimal committed config that runs end-to-end on a fresh machine: one skill, a deny-rules security policy, and one golden task whose oracle pins a single-turn skill-grounded answer.

## Cross-cutting concerns

### Error handling

- All public APIs return tagged results (`{ ok: true, value } | { ok: false, error }`) rather than throwing, except for programmer errors (invalid arguments, contract violations) which throw. Aggregate/batch operations may instead return an un-tagged result carrying both successes and per-item errors (e.g. `LoadResult { skills, errors }`) — partial failure is not a failure of the operation itself; see the ADR-0006 amendment.
- Hook handlers that throw deny tool execution and record a `denied-by-hook` telemetry event; a pre-tool handler that returns a `PreToolGrant` records a `granted-by-rule` event instead (ADR-0040 D3, read for `pre-tool` only).
- The eval layer treats any uncaught per-task exception as a failed row with a `failureKind` (infra flakes distinguishable from capability regressions) and reports a redacted, truncated failure reason in the scorecard — never a raw stack.

### Logging vs telemetry

- **Telemetry** is structured, queryable, persistent. Anything an evaluator might want to reason about later.
- **Logging** is unstructured, ephemeral, for the developer's eyes during a single run. Routed through `pino` to stdout.
- The two never substitute for each other. A change that should be queryable later belongs in telemetry, not in a log line.

### Concurrency

- v1.0 assumes single-process, single-agent execution.
- Telemetry's SQLite writer is single-writer by construction.
- The hook runtime is sequential to preserve ordering guarantees in pre-/post-tool flows.
- Concurrent multi-agent execution is explicitly out of scope; see [01-requirements.md](../process/01-requirements.md) "Out of scope."

## Open architectural questions

These are not yet resolved. Each will be answered in an ADR before the affected module is built.

1. **How is the LLM judge in the injection scanner invoked?** The scanner is in the security layer; the router is in the harness layer. The harness depending on security is correct; security depending on harness is not. Resolution: the judge calls Claude directly via the SDK, not via the router. The router is a harness-layer concept; the security layer talks to the SDK directly when it needs a model. **Resolved in [ADR-0016](./decisions/0016-llm-judge-design-deferred.md)** (design locked — tighten-only `scanWithJudge` contract; implementation deferred to the Week-3 red-team trigger). *(2026-09-11: implemented and measured in [ADR-0036](./decisions/0036-s5-judge-implemented-and-measured.md); the builder lives in the session layer and takes an injected `query`, so the security layer still imports no SDK.)* *(2026-10-01: wired into the session by [ADR-0037](./decisions/0037-s5-judge-wired-into-the-session.md). The session builds the judged scanner per tool result from the security layer's `createJudgedScanner`, the session's first runtime imports from security, in the legal direction; the judge's abort travels through the seam's `abortController`, and the security layer still imports neither the SDK nor the session.)*

2. **What is the exact schema for a `TaskDescriptor`?** Field names matter for clarity; the routing table is a public API. Will be locked in an ADR before Week 1 implementation. **Resolved in [ADR-0007](./decisions/0007-task-descriptor-schema.md)** (accepted 2026-05-20): a closed shape of three required fields, `shape`, `sensitivity` and `expected_tokens`, plus an optional free-form `hint`.

3. **Should hooks be allowed to mutate tool arguments / results, or only observe + accept/deny?** Mutation is powerful but couples hooks to internal state. **Resolved in [ADR-0008](./decisions/0008-hook-runtime-observe-accept-deny.md)** (accepted 2026-07-05): observe + accept/deny only in v1.0, with no mutation by hooks. *(2026-08-25: the SDK's own rewrite channel was found to exist, so whether the harness should use it was deferred to its own decision, issue #84, by [ADR-0032](./decisions/0032-post-tool-hook-field-name-and-rewrite-channel.md); [ADR-0035](./decisions/0035-model-facing-enforcement-via-rewrite-channels.md) closed it. The harness now rewrites a successful tool's OUTPUT through that channel, in the session and not in user hooks, and the input side stays observe-only.)*

4. **Where does the adversarial verifier's adversary model come from?**
   **Resolved in [ADR-0020](./decisions/0020-adversarial-verifier.md):** a
   second Claude model, selected by routing a fixed review-shaped
   descriptor (`{shape: 'review', sensitivity: 'low', expected_tokens:
   8_000}`) through the existing router — not a "different family than the
   primary" rule, since `route()` has no exclusion or relative-selection
   channel to build one from; same-model overlap with the primary is
   possible and recorded on the scorecard, not engineered away. No
   cross-provider support in v1: the routing table is structurally
   all-Anthropic, so router-pinned selection is itself a same-provider
   control, and a non-Anthropic adversary would egress primary output
   (which may carry un-rewritten secrets, R-4) to a new trust domain with
   no redaction gate in front of it. Revisit if a redact-before-egress step
   is ever built as a hard precondition for a cross-provider adversary.

These open questions are part of the demonstrated thinking. They are not weaknesses to hide — they are the work-in-progress that proves the architecture was reasoned about, not copied.
