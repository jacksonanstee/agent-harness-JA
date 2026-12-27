import { type Dirent, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { ownCodeDirs } from './own-code.js';
import { realResolve, under } from './private-places.js';
import { CLAUDE_ELSEWHERE } from './self-protection.js';

/**
 * The user's own Claude files, as written (ADR-0051). The one list for the CLI's deny rules, the macOS block, the OS sandbox and
 * the start check, so what one of them protects the others cannot miss.
 */
export interface ClaudeFiles {
  /** The user's folder: `.claude.json` and its neighbours lie in it. */
  readonly home: string;
  /** The user's folders: `~/.claude`, those of `CLAUDE_ELSEWHERE`, the one `CLAUDE_CONFIG_DIR` named for the user, and the folders and files that links in them lead to. For a command with the block also the judge's own folder. */
  readonly folders: readonly string[];
  /** The config folder the CLI child is handed. Closed to the agent's tools like the others, but the child itself uses it. */
  readonly own: string;
  /** There were too many links to follow them all: a place that one leads to may be missing in `folders`. */
  readonly linksCut?: boolean;
}

export interface ClaudeFilesInput {
  readonly home: string;
  /** The project: it stays open, and a relative `named` or `own` is read from it. */
  readonly cwd: string;
  /** `CLAUDE_CONFIG_DIR` as the user set it. */
  readonly named?: string | undefined;
  /** `CLAUDE_CONFIG_DIR` as the child gets it; `~/.claude`, the CLI's default, when unset or empty. */
  readonly own?: string | undefined;
}

/** Folders of the computer, not the user's: programs need what a link leads to there. */
const SYSTEM_DIRS = ['/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/opt', '/dev', '/proc', '/sys', '/run'];

/**
 * How far the links in each closed folder are looked for, at every start: `cost` counts names read (6,600 folders take 0.25 s, all of it 1.3 s), and
 * each of `places` makes the block start slower (all of them by about 0.25 s). Past a bound a link's target stays open by its own name.
 */
const LINK_BOUNDS = { cost: 2_000_000, places: 200 };
/** What listing a folder and following a link cost, in names read. */
const FOLDER_COST = 50;
const LINK_COST = 125;

/** What `read` gives, or nothing where a path cannot be read or a link never ends. */
function orNone<T>(read: () => T[]): T[] {
  try {
    return read();
  } catch {
    return [];
  }
}

/** The names in a folder. None in a Python environment: its links lead to a program the whole computer uses. */
function namesIn(dir: string): Dirent[] {
  const names = readdirSync(dir, { withFileTypes: true });
  return names.some(({ name }) => name === 'pyvenv.cfg') ? [] : names;
}

/** Where a link leads: by its real name, and as the link says it where another link lies on that way. */
function targetNames(link: string): string[] {
  const real = realPath(link);
  const said = resolve(dirname(link), readlinkSync(link));
  return realPath(said) === real ? [...new Set([real, said])] : [real];
}

/** What a search for links found. `cut`: a bound ended it, so that there may be more. */
interface LinkedPlaces {
  readonly places: readonly string[];
  readonly cut: boolean;
}

/** Where the links in `folder` lead, outside what is `known` to be closed, and the links in those places. The nearest folders come first. */
function linksFrom(folder: string, known: readonly string[], staysOpen: (real: string) => boolean, bounds: typeof LINK_BOUNDS): LinkedPlaces {
  const closed = [...known];
  const isNew = (path: string): boolean => !closed.some((dir) => under(path, dir));
  const places: string[] = [];
  let { cost } = bounds;
  let level = orNone(() => [realPath(folder)]);
  while (level.length > 0) {
    const next: string[] = [];
    for (const dir of level) {
      if (cost <= 0) return { places, cut: true };
      const names = orNone(() => namesIn(dir));
      cost -= FOLDER_COST + names.length;
      for (const { name } of names.filter((entry) => entry.isDirectory())) next.push(join(dir, name));
      for (const { name } of names.filter((entry) => entry.isSymbolicLink())) {
        cost -= LINK_COST;
        const [real, ...said] = orNone(() => targetNames(join(dir, name)));
        if (real !== undefined && !(isNew(real) && staysOpen(real))) {
          if (isNew(real)) next.push(real);
          const found = [real, ...said].filter(isNew);
          closed.push(...found);
          places.push(...found);
        }
        if (cost <= 0 || places.length >= bounds.places) return { places, cut: true };
      }
    }
    level = next;
  }
  return { places, cut: false };
}

/**
 * The places outside `folders` that links in them lead to, and links in those. Reads names and link targets, never a file.
 * Each folder has a search of its own: a program may have filled one that the user does not have.
 */
export function linkedPlaces(folders: readonly string[], staysOpen: (real: string) => boolean, bounds = LINK_BOUNDS): LinkedPlaces {
  const known = folders.flatMap((dir) => orNone(() => pathNames(dir)));
  const searches = folders.map((folder) => linksFrom(folder, known, staysOpen, bounds));
  return { places: [...new Set(searches.flatMap(({ places }) => places))], cut: searches.some(({ cut }) => cut) };
}

/** What stays open even where a link in a closed folder leads there: without it the run could not work, or programs that are not Claude's could not. */
function openPlaces(home: string, project: string, own: string): (real: string) => boolean {
  const used = [project, own, ...ownCodeDirs()];
  const inside = [...SYSTEM_DIRS, ...used].flatMap((dir) => orNone(() => [realPath(dir)]));
  // The links on the way as well: the run goes there by the name it was given.
  const around = [...used, home, '/tmp', tmpdir()].flatMap((dir) => orNone(() => [...linksOnTheWay(dir), realPath(dir)]));
  return (place) => inside.some((dir) => under(place, dir)) || around.some((path) => under(path, place));
}

/** Leaves out a name that leads through a link in the project: that link is the agent's to change, and with a closed name in the project no search of all of it would run. */
function notThrough(project: string): (place: string) => boolean {
  const real = orNone(() => [realPath(project)]);
  return (place) => !linksOnTheWay(place).some((link) => real.some((dir) => under(link, dir)));
}

export function operatorClaudeFiles({ home, cwd, named, own }: ClaudeFilesInput): ClaudeFiles {
  if (!isAbsolute(home)) throw new Error("the user's folder must be an absolute path to protect the Claude files in it");
  const standard = join(home, '.claude');
  const child = own === undefined || own === '' ? standard : resolve(cwd, own);
  const others = [...CLAUDE_ELSEWHERE.map((dir) => join(home, dir)), ...(named === undefined || named === '' ? [] : [resolve(cwd, named)])];
  const fixed = [...new Set([standard, ...others.filter((dir) => dir !== child)])];
  const project = resolve(cwd);
  const { places, cut } = linkedPlaces(fixed, openPlaces(home, project, child));
  return { home, folders: [...new Set([...fixed, ...places.filter(notThrough(project))])], own: child, ...(cut ? { linksCut: true } : {}) };
}

/** The path as the kernel names it: links followed, and what exists spelt as on disk. What does not exist yet stays as written. */
export function realPath(path: string): string {
  const real = realResolve(path);
  if (real === null) throw new Error("a link on the way to the user's Claude files could not be followed");
  for (let dir = real; ; dir = dirname(dir)) {
    try {
      return join(realpathSync.native(dir), relative(dir, real));
    } catch (error: unknown) {
      if (dirname(dir) === dir) throw error; // even the root could not be read
    }
  }
}

/** The links on the way to a path, each in its real folder. */
export function linksOnTheWay(path: string): string[] {
  const links: string[] = [];
  realResolve(path, undefined, links);
  return links.map((link) => join(realPath(dirname(link)), basename(link)));
}

/** A path by each of its names: as written, and by real path when that differs. */
export function pathNames(path: string): string[] {
  return [...new Set([path, realPath(path)])];
}

/** A path as the CLI's permission rules read one: `//` is the root, and `?` stands for a character that means something in a pattern. */
function rulePath(path: string): string {
  return `/${path}`.replace(/[*?[\\]/gu, '?').replace(/ $/u, '?');
}

/** The CLI's own deny rules for them: its file tools refuse, and its Bash check does for the programs it knows. */
export function claudeFilesDenyRules({ home, folders, own }: ClaudeFiles): string[] {
  const global = join(home, '.claude.json');
  // `/**` names what lies in a folder, and a link may lead to a file.
  const asFile = (path: string): string[] => orNone(() => (statSync(path).isDirectory() ? [] : [rulePath(path)]));
  const patterns = [
    ...[...folders, own].flatMap(pathNames).flatMap((path) => [`${rulePath(path)}/**`, ...asFile(path)]),
    ...pathNames(home).flatMap((dir) => [`${rulePath(dir)}/.claude.json*`, `${rulePath(dir)}/.claude-*.json*`]),
    ...pathNames(global).slice(1).map(rulePath),
  ];
  return [...new Set(patterns)].flatMap((pattern) => [`Read(${pattern})`, `Edit(${pattern})`]);
}
