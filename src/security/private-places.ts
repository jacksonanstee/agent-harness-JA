// Where the user's own Claude files are, and whether a path is, or leads to, one of them (ADR-0051). Paths only: what a command
// says is read in `command-paths.ts` and `command-folders.ts`. Used by `self-protection.ts`, whose header says what is refused.
import { lstatSync, readlinkSync, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, parse, sep } from 'node:path';

import { CASE_INSENSITIVE_PLATFORM, canonicalizePath, foldCase, MAC_DATA_VOLUME } from '../internal/tool-targets.js';

/**
 * Symlink hops followed in TOTAL per path before giving up, as Linux counts
 * them (40; macOS's own limit is 32). A per-nesting limit is not enough: a doubling link tree
 * (`Ln -> L(n-1)/L(n-1)`) is exponential in total hops (docs parity H1).
 */
const MAX_LINK_HOPS = 40;

/** The CLI's global config file in the user's folder, and what the CLI keeps beside it under a longer name (backups, `.lock`, `.corrupted.<n>`). */
const GLOBAL_CONFIG = /^\.claude(?:-[a-z]+-oauth)?\.json/u;
/** Names in `/` on a Mac that open a file by its number, or by any path behind them. No folder lists them. */
const MAC_OTHER_NAMES: ReadonlySet<string> = new Set(['.vol', '.nofollow', '.resolve']);
const IN_DATA_VOLUME = /^\/system\/volumes\/data\//iu;

export function fold(text: string): string {
  return CASE_INSENSITIVE_PLATFORM ? foldCase(text) : text.normalize('NFC');
}

/** Joins without normalising, so a `..` survives to the component walk. */
export function rawAbsolute(path: string, cwd: string): string {
  return isAbsolute(path) ? path : `${cwd}${sep}${path}`;
}

/**
 * macOS joins some folders of its data volume to the root: `/System/Volumes/Data/private` IS `/private`, so a `..` from it
 * leads to `/`. The short path of such a folder, or `path` itself.
 */
function shortName(path: string, stat: Stats): string {
  if (process.platform !== 'darwin' || !IN_DATA_VOLUME.test(path)) return path;
  const short = sep + path.split(sep).slice(4).join(sep);
  try {
    const other = lstatSync(short);
    return other.dev === stat.dev && other.ino === stat.ino ? short : path;
  } catch {
    return path; // nothing there by the short path
  }
}

/**
 * The real path of `path` as the kernel would resolve it: components are
 * taken left to right, each existing symlink is followed (a dangling link's
 * target too), and `..` is applied to the RESOLVED prefix. A component that
 * does not exist is kept as written, and so is what follows it, unread. Null when the shared hop budget runs out
 * or a link vanishes while it is read. `followed` gets each link on the way.
 */
export function realResolve(path: string, budget: { hops: number } = { hops: MAX_LINK_HOPS }, followed: string[] = []): string | null {
  const { root } = parse(path);
  return realFrom(root, path.slice(root.length), budget, followed);
}

/** The same for a path that is read from a folder whose real path is known: that folder's own parts are not looked up again. */
export function realFrom(folder: string, path: string, budget: { hops: number } = { hops: MAX_LINK_HOPS }, followed: string[] = []): string | null {
  let current = folder;
  const missing: string[] = [];
  for (const part of path.split(sep)) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (missing.pop() === undefined) current = dirname(current);
      // Back out of a folder that is not there. Each costs milliseconds in a Mac's `/home`, so a word with many ends as a loop of links does.
      else if ((budget.hops -= 1) < 0) return null;
      continue;
    }
    if (missing.length > 0) {
      missing.push(part);
      continue;
    }
    if (process.platform === 'darwin' && current === sep && MAC_OTHER_NAMES.has(part.toLowerCase())) return null;
    const next = join(current, part);
    let stat: Stats;
    try {
      stat = lstatSync(next);
    } catch {
      missing.push(part); // or unreadable: then nothing under it can be read either
      continue;
    }
    if (!stat.isSymbolicLink()) {
      current = shortName(next, stat);
      continue;
    }
    if (budget.hops <= 0) return null;
    budget.hops -= 1;
    followed.push(next);
    let target: string;
    try {
      target = readlinkSync(next);
    } catch {
      return null; // the link changed under us: unresolvable, never "allow"
    }
    const resolved = isAbsolute(target) ? realResolve(target, budget, followed) : realFrom(current, target, budget, followed);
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
export function pathForms(absolute: string, real: string | null = realResolve(absolute)): { forms: string[]; resolved: boolean } {
  const lexical = canonicalizePath(absolute);
  if (real === null) return { forms: [lexical], resolved: false };
  const realForm = canonicalizePath(real);
  return { forms: realForm === lexical ? [lexical] : [lexical, realForm], resolved: true };
}

export type Target = ReturnType<typeof pathForms>;

/** What `~` and a relative path are read from. */
export interface Folders {
  readonly home: string;
  readonly cwd: string;
}

/** Where the user's own Claude files are: the folders' forms, and those of the user's folder, each with a slash at its end. */
export interface PrivatePlaces {
  readonly dirs: readonly string[];
  readonly homes: readonly string[];
}

/** At or in a folder, by how the two paths are written. */
export function under(child: string, parent: string): boolean {
  return child.startsWith(parent) && (child.length === parent.length || parent.endsWith(sep) || child[parent.length] === sep);
}

/** `~`, and `~name` with the user's own name in any letter case. */
export function expandTilde(path: string, home: string): string {
  const user = /^~([^/]*)/u.exec(path)?.[1];
  return user === '' || (user !== undefined && foldCase(user) === foldCase(basename(home))) ? home + path.slice(user.length + 1) : path;
}

/** At or in one of the user's Claude folders, or the CLI's global config file or a neighbour of it. A path that cannot be followed counts. */
export function isPrivate(target: Target, places: PrivatePlaces): boolean {
  if (!target.resolved) return true;
  return target.forms.some(
    (form) => places.dirs.some((dir) => under(form, dir)) || places.homes.some((home) => form.startsWith(home) && GLOBAL_CONFIG.test(form.slice(home.length))),
  );
}

/** A folder that one of them lies in, so a search from it would walk in. On macOS also `/System/Volumes`, above the second path to each. */
export function isAbovePrivate(target: Target, places: PrivatePlaces): boolean {
  const dirs = process.platform === 'darwin' ? places.dirs.flatMap((dir) => [dir, MAC_DATA_VOLUME + dir]) : places.dirs;
  return target.forms.some((form) => dirs.some((dir) => under(dir, form)));
}

/**
 * Can a part of a path that has wildcards stand for a name that begins like this one? Letter by letter up to the first `*`, and `[…]`
 * is any letter. A leading dot has to be written, as the shells have it.
 */
export function canBegin(pattern: string, start: string): boolean {
  // A set whose end is not the next `]` (`[[:alpha:]]`, `[!]x]`) counts as a `*`.
  const oddSet = pattern.search(/\[(?:[!^]?\]|[^\]]*\[)/u);
  if (oddSet !== -1) return canBegin(`${pattern.slice(0, oddSet)}*`, start);
  if (start.startsWith('.') && !pattern.startsWith('.')) return false;
  const signs = [...pattern];
  let at = 0;
  for (const letter of start) {
    const sign = signs[at];
    if (sign === '*') return true;
    if (sign !== '?' && sign !== '[' && sign !== letter) return false;
    at = sign === '[' ? Math.max(at, signs.indexOf(']', at + 2)) + 1 : at + 1;
  }
  return true;
}

/** What a word with wildcards can name of the private places: each one it comes to, and each folder above one. After a wildcard, `..` and `**` can lead anywhere. */
export function wildcardPlaces(word: string, formsOf: (word: string) => Target, places: PrivatePlaces): string[] {
  if (!/[*?[]/u.test(word)) return [];
  const targets = [...places.dirs, ...places.homes.map((home) => `${home}.claude`)];
  // Also with each `x/..` taken out, for a wildcard behind one.
  return [...new Set([word, normalize(word)])].flatMap((one) => {
    const from = one.lastIndexOf('/', one.search(/[*?[]|$/u));
    const rest = one.slice(from + 1).split('/').filter((part) => part !== '' && part !== '.').map(fold);
    return formsOf(from === -1 ? '.' : one.slice(0, from) || sep).forms.flatMap((form) =>
      targets.filter((dir) => under(dir, form)).flatMap((dir) => {
        if (rest.includes('..') || rest.includes('**')) return [dir];
        const led = dir.slice(form.length).split('/').filter((part) => part !== '').slice(0, rest.length);
        return led.every((part, i) => canBegin(rest[i] ?? '', part)) ? [join(form, ...led)] : [];
      }));
  });
}
