// Links as a way into the user's own Claude files (ADR-0051), for `self-protection.ts`: one the command makes itself (`ln -s ~ h`), and
// one that is already there and is reached from another folder than the project's (`cd src && cat k/x`, `tar -C src k/x`).
// No folder is listed, so a name that is not written out is not found (`cat src/?/x`), nor what a program finds as it runs (`cp -RL src x`).
import { lstatSync, statSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';

import { cdWays } from './command-folders.js';
import { CWD_MARK, fromHere, pathsAmong, simpleCommands, unmark } from './command-paths.js';
import { name, withoutRedirects } from './git-protection.js';
import { expandTilde, type Folders, isAbovePrivate, isPrivate, type PrivatePlaces, realFrom, realResolve, type Target, wildcardPlaces } from './private-places.js';
import { UnreadableCommand } from './shell-commands.js';
import { writtenOut } from './shell-words.js';

/** What one command may cost before it is refused: about 1 for each name that is looked up, 10 for a real path. */
const MAX_COST = 300_000;
const LN = new Set(['ln', 'gln']);
/** `-t src`, `-st src`, `--target-directory=src`: then every other word is what a link points at. */
const TO_FOLDER = /^-(?:[A-Za-z]*t|-target-d)/u;

/** Folders by their real path: those the command can stand in, or names; and those the links it makes point at. */
interface Standing {
  readonly folders: ReadonlySet<string>;
  readonly made: ReadonlySet<string>;
}
/** A real folder, and the parts of a path read from it. */
type Way = readonly [folder: string, parts: readonly string[]];

const NONE: ReadonlySet<string> = new Set();
const pathOf = ([folder, parts]: Way): string => `${folder === '/' ? '' : folder}/${parts.join('/')}`;
const partsOf = (path: string): string[] => path.split('/').filter((part) => part !== '' && part !== '.');

/** The disk as one command sees it: a name is looked up once, and only so many are. */
class Disk {
  private left = MAX_COST;
  private readonly known = new Map<string, boolean>();

  constructor(private readonly realForms: (path: string) => Target, private readonly places: PrivatePlaces, private readonly inTime: () => void) {}

  private spend(cost: number): void {
    this.inTime();
    this.left -= cost;
    if (this.left < 0) throw new UnreadableCommand();
  }

  private once(key: string, ask: () => boolean): boolean {
    const known = this.known.get(key) ?? ask();
    this.known.set(key, known);
    return known;
  }

  /**
   * The ways to read a path. From a folder: as written, and with `..`s left out that only lead back from a folder that is not there yet
   * (`mkdir x; cd x; cat ../k`). From what a link points at: whatever stands behind the link's name.
   */
  *ways(path: string, at: Standing): Generator<Way> {
    const parts = partsOf(path);
    const first = parts.findIndex((part) => part !== '..');
    const ups = first === -1 ? parts.length : first;
    const rest = parts.slice(ups);
    const from = new Set(isAbsolute(path) ? ['/'] : at.folders);
    if (!isAbsolute(path)) {
      for (let folder of at.folders) for (let left = ups; left > 0 && folder !== '/'; left -= 1) from.add((folder = dirname(folder)));
    }
    for (const folder of from) {
      this.spend(1 + rest.length / 100);
      yield [folder, rest];
    }
    if (at.made.size === 0) return;
    for (let cut = 0; cut <= parts.length; cut += 1) {
      this.spend(parts.length / 100);
      yield* this.ways(parts.slice(cut).join('/'), { folders: at.made, made: NONE });
    }
  }

  /** False when the first name on a way is not there, as with most words. A `..` behind that name has to be read in full. */
  private begins([folder, parts]: Way): boolean {
    const path = pathOf([folder, parts.slice(0, 1)]);
    return parts.includes('..') || this.once(path, () => {
      try {
        return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
      } catch {
        return true; // it cannot be told
      }
    });
  }

  readonly formsOf = (path: string): Target => {
    this.spend(10 + path.length / 100);
    return this.realForms(path);
  };

  /** True when one of the paths leads to a private place. */
  leads(paths: Iterable<string>, at: Standing): boolean {
    for (const path of paths) {
      if (isAbsolute(path) && at.made.size === 0) continue; // read already, but for a link the command makes on the way
      for (const way of this.ways(path, at)) if (this.begins(way) && isPrivate(this.formsOf(pathOf(way)), this.places)) return true;
    }
    return false;
  }

  /** The real paths of the folders a path can name. */
  folders(path: string, at: Standing): string[] {
    const out: string[] = [];
    for (const way of this.ways(path, at)) {
      const place = pathOf(way);
      if (!way[1].includes('..') && !this.once(`${place}/`, () => isFolder(place))) continue;
      this.spend(10 + place.length / 100);
      const real = realFrom(way[0], way[1].join('/'));
      if (real !== null && isFolder(real)) out.push(real);
    }
    return out;
  }
}

function isFolder(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false; // a closed folder: nothing in it can be read either
  }
}

/** What the links of an `ln` command point at: each word but the last, which says where they go. */
function pointedAt(command: readonly string[], named: ReadonlySet<string>, at: Standing, roots: Folders, disk: Disk): string[] {
  const operands = (words: readonly string[]): string[] => withoutRedirects(words).filter((word) => !word.startsWith('-') && !LN.has(name(word)));
  // `$PWD/x` is a whole path from where the shell stands, not one that is read from the link's own folder.
  const whole = (word: string): string[] => (word.startsWith(CWD_MARK) ? [...at.folders].map((folder) => folder + word.slice(CWD_MARK.length)) : [word]);
  const readings = (word: string): string[] => whole(word).flatMap((one) => writtenOut(unmark(one, roots))).map((way) => expandTilde(way, roots.home));
  const words = operands(command);
  const toFolder = command.some((word) => TO_FOLDER.test(word));
  const allTargets = toFolder || operands(command.slice(command.findIndex((word) => LN.has(name(word))))).length < 2;
  // A link's own folder, from which it is read: the last word is that folder, or the link's name in it.
  const into = new Set([...at.folders, ...(toFolder ? named : [])]);
  if (!allTargets) {
    into.clear();
    for (const [folder, parts] of readings(words.at(-1) ?? '.').flatMap((last) => [...disk.ways(last, at)])) into.add(pathOf([folder, parts])).add(pathOf([folder, parts.slice(0, -1)]));
  }
  return (allTargets ? words : words.slice(0, -1)).flatMap(readings).flatMap((word) => {
    if (isAbsolute(word)) return [word];
    return [...[...into].map((folder): Way => [folder, [word]]), ...disk.ways(word, { folders: NONE, made: at.made })].map(pathOf);
  });
}

/**
 * Makes the reader for one command, whose readings share what is known of the disk. It says whether one of the command's paths leads
 * through a link to a private place, or an `ln` in it makes a link to one or to a folder above one. `inTime` throws once the check has taken too long.
 */
export function linkReader(formsOf: (path: string) => Target, roots: Folders, places: PrivatePlaces, inTime: () => void): (command: string, paths: readonly string[]) => boolean {
  const disk = new Disk(formsOf, places, inTime);
  const project = realResolve(roots.cwd) ?? roots.cwd;
  return (command, paths) => {
    const at = { folders: new Set([project]), made: new Set<string>() };
    const known = new Map<string, readonly string[]>();
    const foldersOf = (path: string): readonly string[] => {
      const key = `${at.folders.size} ${at.made.size} ${path}`; // both only grow
      const folders = known.get(key) ?? disk.folders(path, at);
      known.set(key, folders);
      return folders;
    };
    const leadsIn = (words: readonly string[]): boolean => {
      const among = pathsAmong(words);
      if (among === null) throw new UnreadableCommand();
      for (const way of cdWays(words, roots)) for (const folder of foldersOf(way)) at.folders.add(folder);
      const own = new Set([...among].map((word) => unmark(fromHere(word), roots)).flatMap((word) => [word, ...writtenOut(word)]).map((word) => expandTilde(word, roots.home)));
      const named = new Set([...own].flatMap(foldersOf));
      if (words.some((word) => LN.has(name(word)))) {
        const targets = pointedAt(words, named, at, roots, disk).flatMap((path) => [path, ...wildcardPlaces(path, disk.formsOf, places)]);
        if (targets.map(disk.formsOf).some((target) => isPrivate(target, places) || isAbovePrivate(target, places))) return true;
        for (const folder of targets.flatMap(foldersOf)) at.made.add(folder);
      }
      return disk.leads(own, { folders: named, made: NONE });
    };
    if (simpleCommands(command).some(leadsIn)) return true;
    // What is written from the project's folder itself is read already.
    const others = { folders: new Set([...at.folders].filter((folder) => folder !== project)), made: at.made };
    return disk.leads(paths, others) || disk.leads(paths.filter((path) => /^\.{1,2}\//u.test(path)), { folders: new Set([project]), made: NONE });
  };
}
