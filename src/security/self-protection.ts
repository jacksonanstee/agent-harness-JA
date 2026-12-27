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
// Since 25/12/2026 also the user's own Claude files, READS included (owner's
// ruling 24/12/2026, ADR-0051): `~/.claude`, `~/.claude.json`, the folder
// `CLAUDE_CONFIG_DIR` names, and what the caller adds as `privateDirs` (the
// list in `claude-files.ts`). Refused with them: a search from a folder above
// one, and a Bash command that names one (`command-paths.ts`), leads into one
// by its `cd`s (`command-folders.ts`) or by a link (`command-links.ts`), or
// starts the Keychain's program (`keychain-command.ts`). Not seen here: a
// script that holds the path, `grep -r x ~`, a path built at run time. The
// CLI's own deny rules and, on macOS, the block around the CLI
// (`claude-files-block.ts`) stand behind this one.
//
// What these rules cost, on purpose (false positives accepted by the owner):
// - Bash refuses READS too, as D4 always has: `cat scheduled_tasks.json`, and a
//   repository's own `projects/<x>/memory/` or `agent-memory/` folder named in
//   a command. The Read, Grep and Glob tools may read those.
// - Any Bash text that names `~/.claude` is refused, a commit message too, and
//   so is a relative word that would lead there from a folder the same command
//   names (`ls ~ .claude`). The folder `/` is such a one: code with a `'/'` in
//   quotes and a pattern like `**` is refused, as a program could stand in it.
//   The slash of a comment or a sum does not count (`signsAmong`).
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
import { isAbsolute, join, resolve, sep } from 'node:path';

import { SCHEDULED_TASKS_FILE } from '../internal/child-env.js';
import { foldCase, TOOL_TARGET_FIELDS, type ToolTarget } from '../internal/tool-targets.js';
import { managedSettingsDir } from './agent-definitions.js';
import { leadsIntoPrivate } from './command-folders.js';
import { linkReader } from './command-links.js';
import { candidatePaths, expandHome, fromHere, MAX_CANDIDATES, signsAmong, unmark } from './command-paths.js';
import { changesGit, GIT_DIR, GIT_RUNS, gitRoots, IN_GIT_DIR } from './git-protection.js';
import { readsKeychain } from './keychain-command.js';
import { LOADED_DIRS, loadedRoots } from './loaded-roots.js';
import { ownCodeDirs } from './own-code.js';
import type { PreToolLike } from './pre-tool-like.js';
import { expandTilde, fold, isAbovePrivate, isPrivate, pathForms, type PrivatePlaces, rawAbsolute, realFrom, realResolve, type Target, under, wildcardPlaces } from './private-places.js';
import { ALL_SETTING_SOURCES, managedDropInDir, settingsEnvFiles } from './settings-env.js';
import { shellCommands, UnreadableCommand } from './shell-commands.js';
import { groupsAsWildcards, spelledOut, writtenOut } from './shell-words.js';

/** The one reason the model reads. Fixed text: it never echoes a path (ADR-0031). */
export const SELF_PROTECTION_REASON =
  "self-protection: the agent may not read or change the user's own Claude files (the .claude folder and .claude.json in the user's folder, the folder CLAUDE_CONFIG_DIR names, the macOS Keychain that holds the login), " +
  "or change the harness's own settings, telemetry or skills, " +
  "or the bundled CLI's settings, skills, commands, agents, workflows and .mcp.json, or its scheduled-tasks and memory files, which are refused by name under any folder, or git hooks and git configuration, or the harness's own installed code; " +
  'for a result that was saved there, run a narrower command or write its output to a file in the project; text that only names one of them goes through the Write tool, a commit message with it through git commit -F; edit the file yourself if the change is intended (ADR-0042, ADR-0051)';

export class SelfProtectionViolation extends Error {
  constructor() {
    super(SELF_PROTECTION_REASON);
    this.name = 'SelfProtectionViolation';
  }
}

/** SQLite's sidecars for a WAL database (the telemetry store sets journal_mode = WAL). */
const DB_SIDECARS = ['', '-wal', '-shm', '-journal'] as const;
export interface ProtectedRoot {
  /** 'dir' protects the path and everything under it; 'file' only the path itself, and 'git-file', a worktree's `.git`, the same but not from every Bash command that names it. */
  readonly kind: 'dir' | 'file' | 'git-file';
  /** Canonical forms: as written, and by real path when that differs. */
  readonly forms: readonly string[];
  /** One of the user's own Claude folders: refused to a tool that only reads, too, and to a search from a folder above it. */
  readonly private?: true;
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
  /** More folders of the user's own Claude files, as written: the one `CLAUDE_CONFIG_DIR` named when the child is handed another (ADR-0051). */
  privateDirs?: readonly string[];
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

/** The variable the CLI hands its commands, where a command asks for its value: it names a private folder. */
const CONFIG_DIR_VARIABLE = /\$\{?[!#]?CLAUDE_CONFIG_DIR(?![A-Za-z0-9_])/u;
/**
 * What Claude keeps outside its config folder, under the user's: the login (the CLI saves it in the macOS Keychain, Anthropic's other
 * tools in `.config/anthropic`), the desktop app's data and logs, and the CLI's logs. Closed on every platform; one that is not there costs nothing.
 */
export const CLAUDE_ELSEWHERE: readonly string[] = [
  'Library/Keychains',
  'Library/Application Support/Claude',
  'Library/Logs/Claude',
  'Library/Caches/claude-cli-nodejs',
  '.cache/claude-cli-nodejs',
  '.config/Claude',
  '.config/anthropic',
];
/** True when a relative word walks into a protected place from a folder the command may have changed to. */
function walksIn(path: string): boolean {
  const folded = fold(path);
  return MEMORY_WALK.test(folded) || AGENT_MEMORY_WALK.test(folded) || SETTINGS_WALK.test(folded);
}

/** Builds the protected set once per session, before any tool call. */
export function buildProtectedRoots(input: ProtectedRootsInput): ProtectedRoots {
  const cwd = resolve(input.projectDir);
  const configured: unknown = input.claudeConfigDir;
  if (configured !== undefined && typeof configured !== 'string') {
    throw new TypeError('ProtectedRootsInput.claudeConfigDir must be a string or undefined');
  }
  const others: readonly unknown[] = input.privateDirs ?? [];
  if (!others.every((dir): dir is string => typeof dir === 'string')) throw new TypeError('ProtectedRootsInput.privateDirs must hold strings');
  // The CLI's config directories: the default under the user directory, always, the one the child is handed, and any other the user named.
  const named = [configured ?? '', ...others].filter((dir) => dir !== '');
  const configDirs = [...new Set([join(input.userDir, '.claude'), ...named.map((dir) => resolve(cwd, dir))])];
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
  // Whole, reads included (owner ruling 24/12/2026, ADR-0051). Not among `dirRoots`, so the names refused wherever they point stay as they were.
  const privateDirs = [...configDirs, ...CLAUDE_ELSEWHERE.map((dir) => join(input.userDir, dir))];
  const privateRoots = privateDirs.map((dir): ProtectedRoot => ({ ...root('dir', dir), private: true }));
  return {
    roots: [...privateRoots, ...dirRoots, ...fileRoots, ...settingsRoots],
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
  return foldCase(trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1));
}

/** True when the path's last component is the name of a protected file (see `ProtectedRoots.fileNames`). */
function namesProtectedFile(path: string, roots: ProtectedRoots): boolean {
  const name = lastComponent(path);
  return roots.fileNames.has(name) || CLI_ONLY_SETTINGS_NAME.test(name);
}

/** The forms of a target or command word, relative to the working directory, whose real path a caller with many words hands over. */
function targetForms(path: string, roots: ProtectedRoots, realCwd: string | null = null): Target {
  const full = expandTilde(path, roots.home);
  return pathForms(rawAbsolute(full, roots.cwd), realCwd === null || isAbsolute(full) ? undefined : realFrom(realCwd, full));
}

function isProtected(target: Target, gitPart: { test(path: string): boolean }, roots: readonly ProtectedRoot[]): boolean {
  if (!target.resolved || target.forms.some((form) => gitPart.test(form))) return true;
  return roots.some((root) =>
    root.forms.some((form) => target.forms.some((c) => (root.kind === 'dir' ? under(c, form) : c === form))),
  );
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

/**
 * A check that takes longer, from one folder, refuses the command: an answer that comes too late may not count (seen for a post-tool hook, ADR-0037), and a
 * look-up on a network drive, or of a name in a Mac's `/home`, takes milliseconds.
 */
const MAX_CHECK_MS = 10_000;

function commandIsProtected(command: string, roots: ProtectedRoots, places: PrivatePlaces): boolean {
  // `$HO\` at the end of a line is found only with the lines joined; `\\` there joins nothing.
  const joined = command.replace(/\\([\s\S])/gu, (pair, next) => (next === '\n' ? '' : pair));
  // Finding a word's real path costs file-system calls, so each different word is looked up once per command.
  const known = new Map<string, Target>();
  const realCwd = realResolve(roots.cwd);
  const started = performance.now();
  const inTime = (): void => {
    if (performance.now() - started > MAX_CHECK_MS) throw new UnreadableCommand();
  };
  const formsOf = (word: string): Target => {
    inTime();
    const forms = known.get(word) ?? targetForms(word, roots, realCwd);
    known.set(word, forms);
    return forms;
  };
  const leadsThroughLink = linkReader(formsOf, roots, places, inTime);
  try {
    return [...new Set([command, joined].flatMap(spelledOut))].some((text) => textIsProtected(text, { formsOf, leadsThroughLink }, roots, places));
  } catch (error) {
    if (error instanceof UnreadableCommand) return true;
    throw error;
  }
}

interface Readers {
  readonly formsOf: (word: string) => Target;
  readonly leadsThroughLink: ReturnType<typeof linkReader>;
}

function textIsProtected(command: string, { formsOf, leadsThroughLink }: Readers, roots: ProtectedRoots, places: PrivatePlaces): boolean {
  const expanded = expandHome(command, roots.home);
  if (CONFIG_DIR_VARIABLE.test(expanded)) return true;
  const texts = [...new Set([expanded, groupsAsWildcards(expanded)])];
  const candidates = texts.map(candidatePaths);
  if (candidates.includes(null)) return true;
  // A `.git` itself is common in ordinary commands (`--exclude-dir=.git`), so naming a worktree's is not enough: `changesGit` decides.
  const named = roots.roots.filter((root) => root.kind !== 'git-file');
  const isGitDir = (word: string): boolean => formsOf(unmark(word, roots)).forms.some((form) => GIT_DIR.test(form));
  const signs = signsAmong(candidates[0] ?? new Set(), expanded);
  const written = new Set<string>();
  for (const candidate of candidates.flatMap((list) => [...(list ?? [])])) {
    if (signs.has(candidate)) continue;
    // `$PWD` as a folder of the project that nobody knows too, as with any other variable: after a `cd`, its `..` can be the project's own.
    for (const word of [fromHere(candidate), candidate.replace(/^\0c\//u, '$PWD/')].map((read) => unmark(read, roots))) {
      for (const way of [word, ...writtenOut(word)]) written.add(way);
    }
    if (written.size > MAX_CANDIDATES) return true;
  }
  const words = [...written].flatMap((word) => [word, ...wildcardPlaces(word, formsOf, places)]);
  return (
    readsKeychain(expanded) ||
    words.some((path) => isPrivate(formsOf(path), places) || isProtected(formsOf(path), GIT_RUNS, named) || namesProtectedFile(path, roots) || walksIn(path) || /^~[^/]+\/(?:.*\/)?\.\.(?:\/|$)/u.test(path)) ||
    changesGit(expanded, (text) => shellCommands(text, true), isGitDir) ||
    mentionsAbsolute(unmark(expanded, roots), roots) ||
    leadsIntoPrivate(texts, words, formsOf, roots, places, signs) ||
    texts.some((text) => leadsThroughLink(text, words))
  );
}

/** The part of a Glob pattern before its first wildcard, where the search starts. Null when it steps back (`..`) after one, which could lead anywhere. */
function globStart(pattern: string): string | null {
  const parts = pattern.split('/');
  const at = parts.findIndex((part) => /[*?[{(\\]/u.test(part));
  if (at === -1) return pattern;
  if (/(?:^|[/{,(|])\.\.(?:[/},)|]|$)/u.test(parts.slice(at).join('/'))) return null;
  return parts.slice(0, at).join('/') || (pattern.startsWith('/') ? '/' : '.');
}

/** A path as given, and without the blanks around it, which the CLI takes off. */
const spellings = (path: string): string[] => [...new Set([path, path.trim()])];

function callIsProtected(tool: string, gate: ToolTarget, args: Record<string, unknown> | null | undefined, roots: ProtectedRoots, places: PrivatePlaces): boolean {
  const given = args?.[gate.field];
  if (gate.kind === 'command') {
    if (given === undefined) return false;
    return typeof given !== 'string' || isPrivate(pathForms(roots.cwd), places) || commandIsProtected(given, roots, places);
  }
  const value = given === undefined && gate.missingMeansCwd === true ? '.' : given;
  if (value === undefined) return gate.writes;
  if (typeof value !== 'string') return true;
  const pattern = tool === 'Glob' ? args?.pattern : undefined;
  if (pattern !== undefined && typeof pattern !== 'string') return true;
  return spellings(value).some((path) => pathIsProtected(path, gate.writes, pattern === undefined ? [] : spellings(pattern).flatMap((one) => writtenOut(one, false)), roots, places));
}

/** One path a tool was given, and the Glob patterns read from it. */
function pathIsProtected(path: string, writes: boolean, patterns: readonly string[], roots: ProtectedRoots, places: PrivatePlaces): boolean {
  const target = targetForms(path, roots);
  const hidden = (place: Target): boolean => isPrivate(place, places) || isAbovePrivate(place, places);
  const from = { ...roots, cwd: rawAbsolute(expandTilde(path, roots.home), roots.cwd) };
  return (
    hidden(target) ||
    patterns.map(globStart).some((start) => start === null || hidden(targetForms(start, from))) ||
    (writes && (isProtected(target, IN_GIT_DIR, roots.roots) || namesProtectedFile(path, roots)))
  );
}

/**
 * The pre-tool handler. Any path tool whose target is one of the user's own Claude files, or a folder above
 * them, is denied, a reader too. A writer tool (`writes` in the shared table) whose
 * target is protected, is named like a protected file, or is not a string, is denied. A command tool whose
 * command mentions a protected path, or is present but not a string, is
 * denied; an absent command has nothing to match.
 * Every other read, and every tool outside the table, passes to the next gate.
 */
export function selfProtectionHook(roots: ProtectedRoots): (payload: PreToolLike) => Promise<void> {
  const places: PrivatePlaces = {
    dirs: roots.roots.filter((root) => root.private === true).flatMap((root) => root.forms),
    homes: pathForms(roots.home).forms.map((form) => (form.endsWith(sep) ? form : form + sep)),
  };
  return (payload) => {
    const gate = TOOL_TARGET_FIELDS[payload.tool];
    if (gate === undefined) return Promise.resolve();
    const args = payload.args as Record<string, unknown> | null | undefined;
    // The CLI keeps a `cd` from one command to the next and says where it stands. The project's folder counts as well.
    const { cwd } = payload;
    const from = typeof cwd === 'string' && isAbsolute(cwd) && cwd !== roots.cwd ? [roots, { ...roots, cwd }] : [roots];
    return from.some((base) => callIsProtected(payload.tool, gate, args, base, places)) ? Promise.reject(new SelfProtectionViolation()) : Promise.resolve();
  };
}
