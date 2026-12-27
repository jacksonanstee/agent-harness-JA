# ADR-0015: Sandbox boundaries as a pre-tool gate (S-4)

Date: 2026-07-06
Status: Accepted

## Context

S-4 (MUST) requires Bash/file tools to "execute inside a sandbox with a configurable allowlist of paths and commands", verified by negative tests asserting blocked paths fail closed. Three S-3 review findings were deferred here: hoisting the settings-file loader to a shared leaf, executor path-base parity, and the command-string bypass class.

**This harness has no tool executor — the Claude Agent SDK executes tools.** What S-4 can honestly build is a *pre-tool gate*: deny the call before the SDK runs it, through the same channel S-3 uses (any pre-tool throw denies). It is a policy boundary, not OS isolation. This ADR says so plainly and enumerates what a string-level gate cannot stop, because a sandbox that overclaims is worse than no sandbox.

## Decision

### 1. Presence-enabled dimensions, intersection across layers

Config extends the existing settings files: `{ "sandbox": { "paths": { "allow": [...] }, "commands": { "allow": [...] } } }`. Each dimension is enabled by its key's presence; absent everywhere → sandbox off (backwards compatible). There is deliberately no `mode: off` switch — an off-switch is a loosening channel a project file could flip.

Layers merge by **intersection**: when both user and project define a dimension, an entry survives only if both allow it (compared under the same identity grammar the gates use); a single defining layer applies alone — a restriction the other layer never opted into, never a widening. Allowlists invert the permissions problem — concatenation would let a cloned repo's `.harness/settings.json` grant itself `/`. Intersection is the allowlist analogue of ADR-0014's sticky deny: a project can only tighten. `MAX_ALLOW_ENTRIES = 1000` per list (same attacker-influenced-input rationale as `MAX_RULES`).

### 2. Path gate: shared tool table, case-aware lexical canonicalisation, refuse to guess

The gated tool surface lives in ONE shared table (`src/internal/tool-targets.ts`), consumed by both the sandbox and the permissions evaluator. The review of the first cut found each module keeping a private four-tool table while assuming the other covered the rest — `Glob`, `Grep`, `NotebookEdit` and `MultiEdit` bypassed **both** gates. The shared table covers all path/command-taking SDK tools and is pinned by a test, so extending it is a visible act. *Amended 2026-08-26 (issue #86, ADR-0033): "covers all" was false at the only SDK version the harness has run. Five declared tools (`Projects`, `Workflow`, `Monitor`, `Artifact`, `EnterWorktree`) were never in the table, and `MultiEdit`, listed here, was never declared by the SDK. The table is now derived from `sdk-tools.d.ts` by a parity test in both directions and `MultiEdit` left it; ADR-0033 records the shape decision, the absent-optional-field rule and the gate's stated reach.* Network-egress tools (`WebFetch`/`WebSearch`) are deliberately absent: they need a URL/domain dimension, not a path prefix (Revisit if).

When enabled, a path-tool call is allowed only if the canonicalised target sits under some canonicalised entry with a boundary-safe check (`target === base || target.startsWith(base + sep)` — `/allowed` never matches `/allowed-extra`). Directory boundaries are **inclusive**: a `dir/*` permission match pattern matches the bare `dir` too (the permissions evaluator's `matchesPathGlob`), so a `{tool:'Glob', match:'/secrets/*'}` deny rule cannot be dodged by passing the bare directory — a verify-pass finding, since `Glob(path='/secrets')` enumerates the whole directory. Canonicalisation is lexical `resolve` **plus case folding on darwin/win32**, whose default filesystems are case-insensitive — verified live in review: without folding, `/ETC/passwd` is the same file as `/etc/passwd` but a different string, dodging permissions deny rules entirely. Trade-off (documented): on an opt-in case-*sensitive* volume on those platforms, folding conflates two distinct files. A **present but empty** allowlist denies everything. A gated tool whose target field is missing or non-string is **denied** — the sandbox refuses to guess — except `Glob`/`Grep`, where the SDK defines a missing `path` as cwd, so the cwd is what gets gated.

`realpath` is still rejected (impure, needs existence fallbacks for Write targets, TOCTOU-racy): **a symlink inside an allowed directory pointing outside it defeats the path gate** — documented limitation, not solved half-way. Both sides resolve against `process.cwd()`, the same base as the S-3 evaluator and the cwd the SDK inherits from the harness process (closes the S-3 parity finding for the current architecture; re-verify if an executor with its own working directory ever lands).

### 3. Command gate: first-token honesty

What a string-level allowlist can truthfully bound is *which program starts*. When enabled: empty/whitespace commands deny; any command containing a shell metacharacter (`; | & $ ` ( ) { } < > \n \r \ !`) denies outright — once those appear we can no longer name the program, so we refuse rather than pretend to parse shell (`\` escape/continuation and `!` history expansion added in review; `*`/`~` deliberately excluded — glob/tilde expansion happens inside the allowed program's argument list and does not change which program starts). *Amended 2026-08-28 (ADR-0034 decision 2, issue #93): true of the ARGUMENTS, false of argv[0]. A glob-shaped allowlist entry (`/bin/s?`, `/bin/*`, `[s]h`) passed the parser and the blocklist as written, matched an argv[0] of the same string exactly, and the executing shell expanded it to `/bin/sh` (executed under bash and zsh). Every character the shell rewrites in a word before exec (`*`, `?`, `[`, the zsh extendedglob `^` and `#`, the quotes `"` and `'` that quote removal strips, `=` for zsh equals expansion and assignment prefixes, and NUL) is now refused in command allowlist entries at parse time and in argv[0] at the gate, through one shared predicate; the security review of ADR-0034 produced `/bin/s"h"` and `=sh` as further members of the class by execution. Arguments keep their allowance.* *Amended 2026-10-11 (issues #159 and #160): the gate now reads the command the way the shell does at both ends of this rule. argv[0] is split on blanks (space, tab) and newline only, the separators bash's parser uses, not on JavaScript's `\s`, which also covers NBSP, U+2028, VT, FF and the other Unicode spaces; before, `git<NBSP>x` was checked as `git` while bash ran the program named `git<NBSP>x`. And only spaces and tabs are trimmed before the metacharacter check: JavaScript's `trim()` also stripped a trailing newline or carriage return, so `git status` followed by a newline and an NBSP passed while bash ran a second program named NBSP (executed under bash and zsh). A newline or carriage return now denies at either end, as this section always said. A program name made of non-blank Unicode whitespace is checked as itself and refused unless an entry names it. The permissions layer's command canonicaliser now shares this word grammar (`src/security/shell-words.ts`; issue #161, ADR-0014 §1's 2026-10-11 amendment).* Otherwise argv[0] is compared exactly against entries: entries containing `/` compare post-`resolve` against path-style invocations only; bare names match bare names only (`git` never matches `/tmp/git`). Layer intersection uses this same identity grammar (review fix: blanket `resolve` had made bare `git` equal `./git`).

**Shell runners and exec wrappers are a hard blocklist, not a warning.** `sh`, `bash`, `zsh`, `dash`, `ksh`, `csh`, `tcsh`, `fish`, `env`, and `xargs` are denied by basename — case-folded on darwin/win32 (*amended 2026-07-08, Week-2 milestone review: `SH -c` resolves the same binary as `sh -c` on APFS/NTFS, and a blocklist documented as unconditional must not be case-dodgeable; the path-shaped allowlist compare and command entry-identity moved from raw `resolve` to `canonicalizePath` in the same pass so all three share the path gate's identity grammar*) — even when an allowlist names them (review escalation: `bash -c '…'` makes argv[0] analysis meaningless by construction, and a warn-only stance was security theater for a bypass class this ADR names itself). *Amended 2026-07-15 (audit finding V10): argv-passthrough wrappers join the same blocklist — they exec their trailing argv as a subprocess exactly like `env`, so an allowlisted `sudo git` runs the real command behind an approved argv[0]. The list groups privilege (`sudo`/`doas`/`su`/`runuser`/`pkexec`), run-and-supervise (`timeout`/`nohup`/`setsid`/`time`), scheduler (`nice`/`ionice`/`taskset`/`chrt`), namespace/root (`chroot`/`unshare`/`nsenter`) and stream/lock (`stdbuf`/`flock`) wrappers; see `EXEC_WRAPPER_BINARIES` for the current set (necessarily non-exhaustive — R-13).* *Amended 09/10/2026 (issue #133): shell builtins that run a program or evaluate a string (`exec`, `eval`, `command`, `builtin`, `source`, `.`) join the blocklist as `SHELL_BUILTIN_COMMANDS`. They have no binary basename, so the runner list could not hold them by construction, and an allowlisted `exec` let `exec /bin/sh` through with no warning. They are denied at the gate and warned at load through the same predicate; `builtin exec ...` and `command exec ...` die on their first token. Like the runners they match by basename, so a real binary with one of these names (`/usr/bin/command` on macOS) is denied even when listed by full path: fail-closed, and named here so it does not read as a bug.* The CLI still surfaces the conflict as a startup warning so the settings author learns why their entry is inert. *Amended 2026-08-28 (ADR-0034 decision 2): "unconditional" held for the basename as WRITTEN, not as executed; a glob-shaped entry whose basename the shell rewrites to a listed shell dodged the list. Closed by refusing the characters the shell rewrites in entries and in argv[0], so the basename the blocklist keys on is the basename that runs, for every rewrite the review could enumerate.*

*Amended 23/12/2026 (issue #189): argv rules. A command that passes the allowlist is split into words and refused when it is one of these (`src/security/sandbox/argv-rules.ts`):*

- *a forced `git push` (`--force`, `-f`, `--force-with-lease`, `+refspec`, `--mirror`), `git reset --hard`, a forced `git branch` delete, or `git clean` that is not plainly a dry run;*
- *a recursive `rm` of the home or working directory or any directory above them, written as a relative path, with `~` or `..`, through a symlink, with a glob or in another letter case, or of a bare glob;*
- *`curl` or `wget` with an option that sends data.*

*When a git global option is unknown, everything after it is judged, so it can cause a refusal but not hide a subcommand. The reason names the rule and a safe alternative. The rules run only when the commands dimension is on, and they beat a permission grant or an approved ask. `sandboxHook` applies them itself, so a hand-written `Sandbox` cannot leave them out; they read one plain command, so one that lets shell operators or variables through hides what follows.*

*This guards against accidents and simple attacks. It is not containment. Examples of what still passes:*

- *git aliases and configuration (`-c alias.x=...`, `-c remote.origin.push=+main`), and git options or subcommands that run a command (`-c core.editor=...`, `git rebase -x`);*
- *other ways to lose work in git: `git push origin :main`, `git push --delete`, `git checkout -f`, `git restore .`, `git stash drop`;*
- *scripts, interpreters, `find -exec`, `npm exec`, or the same tool under another name;*
- *`rm -r` of any other directory (`/etc`), a relative path after the shell changed directory, a glob that matches a symlink, or macOS's second path to the same folder (`/System/Volumes/Data/Users/...`);*
- *`curl -X DELETE`, `curl -K file`, `curl -H @file`, `wget -e post_file=...`, or data placed in the URL.*

**What this cannot stop** (documented non-goals): interpreter escapes (`node -e`, `python -c`) when those binaries are allowed; argv-level execution (`find -exec`, `git -c core.fsmonitor=…`); glob expansion inside an allowed program's arguments; anything an allowed program does internally. The exec-wrapper blocklist is necessarily non-exhaustive — a wrapper nobody has enumerated still passes if it is allowlisted (residual R-13); the allowlist, not the blocklist, is the primary boundary. Real containment is an OS sandbox and out of scope for v1.

### 4. Module shape and composition

`src/security/sandbox/` mirrors its peers: `createSandbox(config)` returns the architecture-reserved API `{ allowPath, allowCommand, pathsEnabled, commandsEnabled }` (plus, since #189, `commandDenial`, optional on the type; pure except that the `rm` rule reads symlinks, the home directory and the working directory; entries canonicalised once at construction); `sandboxHook(sandbox)` is a pre-tool handler throwing its own `SandboxViolation` (not hooks' `HookDenial` — same peer-leaf rationale as ADR-0014 §7); unknown tools pass through, since the permissions layer governs them. The composition root registers `sandboxHook` **after** `permissionHook`: the deny outcome is order-independent (runtime denies on first throw), but rule-attributed permission reasons are more actionable, so permissions get first say and the sandbox is the backstop.

### 5. Shared settings loader (`src/internal/settings.ts`)

The read → ENOENT-is-empty → JSON-parse-fail-loud → path-prefixed-rethrow mechanics moved from `permissions/settings.ts` to the shared internal leaf (`loadJsonSettings<T>`), closing the S-3 architecture finding before a third module copies it. Policy (what keys mean) stays in each module's parser; permissions' public `loadSettingsFile` signature is unchanged and its tests pass unmodified — behavioural proof of the hoist. The CLI reads each settings file **once** and feeds the parsed doc to both key-parsers; malformed anything → exit 2 before any tool runs. *Amended 2026-08-28 (ADR-0034 decisions 3 to 5, issue #94): the read itself is now the hostile-file envelope the red-team baseline loader already had, hoisted to `src/internal/guarded-read.ts` on this third consumer: leaf and parent symlinks refused, single-descriptor `O_NOFOLLOW` read, a 1,000,000-byte cap, and a parse error that names the file and nothing from inside it. `composeSecurity` defaults to that reader; the injectable `readFile` is a test seam.*

## Consequences

### Positive

- Negative guarantees are real and tested end-to-end: a blocked path and a blocked command are denied at the pre-tool gate and never execute (integration test in `session.test.ts`).
- Honest scope: the ADR's "cannot stop" list means nobody mistakes this for OS isolation.
- Project settings can never widen the sandbox (intersection), consistent with S-3's trust model.
- One settings read per file; no third copy of loader mechanics.

### Negative / accepted

- Symlink escapes defeat the path gate (lexical resolve only).
- The command gate is defeated by allowlisting an interpreter or shell — mitigated by the startup warning, accepted otherwise.
- Metacharacter rejection is blunt: `git commit -m "a & b"` is denied when command sandboxing is on. Accepted — precision would require a shell parser, and false denies fail closed.
- Sandbox off by default (no settings → no gate), consistent with ADR-0014 §3's posture; hardening is a few settings lines.

## Alternatives considered

- **`realpath`-based canonicalisation** — closes symlink escapes but impure, needs existence fallbacks for Write targets, and still TOCTOU-racy. Rejected; documented instead.
- **Shell parsing for command rules** (quote-aware tokenisation, subcommand allowlists) — a parser is an attack surface and still can't see inside allowed programs. Rejected for the metachar-reject + argv[0] grammar. *Amended 23/12/2026 (issue #189): the argv rules do split words, but only of a command that grammar has already passed, and only to refuse more.*
- **Concatenation or max-severity layer merge** — both widen allowlists across layers. Rejected for intersection.
- **Folding the sandbox into the permissions evaluator** — one module, but conflates rule-based decisions with allowlist gating and bloats ADR-0014's grammar. Rejected; separate peer module matching the reserved architecture.

## Revisit if

- WebFetch/WebSearch need gating: add a URL/domain allowlist dimension (network egress is currently ungated by design — the path/command dimensions cannot honestly claim it).

- A tool executor or OS-level sandbox (seatbelt/bubblewrap/container) lands: re-anchor path bases to the executor's working directory and consider promoting the gate to real isolation.
- Symlink escapes become a live concern: add an optional `realpath` mode with documented TOCTOU caveats.
  **Partly answered 29/10/2026 (issue #188, ADR-0042):** a built-in guard, registered before this gate, compares real paths (with the TOCTOU caveat) for the harness's own state only: both `.harness` directories, the run's skills root and the telemetry database. The paths gate itself stays lexical.
- Users hit the metacharacter false-deny wall: consider quote-aware tokenisation with an explicit threat-model review.
    *Observed 2026-12-24, in the first run on a real task: with `node` allowed, the agent's Bash calls were refused
    with the bare reason `not in allowlist`, and it finished without running the tests. The rule is unchanged. The
    reason now says that shell operators are refused and that one plain command can run.*
- A third settings consumer appears: `loadJsonSettings` may grow layer-discovery (`user`/`project` path resolution) too. *Fired 2026-08-28 in a different shape: the third consumer was of the symlink GUARD, not of the loader, and what grew was the read envelope (ADR-0034 decision 4). Layer discovery still lives in `composeSecurity`.*
