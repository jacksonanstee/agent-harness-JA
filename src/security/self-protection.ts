// Issue #188 (ADR-0042): a built-in, non-configurable deny on agent writes to
// the harness's own state, so a model cannot change the policy, budget,
// telemetry or skills that govern this run or the next. No settings key reads
// or removes it; `registerSecurityHooks` registers it first.
//
// Protected (the maintainer's ruling 29/10/2026): both `.harness` directories whole
// (`~/.harness/`, `<cwd>/.harness/`), the run's skills root, and the `--db`
// file with its SQLite sidecars when it lies outside them. Since issue #254
// (amended 13/11/2026) also `<cwd>/.claude/scheduled_tasks.json`: the bundled
// CLI sends a due job in that file to the model as a user turn, so an agent
// that could write it could prompt a later Claude Code session started in the
// same directory. The harness turns scheduled tasks off in its own children
// (`src/internal/child-env.ts`); the deny is for every other session.
// Since the review of that change (13/11/2026) two more rules. A protected
// FILE outside the protected directories is also refused by NAME, wherever
// the path points: a file root had no bare-word coverage, so
// `cd .claude && echo {} > scheduled_tasks.json` passed. And the CLI's
// `projects` directory, which holds each project's auto-memory, is protected
// whole under the user's `.claude` and under `CLAUDE_CONFIG_DIR`: the CLI
// delivers a project's memory index to the model at the start of a session and
// let the agent write it with no grant (OBSERVED, loopback mock, CLI 2.1.312).
// The CLI's per-agent memory directories are protected the same way (round 3:
// an ungranted Write succeeded in each): `agent-memory` under the config
// directory and under `<cwd>/.claude`, and `<cwd>/.claude/agent-memory-local`.
//
// Since issue #270 also what else the CLI loads: the `skills`, `commands`,
// `agents` and `workflows` folders whole, and each `.mcp.json` of the project, by path only.
//
// Since 23/12/2026 also code that somebody else would run later: git hooks and
// configuration (`git-protection.ts`), and the harness's own installed code
// (`own-code.ts`).
//
// What these rules cost, on purpose (false positives accepted by the owner):
// - Bash refuses READS too, as D4 always has: `cat scheduled_tasks.json`,
//   `ls` or `jq` over `~/.claude/projects`, and a repository's own
//   `projects/<x>/memory/` or `agent-memory/` folder named in a command. The
//   Read, Grep and Glob tools are not affected.
// - A file named like a `--db` that lies outside `.harness`, or like one of
//   its sidecars, is refused under every folder, by the writer tools and Bash.
// - The name rule sees a name that is written out. A glob, a variable or a
//   script that builds the name gets past it, as it gets past the rest of the
//   Bash half (R-23).
//
// Unlike the paths gate (ADR-0015 §2, lexical only) this guard ALSO resolves
// real paths, walking the RAW components as the kernel does: each symlink is
// followed (a dangling one too) BEFORE a later `..` is applied, so an alias
// set up before the call is caught. It cannot close a link created between
// the check and the write, nor a hard link: TOCTOU and inode aliasing are the
// documented limits (R-23). The Bash check expands `HOME` and `~`
// spellings, splits the command into shell-style words and runs every
// candidate path (a word with a `/`, its pieces, and a bare argument,
// quoted or not) through the same real-path test, plus any absolute mention; it is
// defence in depth, bypassable by a path built at run time.
import { lstatSync, readlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';

import { SCHEDULED_TASKS_FILE } from '../internal/child-env.js';
import { CASE_INSENSITIVE_PLATFORM, canonicalizePath, TOOL_TARGET_FIELDS } from '../internal/tool-targets.js';
import { managedSettingsDir } from './agent-definitions.js';
import { changesGit, GIT_DIR, GIT_RUNS, gitRoots, IN_GIT_DIR, name, SHELLS } from './git-protection.js';
import { LOADED_DIRS, loadedRoots } from './loaded-roots.js';
import { ownCodeDirs } from './own-code.js';
import type { PreToolLike } from './pre-tool-like.js';
import { ALL_SETTING_SOURCES, managedDropInDir, settingsEnvFiles } from './settings-env.js';
import { shellCommands, UnreadableCommand } from './shell-commands.js';

/** The one reason the model reads. Fixed text: it never echoes a path (ADR-0031). */
export const SELF_PROTECTION_REASON =
  "self-protection: the agent may not change the harness's own settings, telemetry or skills, " +
  "or the bundled CLI's settings, skills, commands, agents, workflows and .mcp.json, or its scheduled-tasks and memory files, which are refused by name under any folder, or git hooks and git configuration, or the harness's own installed code; " +
  'edit the file yourself if the change is intended (ADR-0042)';

export class SelfProtectionViolation extends Error {
  constructor() {
    super(SELF_PROTECTION_REASON);
    this.name = 'SelfProtectionViolation';
  }
}

/** SQLite's sidecars for a WAL database (the telemetry store sets journal_mode = WAL). */
const DB_SIDECARS = ['', '-wal', '-shm', '-journal'] as const;
/**
 * Symlink hops followed in TOTAL per path before giving up, as Linux counts
 * them (40; macOS's own limit is 32). A per-nesting limit is not enough: a doubling link tree
 * (`Ln -> L(n-1)/L(n-1)`) is exponential in total hops (docs parity H1).
 */
const MAX_LINK_HOPS = 40;

export interface ProtectedRoot {
  /** 'dir' protects the path and everything under it; 'file' only the path itself, and 'git-file', a worktree's `.git`, the same but not from every Bash command that names it. */
  readonly kind: 'dir' | 'file' | 'git-file';
  /** Canonical forms: as written, and by real path when that differs. */
  readonly forms: readonly string[];
}

export interface ProtectedRoots {
  readonly roots: readonly ProtectedRoot[];
  /**
   * Folded last components of the protected FILES that lie outside every
   * protected directory: a path with one of these names is refused wherever it
   * points. A file inside a protected directory is covered by the directory.
   */
  readonly fileNames: ReadonlySet<string>;
  /** The user directory as given, for expanding `~` and `$HOME`. */
  readonly home: string;
  /** The base a relative target or command word resolves against. */
  readonly cwd: string;
}

export interface ProtectedRootsInput {
  userDir: string;
  /**
   * The working directory the SDK child inherits: relative targets and
   * relative command words resolve against it, never `process.cwd()`.
   */
  projectDir: string;
  /** The skills root or roots to protect, resolved against `projectDir`; null when there is none. */
  skillsDir: string | readonly string[] | null;
  /** The telemetry DB path; `:memory:` or null protects nothing extra. */
  dbPath: string | null;
  /**
   * The `CLAUDE_CONFIG_DIR` the bundled CLI child receives, as written, or
   * undefined when it gets none. REQUIRED, and never read from the environment
   * here: the caller passes the value the child is handed (`childConfigDir`,
   * `src/internal/child-env.ts`), so the guard and the CLI cannot disagree.
   * An empty string counts as unset. A relative value, and one that starts
   * with `~`, resolve against the working directory, as the CLI resolves them
   * (the tilde is OBSERVED; see `childConfigDir`). Anything that is not a
   * string or undefined throws a TypeError. `<userDir>/.claude` is protected
   * whatever this says.
   */
  claudeConfigDir: string | undefined;
  /**
   * The directory of the CLI's managed settings. Default: the platform's own
   * (`managedSettingsDir`). A seam for tests.
   */
  managedDir?: string;
  /** The harness's package folder. Default: the one the running module is in. A seam for tests. */
  installDir?: string;
}

/** The directory under the CLI's config directory that holds each project's auto-memory (and its transcripts). */
const CLI_PROJECTS_DIR = 'projects';
/**
 * The CLI's per-agent memory directories (2.1.312, READ for the names and the
 * three scopes; an ungranted Write to each was OBSERVED): the user scope is
 * `agent-memory` under the config directory, the project scope
 * `<cwd>/.claude/agent-memory`, the local scope `<cwd>/.claude/agent-memory-local`.
 */
const AGENT_MEMORY_DIR = 'agent-memory';
const AGENT_MEMORY_LOCAL_DIR = 'agent-memory-local';
/**
 * A relative path word that names a CLI settings file under a `.claude`
 * directory, for a command that changed directory first. A bare
 * `settings.json` after `cd .claude` is NOT matched: that name is too common
 * to refuse wherever it points (R-23's limit, a path built at run time).
 */
const SETTINGS_WALK = /(?:^|\/)\.claude\/(?:settings(?:\.local)?|cowork_settings)\.json$/u;
/**
 * Last components that are refused wherever they point, because nothing but
 * the CLI uses them: its global config file under each name suffix, its
 * managed settings file, and the two settings names of its own. Since issue
 * #264 (owner ruling 8 of 23/11/2026) also `.config.json`, the global config
 * file's legacy name, which before was refused only at the path the CLI
 * reads it from. That name is not the CLI's alone, so a project with a
 * `.config.json` of its own cannot have the agent write it.
 */
const CLI_ONLY_SETTINGS_NAME = /^(?:\.claude(?:-[a-z]+-oauth)?\.json|\.config\.json|managed-settings\.json|settings\.local\.json|cowork_settings\.json)$/u;
/** A path word that walks into a per-agent memory directory, for a command that changed directory first. */
const AGENT_MEMORY_WALK = /(?:^|\/)agent-memory(?:-local)?(?:\/|$)/u;
/**
 * A relative path that walks into a project's auto-memory from the config
 * directory (`projects/<slug>/memory`), for a command that changed directory
 * first. Matched on a path word only, so it costs a project that has its own
 * `projects/<name>/memory` folder a refusal in Bash; the writer tools are not
 * affected, because their targets are resolved.
 */
const MEMORY_WALK = /(?:^|\/)projects\/[^/]+\/memory(?:\/|$)/u;

function fold(text: string): string {
  const nfc = text.normalize('NFC');
  return CASE_INSENSITIVE_PLATFORM ? nfc.toLowerCase() : nfc;
}

/** Joins without normalising, so a `..` survives to the component walk. */
function rawAbsolute(path: string, cwd: string): string {
  return isAbsolute(path) ? path : `${cwd}${sep}${path}`;
}

/**
 * The real path of `path` as the kernel would resolve it: components are
 * taken left to right, each existing symlink is followed (a dangling link's
 * target too), and `..` is applied to the RESOLVED prefix. A component that
 * does not exist is kept as written, and so is what follows it, unread. Null when the shared hop budget runs out
 * or a link vanishes while it is read.
 */
function realResolve(path: string, budget: { hops: number } = { hops: MAX_LINK_HOPS }): string | null {
  const { root } = parse(path);
  let current = root;
  const missing: string[] = [];
  for (const part of path.slice(root.length).split(sep)) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (missing.pop() === undefined) current = dirname(current);
      continue;
    }
    if (missing.length > 0) {
      missing.push(part);
      continue;
    }
    const next = join(current, part);
    let isLink: boolean;
    try {
      isLink = lstatSync(next).isSymbolicLink();
    } catch {
      missing.push(part); // or unreadable: then nothing under it can be read either
      continue;
    }
    if (!isLink) {
      current = next;
      continue;
    }
    if (budget.hops <= 0) return null;
    budget.hops -= 1;
    let target: string;
    try {
      target = readlinkSync(next);
    } catch {
      return null; // the link changed under us: unresolvable, never "allow"
    }
    const resolved = realResolve(isAbsolute(target) ? target : `${current}${sep}${target}`, budget);
    if (resolved === null) return null;
    current = resolved;
  }
  return missing.length === 0 ? current : join(current, missing.join(sep));
}

/**
 * Canonical forms of an ABSOLUTE path: as written (lexically resolved) and by
 * real path. `resolved` is false when the real path could not be followed
 * (hop limit, a link that vanished), which a TARGET treats as protected.
 */
export function pathForms(absolute: string): { forms: string[]; resolved: boolean } {
  const lexical = canonicalizePath(absolute);
  const real = realResolve(absolute);
  if (real === null) return { forms: [lexical], resolved: false };
  const realForm = canonicalizePath(real);
  return { forms: realForm === lexical ? [lexical] : [lexical, realForm], resolved: true };
}

function under(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/** Builds the protected set once per session, before any tool call. */
export function buildProtectedRoots(input: ProtectedRootsInput): ProtectedRoots {
  const cwd = resolve(input.projectDir);
  const configured: unknown = input.claudeConfigDir;
  if (configured !== undefined && typeof configured !== 'string') {
    throw new TypeError('ProtectedRootsInput.claudeConfigDir must be a string or undefined');
  }
  // The CLI's config directories: the default under the user directory, always, and the one the child is handed.
  const configDirs = [join(input.userDir, '.claude')];
  if (configured !== undefined && configured !== '') configDirs.push(resolve(cwd, configured));
  const dirs = [
    join(input.userDir, '.harness'),
    join(cwd, '.harness'),
    ...configDirs.flatMap((dir) => [join(dir, CLI_PROJECTS_DIR), join(dir, AGENT_MEMORY_DIR)]),
    join(cwd, '.claude', AGENT_MEMORY_DIR),
    join(cwd, '.claude', AGENT_MEMORY_LOCAL_DIR),
  ];
  const skillsDirs = typeof input.skillsDir === 'string' ? [input.skillsDir] : (input.skillsDir ?? []);
  dirs.push(...skillsDirs.map((dir) => resolve(cwd, dir)));
  // #254: the one file, not `.claude` whole (settings and agents there are the scans' business).
  const files: string[] = [join(cwd, '.claude', SCHEDULED_TASKS_FILE)];
  if (input.dbPath !== null && input.dbPath !== ':memory:' && input.dbPath !== '') {
    const db = resolve(cwd, input.dbPath);
    for (const suffix of DB_SIDECARS) files.push(db + suffix);
  }
  // #251 (owner ruling 13/11/2026): every settings file the settings-env scan would read, for EVERY
  // source, and the managed drop-in directory. The CLI re-read a settings file the agent wrote during
  // the run and ran the command hook in it (OBSERVED; the runs are named at `settingsEnvFiles`). The
  // list is the scan's own, so what is scanned and what is protected cannot drift.
  const managedDir = input.managedDir ?? managedSettingsDir(process.platform);
  dirs.push(managedDropInDir(managedDir));
  const places = {
    cwd,
    homeDir: input.userDir,
    env: { CLAUDE_CONFIG_DIR: configured === undefined || configured === '' ? undefined : resolve(cwd, configured) },
    managedDir,
  };
  const settingsFiles = settingsEnvFiles({ settingSources: ALL_SETTING_SOURCES, ...places }).map((file) => file.path);
  // Not in the scan's list when CLAUDE_CONFIG_DIR moves the child's own: the operator's other sessions load this one.
  settingsFiles.push(join(input.userDir, '.claude', 'settings.json'));
  // #270: the same for the skills, commands, agents, workflows and .mcp.json the session compares during a run. The default
  // config directory's folders are protected too when CLAUDE_CONFIG_DIR moves them: the operator's other sessions load them.
  dirs.push(...configDirs.flatMap((dir) => LOADED_DIRS.map((name) => join(dir, name))));
  for (const { path } of loadedRoots(places)) (path.endsWith('.mcp.json') ? settingsFiles : dirs).push(path);
  const git = gitRoots(cwd, resolve(input.userDir));
  dirs.push(...git.dirs, ...ownCodeDirs(input.installDir));
  settingsFiles.push(...git.files);
  const root = (kind: ProtectedRoot['kind'], path: string): ProtectedRoot => ({ kind, forms: pathForms(resolve(path)).forms });
  const dirRoots = dirs.map((d) => root('dir', d));
  const fileRoots = files.map((f) => root('file', f));
  // Protected by path only: `settings.json` is too common a name to refuse wherever it points.
  const settingsRoots = settingsFiles.map((f) => root(GIT_DIR.test(f) ? 'git-file' : 'file', f));
  const insideADir = (file: ProtectedRoot): boolean =>
    file.forms.some((form) => dirRoots.some((dir) => dir.forms.some((d) => under(form, d))));
  return {
    roots: [...dirRoots, ...fileRoots, ...settingsRoots],
    fileNames: new Set(fileRoots.filter((file) => !insideADir(file)).flatMap((file) => file.forms.map(lastComponent))),
    home: resolve(input.userDir),
    cwd,
  };
}

/** The last component of a path, folded for comparison on every platform (a name match over-refuses by design). */
function lastComponent(path: string): string {
  let end = path.length; // not a pattern: `[/\\]+$` starts again at every slash of a long run
  while (/[/\\]/u.test(path[end - 1] ?? '')) end -= 1;
  const trimmed = path.slice(0, end);
  return trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1).normalize('NFC').toLowerCase();
}

/** True when the path's last component is the name of a protected file (see `ProtectedRoots.fileNames`). */
function namesProtectedFile(path: string, roots: ProtectedRoots): boolean {
  const name = lastComponent(path);
  return roots.fileNames.has(name) || CLI_ONLY_SETTINGS_NAME.test(name);
}

function expandTilde(path: string, home: string): string {
  return path === '~' || path.startsWith('~/') ? home + path.slice(1) : path;
}

/** The forms of a target or command word, relative to the working directory. */
function targetForms(path: string, roots: ProtectedRoots): ReturnType<typeof pathForms> {
  return pathForms(rawAbsolute(expandTilde(path, roots.home), roots.cwd));
}

function isProtected(target: ReturnType<typeof pathForms>, gitPart: { test(path: string): boolean }, roots: readonly ProtectedRoot[]): boolean {
  if (!target.resolved || target.forms.some((form) => gitPart.test(form))) return true;
  return roots.some((root) =>
    root.forms.some((form) => target.forms.some((c) => (root.kind === 'dir' ? under(c, form) : c === form))),
  );
}

/**
 * Stand-ins for the user and the working directory while a command is split,
 * so a space or an apostrophe in their names splits nothing. A NUL cannot be
 * in a file name, and any in the command are dropped first, as Bash drops them.
 */
const HOME_MARK = '\0h';
const CWD_MARK = '\0c';
function unmark(text: string, roots: ProtectedRoots): string {
  return text.includes('\0') ? text.replaceAll(HOME_MARK, () => roots.home).replaceAll(CWD_MARK, () => roots.cwd) : text;
}

/**
 * The command with `HOME` and `~` spellings replaced, for matching only:
 * every `${HOME…}` form (one nesting level) and `$HOME` become the mark for the user
 * directory, a word-initial `~` too and `~+` the working directory's; the `$`
 * of `$"…"` is dropped. Not a shell: a path built at run time
 * still gets past it (R-23).
 */
function expandHome(command: string): string {
  return command
    .replaceAll('\0', '')
    .replace(/\$(?=")/gu, '')
    // Commands in it (`${HOME:+$(…)}`) stay, to be read.
    .replace(/\$\{HOME(?:[^{}]|\{[^{}]*\})*\}/gu, (form) => (/[(`]/u.test(form) ? form : '') + HOME_MARK)
    .replace(/\$HOME(?![A-Za-z0-9_])/gu, HOME_MARK)
    .replace(/(^|[\s=:(<>|;&`'"])~\+(?=\/|$|[\s;&|)<>'"])/gu, `$1${CWD_MARK}`)
    .replace(/(^|[\s=:(<>|;&`'"])~(?=\/|$|[\s;&|)<>'"])/gu, `$1${HOME_MARK}`);
}

/** A cluster of more letters than this after one `-` is refused: each suffix could be a glued path. */
const MAX_GLUED_LETTERS = 64;
/** A command that names more different paths than this is refused: each costs file-system calls. */
const MAX_CANDIDATES = 20_000;

/** The words of a command with a blank in them (what a shell splits at), and those inside each. Beside a shell's name one is a script, so its own words count too. Each level is shorter than the one around it. */
function quotedWords(command: string): string[] {
  return shellCommands(command, true).flatMap((words) => {
    const shell = words.some((word) => SHELLS.has(name(word)));
    return words.filter((word) => /[ \t\n]/u.test(word)).flatMap((word) => [word, ...(shell ? shellCommands(word).flat() : []), ...quotedWords(word)]);
  });
}

/**
 * The candidate paths in a command, or null when there are too many to check.
 * A word with a `/` is a path, and so is
 * each piece of it split at spaces, commas, quotes, brackets, `;` and braces
 * (code inside one quoted argument), each `=`-separated piece, and the value
 * glued to a short option or a flag cluster (`-C.harness`, `-rt.harness`). A word with no space and no
 * `/`, quoted or not, is an argument, so a bare `skills` or `.harness` counts
 * as that folder (owner ruling, revised 29/10/2026: `cp -r x skills` writes);
 * quoted text with a space in it (`-m "add skills"`) counts only as a whole,
 * as does a quoted word inside it, at any depth (`bash -c 'cp x "my skills"'`): it is then
 * a folder's name only when the folder has a space in its own.
 */
function candidatePaths(command: string): ReadonlySet<string> | null {
  const out = new Set<string>();
  for (const word of [...shellCommands(command).flat(), ...quotedWords(command)]) {
    const spaced = /\s/u.test(word);
    const bareArgument = !spaced && !word.includes('/');
    for (const piece of new Set([word, ...word.split(/[\s,'"()[\]{};]+/u)])) {
      // A value glued to a short option, alone or after a flag cluster
      // (`-o.harness/x`, `-C.harness`, `-rt.harness`): every suffix after a letter.
      const letters = /^-([A-Za-z]+)./u.exec(piece)?.[1]?.length ?? 0;
      if (letters > MAX_GLUED_LETTERS) return null;
      const glued = Array.from({ length: letters }, (_, k) => piece.slice(k + 2));
      for (const part of [piece, ...piece.split('='), ...glued]) {
        if (part !== '' && (bareArgument || part.includes('/') || /\s/u.test(part))) out.add(part);
      }
      if (out.size > MAX_CANDIDATES) return null;
    }
  }
  return out;
}

// After an absolute mention: end, a path separator, whitespace, a quote, a
// shell operator or a glob/brace character, so `~/.harness*` is a mention.
const AFTER = /^($|[\s/'"`<>|;&)(:=,*?[\]{}\\])/u;

/** Text as `mentionsAbsolute` compares it: quoting can put these anywhere in a path, and a path can hold them itself. */
const withoutQuotes = (text: string): string => text.replace(/\$(?=['"])|["'\\]/gu, '');

function mentionsAbsolute(command: string, roots: ProtectedRoots): boolean {
  const folded = fold(withoutQuotes(command));
  return roots.roots.some((root) =>
    root.forms.map(withoutQuotes).some((form) => {
      for (let at = folded.indexOf(form); at !== -1; at = folded.indexOf(form, at + 1)) {
        if (AFTER.test(folded.slice(at + form.length))) return true;
      }
      return false;
    }),
  );
}

function commandIsProtected(command: string, roots: ProtectedRoots): boolean {
  // `$HO\` at the end of a line is found only with the lines joined; `\\` there joins nothing.
  const joined = command.replace(/\\([\s\S])/gu, (pair, next) => (next === '\n' ? '' : pair));
  try {
    return [...new Set([command, joined])].some((text) => textIsProtected(text, roots));
  } catch (error) {
    if (error instanceof UnreadableCommand) return true;
    throw error;
  }
}

function textIsProtected(command: string, roots: ProtectedRoots): boolean {
  const expanded = expandHome(command);
  const candidates = candidatePaths(expanded);
  if (candidates === null) return true;
  // Finding a word's real path costs file-system calls, so each different word is looked up once per command.
  const known = new Map<string, ReturnType<typeof pathForms>>();
  const formsOf = (word: string): ReturnType<typeof pathForms> => {
    const forms = known.get(word) ?? targetForms(word, roots);
    known.set(word, forms);
    return forms;
  };
  // A `.git` itself is common in ordinary commands (`--exclude-dir=.git`), so naming a worktree's is not enough: `changesGit` decides.
  const named = roots.roots.filter((root) => root.kind !== 'git-file');
  const isGitDir = (word: string): boolean => formsOf(unmark(word, roots)).forms.some((form) => GIT_DIR.test(form));
  return (
    [...candidates].map((word) => unmark(word, roots)).some((path) => isProtected(formsOf(path), GIT_RUNS, named) || namesProtectedFile(path, roots) || MEMORY_WALK.test(path) || AGENT_MEMORY_WALK.test(path) || SETTINGS_WALK.test(path)) ||
    changesGit(expanded, (text) => shellCommands(text, true), isGitDir) ||
    mentionsAbsolute(unmark(expanded, roots), roots)
  );
}

/**
 * The pre-tool handler. A writer tool (`writes` in the shared table) whose
 * target is protected, is named like a protected file, or is not a string, is denied. A command tool whose
 * command mentions a protected path, or is present but not a string, is
 * denied; an absent command has nothing to match.
 * Reads and every tool outside the table pass to the next gate.
 */
export function selfProtectionHook(roots: ProtectedRoots): (payload: PreToolLike) => Promise<void> {
  return (payload) => {
    const gate = TOOL_TARGET_FIELDS[payload.tool];
    if (gate === undefined) return Promise.resolve();
    const value = (payload.args as Record<string, unknown> | null | undefined)?.[gate.field];
    if (gate.kind === 'command') {
      if (value === undefined) return Promise.resolve();
      if (typeof value !== 'string' || commandIsProtected(value, roots)) return Promise.reject(new SelfProtectionViolation());
      return Promise.resolve();
    }
    if (!gate.writes) return Promise.resolve();
    if (typeof value !== 'string' || isProtected(targetForms(value, roots), IN_GIT_DIR, roots.roots) || namesProtectedFile(value, roots)) {
      return Promise.reject(new SelfProtectionViolation());
    }
    return Promise.resolve();
  };
}
