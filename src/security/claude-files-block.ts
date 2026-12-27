import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';

import { SANDBOX_EXEC } from '../internal/os-sandbox.js';
import { foldCase } from '../internal/tool-targets.js';
import { type ClaudeFiles, linksOnTheWay, realPath } from './claude-files.js';
import { ownCodeDirs } from './own-code.js';
import { under } from './private-places.js';

/**
 * The macOS block (ADR-0051): `sandbox-exec` around the whole CLI, inherited by every program the agent starts. It closes the
 * user's Claude files to a script, which the pre-tool hook and the CLI's deny rules cannot read. It also refuses writes to `~/.harness` (but for the child's own folder) and to the harness's own code, and the known ways to act outside it. Everything else stays open.
 */
export interface ClaudeFilesBlockInput {
  readonly files: ClaudeFiles;
  /** Own code inside this folder is left to the hook: the agent works on it. */
  readonly projectDir: string;
  /** The harness's own code, which no program may change. */
  readonly codeDirs?: readonly string[];
  /** The temporary folders the user's other Claude sessions share. */
  readonly tmpDirs?: readonly string[];
}

const START_TIMEOUT_MS = 10_000;

/**
 * How a name starts that the block closes in a shared temporary folder: the user's other Claude sessions' files (by how they start, not
 * by a list: the version of those sessions is not ours to know), and a tmux server's socket, which starts programs outside the block.
 */
const SHARED_NAMES = ['claude', 'cc-', 'tmux-'];
const SHARED_NAME = new RegExp(`^(?:${SHARED_NAMES.join('|')})`, 'iu');

/** A name for the profile's patterns, in any letter case: macOS compares those letter by letter, and finds a file by any. */
const anyCase = (name: string): string => name.replace(/[a-z]/gu, (letter) => `[${letter}${letter.toUpperCase()}]`);

/** The user's temporary folder as macOS has it, whatever `TMPDIR` says. Its `screen` keeps the servers' sockets there, and such a server, like tmux's, starts programs outside the block. */
const USER_TMP = '^/private/var/folders/[^/]+/[^/]+/T';

const unique = (paths: readonly string[]): string[] => [...new Set(paths)];

/** The folders above a path, the root left out. */
function parents(path: string): string[] {
  const up = dirname(path);
  return up === dirname(up) ? [] : [up, ...parents(up)];
}

/** Every name on the way to a path: a link among them, pointed elsewhere, would show the user another folder there. */
function namesOnTheWay(path: string): string[] {
  return [path, ...linksOnTheWay(path), realPath(path)];
}

function numbered(name: string, paths: readonly string[]): Record<string, string> {
  return Object.fromEntries(paths.map((path, index) => [`${name}_${index}`, path]));
}

/** Where the user's Claude sessions keep temporary files and sockets: the CLI's own place, and those they are told to use. */
export function sharedTmpDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const named = [env.CLAUDE_CODE_TMPDIR ?? '', env.XDG_RUNTIME_DIR ?? ''];
  return unique(['/tmp', ...named.filter((dir) => isAbsolute(dir))].map(realPath));
}

/** Is this path one of the names closed there, or inside one? */
export function amongSessionFiles(path: string, tmpDirs: readonly string[] = sharedTmpDirs()): boolean {
  const real = realPath(path);
  return tmpDirs.map(realPath).some((dir) => under(real, dir) && SHARED_NAME.test(relative(dir, real)));
}

/** Every closed place: the user's folders, and `.claude.json`. Each may be a link to somewhere else. */
function closedPaths({ home, folders }: ClaudeFiles): string[] {
  return [join(home, '.claude'), ...folders, join(home, '.claude.json')];
}

/** Does the block close a path? Compared without letter case, as macOS finds a file. */
function closedBy(files: ClaudeFiles): (path: string) => boolean {
  const closed = closedPaths(files).map((dir) => foldCase(realPath(dir)));
  const beside = join(foldCase(realPath(files.home)), '.claude');
  return (path) => {
    const real = foldCase(realPath(path));
    return real.startsWith(beside) || closed.some((dir) => under(real, dir));
  };
}

/** The profile, for the parameters it is given. Of the lines about one operation the last that fits wins, so what opens a place comes before what closes one. */
function profileText(params: Readonly<Record<string, string>>): string {
  const named = (name: string): string[] => Object.keys(params).filter((key) => key.startsWith(`${name}_`));
  const line = (rule: string, filter: string, name: string): string[] =>
    named(name).length === 0 ? [] : [`(${rule}${named(name).map((key) => ` (${filter} (param "${key}"))`).join('')})`];
  const sharedNames = named('TMP').map((key) => `(regex (string-append "^" (regex-quote (param "${key}")) "/(${SHARED_NAMES.map(anyCase).join('|')})"))`)
    .map((names) => ('PROJECT' in params ? `(require-all ${names} (require-not (subpath (param "PROJECT"))))` : names));
  // A refusal of the file does not stop a connection to a socket.
  const shut = (filter: string): string[] => [`(deny file-read* file-write* ${filter})`, `(deny network-outbound (remote unix-socket ${filter}))`];
  return [
    '(version 1)',
    '(allow default)',
    ...sharedNames.flatMap(shut),
    // A project among them still has the folders above it looked up, not listed.
    ...line('allow file-read-metadata', 'literal', 'UP'),
    // `.claude`, `.claude.json` and its copies.
    ...shut(`(regex (string-append "^" (regex-quote (param "HOME")) "/\\\\.${anyCase('claude')}"))`),
    ...shut(`(require-any${named('CLOSED').map((key) => ` (subpath (param "${key}"))`).join('')})`),
    ...shut(`(regex #"${USER_TMP}/\\.${anyCase('screen')}")`),
    '(deny file-write* (require-all (subpath (param "HARNESS")) (require-not (subpath (param "OWN")))))',
    // In the child's own folder too: the CLI keeps none there, and one of the user's other sessions may.
    '(deny network-outbound (remote unix-socket (subpath (param "HARNESS"))))',
    ...line('deny file-write*', 'subpath', 'CODE'),
    // A folder above a closed one, moved or cloned, would carry it out from under its name. What is put where one is missing,
    // the next run would follow.
    ...line('deny file-write-create file-write-unlink file-clone', 'literal', 'ABOVE'),
    `(deny file-write-unlink (regex #"${USER_TMP}$"))`,
    // The ways to have a program started, or a process steered, outside the block.
    '(deny job-creation)',
    '(deny file-mount)',
    '(deny lsopen)',
    '(deny appleevent-send)',
    '(deny signal)',
    '(allow signal (target same-sandbox))',
    '(deny mach-priv-task-port)',
    '(allow mach-priv-task-port (target same-sandbox))',
    '(deny system-debug)',
    // Typing into the terminal the harness was started in: the user's shell would run it afterwards.
    '(deny file-ioctl (ioctl-command TIOCSTI))',
  ].join('\n');
}

/** The arguments of `sandbox-exec` that come before the command it starts. */
export function claudeFilesBlockArgs({ files, projectDir, codeDirs = ownCodeDirs(), tmpDirs = sharedTmpDirs() }: ClaudeFilesBlockInput): string[] {
  const harness = join(files.home, '.harness');
  const project = realPath(projectDir);
  const code = unique(codeDirs.map(realPath)).filter((dir) => !under(dir, project));
  const closed = unique(closedPaths(files).map(realPath));
  // The child's own folder too: a link put in its place would open what it leads to in the next run.
  const kept = [...closedPaths(files), harness, files.own, ...code, ...tmpDirs].flatMap(namesOnTheWay).flatMap((path) => [path, ...parents(path)]);
  const params: Record<string, string> = {
    HOME: realPath(files.home),
    HARNESS: realPath(harness),
    OWN: realPath(files.own),
    ...numbered('TMP', unique(tmpDirs.map(realPath))),
    ...(amongSessionFiles(project, tmpDirs) ? { PROJECT: project, ...numbered('UP', parents(project)) } : {}),
    ...numbered('CLOSED', closed),
    ...numbered('CODE', code),
    // Without the closed places, which their own line covers: each path makes the start slower.
    ...numbered('ABOVE', unique(kept).filter((path) => !closed.includes(path))),
  };
  return ['-p', profileText(params), ...Object.entries(params).flatMap(([name, path]) => ['-D', `${name}=${path}`])];
}

/** Why the agent cannot work in this folder with the block, or null. The block opens a working folder among the sessions' files, so it may not hold them. */
function projectRefusal({ files, projectDir, tmpDirs = sharedTmpDirs() }: ClaudeFilesBlockInput): string | null {
  if (closedBy(files)(projectDir)) return 'the working folder lies among the files the agent must not reach';
  const project = realPath(projectDir);
  // One of the names itself, `s` in it (every session) or a name that starts with `-` (every session of one project).
  const holdsSessions = tmpDirs.map(realPath).some((dir) => under(dir, project) || /^[^/]+(?:\/(?:s|-[^/]*))?$/u.test(relative(dir, project)));
  return amongSessionFiles(project, tmpDirs) && holdsSessions ? "the working folder holds the temporary files of the user's other Claude sessions" : null;
}

/** Why the child's config folder cannot be used with the block, or null: the block would close it, or leave a closed place open. */
export function ownFolderRefusal({ files, projectDir, tmpDirs = sharedTmpDirs() }: ClaudeFilesBlockInput): string | null {
  const own = realPath(files.own);
  const holdsClosed = [...closedPaths(files), join(files.home, '.harness')].some((path) => under(foldCase(realPath(path)), foldCase(own)));
  const amongTheirs = amongSessionFiles(own, tmpDirs) && !under(own, realPath(projectDir));
  return holdsClosed || amongTheirs || closedBy(files)(own) ? `the CLI's config folder ${files.own} lies in, or holds, files it must not reach; name another folder in CLAUDE_CONFIG_DIR` : null;
}

/** Starts the block once, for real, to look at each closed place from inside it (`ls -d` opens nothing). Does it hold? */
function holdsFor(input: ClaudeFilesBlockInput, sandboxExec: string): boolean {
  const places = unique(closedPaths(input.files).map(realPath));
  const run = spawnSync(sandboxExec, [...claudeFilesBlockArgs(input), '/bin/ls', '-d', ...places], { env: { LC_ALL: 'C' }, encoding: 'utf8', timeout: START_TIMEOUT_MS });
  const said = String(run.stderr); // not line by line: a name may hold a line break
  const isShut = (path: string): boolean => said.includes(`ls: ${path}: ${existsSync(path) ? 'Operation not permitted\n' : ''}`);
  // What `ls` could look at, it names on its output.
  return run.status !== null && run.stdout === '' && places.every(isShut);
}

/** Why the block cannot hold here, or null. */
export function claudeFilesBlockRefusal(input: ClaudeFilesBlockInput, platform: NodeJS.Platform = process.platform, sandboxExec: string = SANDBOX_EXEC): string | null {
  if (platform !== 'darwin') return `the block around the CLI is macOS only (this is ${platform})`;
  if (dirname(input.files.home) === input.files.home) return "the user's folder is the root of the disk";
  try {
    const refusal = ownFolderRefusal(input) ?? projectRefusal(input);
    if (refusal !== null) return refusal;
    return holdsFor(input, sandboxExec) ? null : 'macOS could not start the block around the CLI (the harness may already be running inside a sandbox)';
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** `PATH` without its closed entries: the first refusal there would end a program's search for a command. */
export function openPathEntries(files: ClaudeFiles, path: string, tmpDirs: readonly string[] = sharedTmpDirs()): string {
  const isClosed = closedBy(files);
  const isOpen = (dir: string): boolean => {
    if (!isAbsolute(dir)) return true;
    try {
      return !isClosed(dir) && !amongSessionFiles(dir, tmpDirs);
    } catch {
      return false; // its links never end, so no program is found there either
    }
  };
  return path.split(':').filter(isOpen).join(':');
}
