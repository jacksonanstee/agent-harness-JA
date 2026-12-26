import { basename, sep } from 'node:path';

import {
  CASE_INSENSITIVE_PLATFORM,
  canonicalizePath,
  TOOL_TARGET_FIELDS,
} from '../../internal/tool-targets.js';
import type { PreToolLike } from '../pre-tool-like.js';
import { firstShellWord, trimBlanks } from '../shell-words.js';
import { argvDenial } from './argv-rules.js';
import type { Sandbox, SandboxAllowlist, SandboxConfig } from './types.js';

/**
 * Thrown by sandboxHook to deny a tool call. Own class, NOT the hook
 * runtime's HookDenial — security and hooks are import-free peers, and the
 * runtime denies on ANY pre-tool throw with `message` as the reason (same
 * rationale as permissions' PermissionDenied, ADR-0014 §7).
 */
export class SandboxViolation extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxViolation';
  }
}

/**
 * Shell metacharacters that end first-token analysis: any of these in a
 * sandboxed command means we can no longer claim to know which program
 * starts, so the command is denied outright (ADR-0015 §3). `\` (escape /
 * line continuation) and `!` (history expansion) are included since the
 * review round. Glob characters and `~` are deliberately NOT in this list:
 * in the ARGUMENTS, expansion happens inside the allowed program's argv and
 * does not change which program starts (documented non-goal). In argv[0] a
 * glob, a quote or an `=` DOES change which program starts, which is
 * `hasShellRewriteCharacter`'s job below (ADR-0034 decision 2, amending
 * ADR-0015 §3).
 */
const SHELL_METACHARACTERS = [
  ';', '|', '&', '$', '`', '(', ')', '{', '}', '<', '>', '\n', '\r', '\\', '!',
];

function hasShellOperator(command: string): boolean {
  return SHELL_METACHARACTERS.some((ch) => command.includes(ch));
}

/** The model reads this: the bare reason did not say why, so it spent calls guessing. */
const SHELL_OPERATOR_DENIAL =
  'not in allowlist: shell operators, variables and line breaks are refused. ' +
  'Only one plain command that starts with an allowlisted program can run, without cd, pipes or redirects';

/**
 * The glob characters bash and zsh both expand without any option set. The
 * PATH dimension (issue #107) uses only this subset: path entries are never
 * handed to a shell, they are prefix-matched literally (ADR-0015 §2), so the
 * quote, `=` and NUL members of the rewrite set mean nothing there, and `^`
 * and `#` are glob operators only under zsh `extendedglob`, which no shell
 * ever sees for a path entry; both are ordinary characters in a directory name.
 * `*`, `?` and `[` are the ones an operator reaches for expecting a pattern
 * (`/x/*`), and the ones that make the entry a literal name that, unless
 * a directory really has that name, nothing sits under. Defined first and spread into SHELL_REWRITE_CHARACTERS so the
 * command-side set contains it by construction and cannot drift (ADR-0034
 * decision 2).
 */
export const GLOB_CHARACTERS: readonly string[] = ['*', '?', '['];

export function hasGlobCharacter(word: string): boolean {
  return GLOB_CHARACTERS.some((ch) => word.includes(ch));
}

/**
 * Characters the executing shell rewrites in a word before exec, or that
 * make the word not a program name at all. In argv[0] any of them means the
 * string names one program and another starts: glob (`*`, `?`, `[`; bash
 * and zsh), the zsh extendedglob operators `^` and `#` (under `setopt
 * extendedglob`), quote removal (`"`, `'`: `/bin/s"h"` IS `/bin/sh` to bash
 * and zsh), equals expansion (`=sh` is `/bin/sh` to zsh) and assignment
 * prefixes (`FOO=bar sh` runs sh behind an argv[0] the gate compared), and
 * NUL (bash drops the byte from a command read on stdin; zsh cuts the word
 * there; either way a different program starts). One predicate for the parser's entry refusal and the gate's argv[0]
 * refusal, the `isBlockedFirstToken` pattern, so they cannot drift (issue
 * #93; ADR-0034 decision 2, widened from three glob characters by the
 * security review of that change, which produced the quote and equals
 * counterexamples by execution). `~` is excluded: tilde expansion rewrites a
 * prefix, never the basename the blocklist keys on. Arguments are untouched:
 * `git commit -m "x"` and `git add *` expand inside the allowed program.
 */
export const SHELL_REWRITE_CHARACTERS: readonly string[] = [
  ...GLOB_CHARACTERS,
  '^', '#', '"', "'", '=', '\0',
];

export function hasShellRewriteCharacter(word: string): boolean {
  return SHELL_REWRITE_CHARACTERS.some((ch) => word.includes(ch));
}

/**
 * The refused set as operator-readable text, derived from the same array the
 * predicate tests so a rejection message cannot name fewer characters than
 * the predicate refuses (issue #132). NUL is spelled out: it has no glyph.
 */
export function describeShellRewriteCharacters(): string {
  return SHELL_REWRITE_CHARACTERS.map((ch) => (ch === '\0' ? 'NUL' : ch)).join(' ');
}

/**
 * Binaries that defeat first-token enforcement by construction: allowing a
 * shell or a run-anything wrapper makes argv[0] analysis meaningless, so
 * these are DENIED even when an allowlist names them (review escalation —
 * the previous warn-only stance was security theater for a bypass class the
 * ADR itself names). Compared by POSIX basename, so `/bin/sh` is caught too
 * (Windows-style `\` paths are already denied by the metacharacter check).
 * Scope: shells and generic exec wrappers only — language interpreters
 * (`node -e`, `python -c`) remain a documented, admin-gated non-goal
 * (ADR-0015 §3), NOT covered here.
 */
export const SHELL_RUNNER_BINARIES: readonly string[] = [
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'csh', 'fish', 'env', 'xargs',
];

/**
 * argv-passthrough wrappers: they exec their trailing argv as a subprocess
 * exactly like `env`, so an allowlisted `sudo`/`timeout`/etc. lets the real
 * program run behind an argv[0] the gate approves of (2026-07-14 audit V10).
 * Blocked on the same terms as the shell runners. A blocklist is inherently
 * non-exhaustive — the allowlist is the primary boundary and this is
 * defence-in-depth over it (residual R-13). Grouped by family so a sibling of
 * a listed wrapper is not accidentally omitted; add newly-learned wrappers to
 * the matching group.
 */
export const EXEC_WRAPPER_BINARIES: readonly string[] = [
  'sudo', 'doas', 'su', 'runuser', 'pkexec', // privilege / user switch
  'timeout', 'nohup', 'setsid', 'time', // run-and-supervise
  'nice', 'ionice', 'taskset', 'chrt', // scheduler wrappers
  'chroot', 'unshare', 'nsenter', // namespace / root change
  'stdbuf', 'flock', // stream / lock wrappers
];

/**
 * Shell builtins that run a program or evaluate a string: `exec /bin/sh`,
 * `eval`, `command exec ...`, `builtin exec ...`, `source` and `.` defeat
 * first-token enforcement exactly as a shell does, but they have no binary
 * basename for the runner list to key on, so they get their own set (issue
 * #133). Blocked on the same terms: denied at the gate and warned at load.
 * `builtin` and `command` are themselves listed, so a chain such as
 * `builtin exec x` dies on its first token. Residual R-13 still applies to
 * builtins nobody has enumerated.
 */
export const SHELL_BUILTIN_COMMANDS: readonly string[] = [
  'exec', 'eval', 'command', 'builtin', 'source', '.',
];

// Every basename that ends the allowlist's authority over argv[0]. Typed
// ReadonlySet via `as` (a safe upcast) rather than a `: ReadonlySet` annotation
// purely so the identifier does not trip a keyword-anchored secret scanner on
// the `<name>: <type>` shape; the upcast still enforces no-mutation at compile time.
const BLOCKED_FIRST_TOKENS = new Set<string>([
  ...SHELL_RUNNER_BINARIES,
  ...EXEC_WRAPPER_BINARIES,
  ...SHELL_BUILTIN_COMMANDS,
]) as ReadonlySet<string>;

/**
 * The basename identity used to test the blocklist: first shell word,
 * POSIX basename, case-folded on case-insensitive platforms — the same
 * normalization `allowCommand` applies to argv[0]. Accepts a full command or a
 * bare allowlist entry so enforcement and the CLI's startup warning check
 * exactly the same thing (no drift).
 */
export function isBlockedFirstToken(commandOrEntry: string): boolean {
  const argv0 = firstShellWord(commandOrEntry);
  const name = CASE_INSENSITIVE_PLATFORM ? basename(argv0).toLowerCase() : basename(argv0);
  return BLOCKED_FIRST_TOKENS.has(name);
}

/** Boundary-safe prefix check: /allowed matches /allowed/x but never /allowed-extra. */
function isUnder(target: string, base: string): boolean {
  return target === base || target.startsWith(base + sep);
}

/** Path-shaped entries (contain a separator) and bare names have distinct identity grammars. */
function isPathShaped(entry: string): boolean {
  return entry.includes('/') || entry.includes(sep);
}

/**
 * Pure gate over a sandbox config. Allow entries are canonicalised once at
 * construction (lexical resolve + case folding on case-insensitive
 * platforms — ADR-0015 §2; symlink escapes remain documented, not solved).
 * A dimension whose key is absent is disabled and allows everything — its
 * gate is `permissions`' job; a PRESENT dimension with an empty allow list
 * denies everything (fail closed).
 */
export function createSandbox(config: SandboxConfig = {}): Sandbox {
  const pathBases = config.paths?.allow.map((entry) => canonicalizePath(entry));
  const commandEntries = config.commands?.allow;

  /** Which program starts, and is it allowlisted (ADR-0015 section 3). */
  function allowProgram(cmd: string, entries: readonly string[]): boolean {
    if (typeof cmd !== 'string') return false;
    // Only blanks are trimmed. JS trim() also strips a trailing newline or
    // CR, which hid a second command from the metacharacter check
    // (`git status\n<NBSP>` ran a program named NBSP; issue #160).
    const trimmed = trimBlanks(cmd);
    if (trimmed === '') return false;
    if (hasShellOperator(trimmed)) return false;
    const argv0 = firstShellWord(trimmed);
    // A rewrite character in argv[0] means the string names one program
    // and the shell starts another; refused before the allowlist is
    // consulted, so an entry that matches it exactly cannot rescue it
    // (ADR-0034 decision 2).
    if (hasShellRewriteCharacter(argv0)) return false;
    // Static blocklist beats the allowlist: shells and run-anything
    // wrappers defeat first-token analysis no matter what settings say.
    // Case-folded on case-insensitive platforms — `SH -c` resolves the same
    // binary as `sh -c` on APFS/NTFS, and a blocklist documented as
    // unconditional must not be dodgeable by case (the F-1 bypass class one
    // gate over; Week-2 milestone review follow-up).
    if (isBlockedFirstToken(argv0)) return false;
    // Bare names fold like the blocklist: PATH lookup resolves `GIT` and
    // `git` to the same binary on case-insensitive platforms.
    const argv0Name = CASE_INSENSITIVE_PLATFORM ? argv0.toLowerCase() : argv0;
    return entries.some((entry) =>
      isPathShaped(entry)
        ? isPathShaped(argv0) && canonicalizePath(entry) === canonicalizePath(argv0)
        : (CASE_INSENSITIVE_PLATFORM ? entry.toLowerCase() : entry) === argv0Name,
    );
  }

  function commandDenial(cmd: string): string | undefined {
    if (commandEntries === undefined) return undefined;
    if (!allowProgram(cmd, commandEntries)) {
      return typeof cmd === 'string' && hasShellOperator(trimBlanks(cmd)) ? SHELL_OPERATOR_DENIAL : 'not in allowlist';
    }
    // Only for a command that passed: the words are then readable without a shell parser (#189).
    return argvDenial(cmd);
  }

  return {
    pathsEnabled: pathBases !== undefined,
    commandsEnabled: commandEntries !== undefined,

    allowPath(path: string): boolean {
      if (pathBases === undefined) return true;
      if (typeof path !== 'string' || path === '') return false;
      const target = canonicalizePath(path);
      return pathBases.some((base) => isUnder(target, base));
    },

    commandDenial,
    allowCommand: (cmd) => commandDenial(cmd) === undefined,
  };
}

/**
 * Entry identity for intersection MUST match allowCommand/allowPath's own
 * grammar (review finding: blanket resolve() turned bare command names into
 * cwd-anchored paths, so `git` and `./git` wrongly intersected).
 */
function entryKey(entry: string, kind: 'path' | 'command'): string {
  if (kind === 'path') return canonicalizePath(entry);
  if (isPathShaped(entry)) return `p:${canonicalizePath(entry)}`;
  return `b:${CASE_INSENSITIVE_PLATFORM ? entry.toLowerCase() : entry}`;
}

function intersectDimension(
  user: SandboxAllowlist | undefined,
  project: SandboxAllowlist | undefined,
  kind: 'path' | 'command',
): SandboxAllowlist | undefined {
  if (user === undefined) return project;
  if (project === undefined) return user;
  // Both layers define the dimension: an entry survives only if BOTH allow it.
  const projectKeys = new Set(project.allow.map((entry) => entryKey(entry, kind)));
  return { allow: user.allow.filter((entry) => projectKeys.has(entryKey(entry, kind))) };
}

/**
 * Allowlists merge by INTERSECTION, the allowlist analogue of permissions'
 * sticky deny: concatenation would let a cloned repo's settings file widen
 * the sandbox to `/`. When only one layer defines a dimension, that layer
 * applies alone — a restriction the other layer never opted into, never a
 * widening; when both do, an entry must appear in both (ADR-0015 §1).
 */
export function mergeSandboxLayers(user: SandboxConfig, project: SandboxConfig): SandboxConfig {
  const paths = intersectDimension(user.paths, project.paths, 'path');
  const commands = intersectDimension(user.commands, project.commands, 'command');
  return {
    ...(paths === undefined ? {} : { paths }),
    ...(commands === undefined ? {} : { commands }),
  };
}

/**
 * Pre-tool hook enforcing the sandbox over every path/command-taking tool in
 * the shared TOOL_TARGET_FIELDS table. Unknown tools pass through (the
 * permissions layer governs them). A gated tool with a missing or non-string
 * target field is DENIED — fail closed, never guess — EXCEPT where the SDK
 * defines "missing" as cwd (Glob/Grep), in which case the cwd is what gets
 * gated (ADR-0015 §2).
 */
export function sandboxHook(sandbox: Sandbox): (payload: PreToolLike) => Promise<void> {
  return (payload) => {
    const gate = TOOL_TARGET_FIELDS[payload.tool];
    if (gate === undefined) return Promise.resolve();
    const enabled = gate.kind === 'path' ? sandbox.pathsEnabled : sandbox.commandsEnabled;
    if (!enabled) return Promise.resolve();

    const args = payload.args;
    const raw =
      typeof args === 'object' && args !== null
        ? (args as Record<string, unknown>)[gate.field]
        : undefined;
    const value =
      raw === undefined && gate.missingMeansCwd === true ? process.cwd() : raw;
    if (typeof value !== 'string') {
      // Absent and present-but-wrong-type get different reasons. A missing
      // OPTIONAL field is a legitimate mode with no filesystem/command target
      // the sandbox can gate (a Workflow inline script, an EnterWorktree by
      // name, a Projects search), not a malformed call, so
      // "requires a string" would misdiagnose it (ADR-0033). These reasons
      // persist to telemetry and the memory denied[] list, so they get the same
      // care as any deny reason (ADR-0031).
      const reason =
        raw === undefined
          ? `sandbox: ${payload.tool} has no ${gate.field}; this mode has no ${gate.kind} target the sandbox can gate under the enabled dimension, so it is denied (ADR-0033)`
          : `sandbox: ${payload.tool} ${gate.field} is not a string; refusing to guess`;
      return Promise.reject(new SandboxViolation(reason));
    }
    // The argv rules are applied here too, so a hand-written Sandbox cannot leave them out (#189).
    const denial =
      gate.kind === 'command'
        ? (sandbox.commandDenial?.(value) ?? (sandbox.allowCommand(value) ? argvDenial(value) : 'not in allowlist'))
        : sandbox.allowPath(value) ? undefined : 'not in allowlist';
    if (denial !== undefined) {
      return Promise.reject(new SandboxViolation(`sandbox: ${payload.tool} ${gate.field} ${denial}`));
    }
    return Promise.resolve();
  };
}
