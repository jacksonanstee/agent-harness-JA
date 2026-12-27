// The folders a Bash command stands in or names, and whether a relative word leads from one of them into the user's own Claude
// files (ADR-0051), for `self-protection.ts`.
import { basename, isAbsolute, sep } from 'node:path';

import { foldCase } from '../internal/tool-targets.js';
import { fromHere, HOME_MARK, simpleCommands, unmark } from './command-paths.js';
import { name } from './git-protection.js';
import { canBegin, expandTilde, fold, type Folders, isAbovePrivate, isPrivate, type PrivatePlaces, rawAbsolute, type Target, wildcardPlaces } from './private-places.js';
import { writtenOut } from './shell-words.js';

/** A command with more pairs of a folder and a relative word than this is refused: each costs file-system calls, beside the look-up of its own word. */
const MAX_PAIRS = 10_000;
/** One with more `cd`s than this is refused too: each makes the path longer. */
const MAX_STOPS = 100;

const CD = new Set(['cd', 'chdir', 'pushd']);

/** Where a folder stands to the private places: the last folder on the way to it that lies above one, and how far below that it is. From two that stand alike the same steps lead to the same ones. */
function standing(folder: Target, places: PrivatePlaces): string {
  return folder.forms.map((form) => {
    const parts = form.split(sep);
    const shared = Math.max(...places.dirs.map((dir) => {
      const own = dir.split(sep);
      const at = parts.findIndex((part, i) => part !== own[i]);
      return at === -1 ? parts.length : at;
    }));
    return `${parts.slice(0, shared).join(sep)}:${parts.length - shared}`;
  }).join('\0');
}

/** Where the `cd` of a simple command goes, in each way its braces can be written out: the user's folder when it names none. Empty without a `cd`. */
export function cdWays(words: readonly string[], roots: Folders): string[] {
  const at = words.findIndex((word) => CD.has(name(word)));
  const rest = words.slice(at + 1);
  const to = rest.find((word, i) => word !== '' && !/^[-<>]/u.test(word) && !/^[<>]/u.test(rest[i - 1] ?? '')) ?? HOME_MARK;
  return at === -1 || rest[0] === '-' ? [] : writtenOut(unmark(fromHere(to), roots)).map((way) => expandTilde(way, roots.home));
}

/**
 * The folders the command's `cd`s can come to, the project's first. Each `cd` may fail, stand in a subshell or be undone (`cd -`, `popd`), so
 * it is read from every folder before it. One that names no folder goes to the user's. Null when there are too many to follow.
 */
function cdStops(command: string, formsOf: (word: string) => Target, roots: Folders, places: PrivatePlaces): string[] | null {
  const stops = new Map([[standing(formsOf(roots.cwd), places), roots.cwd]]);
  const cds = simpleCommands(command).map((words) => cdWays(words, roots)).filter((ways) => ways.length > 0);
  // Where another user's `~name`, or `~-`, lies is not known here.
  if (cds.length > MAX_STOPS || cds.flat().some((way) => way.startsWith('~'))) return null;
  let pairs = 0;
  for (const ways of cds) {
    pairs += ways.length * stops.size;
    if (pairs > MAX_PAIRS) return null;
    const paths = ways.flatMap((way) => [...stops.values()].map((from) => rawAbsolute(way, from)));
    for (const path of paths.flatMap((one) => [one, ...wildcardPlaces(one, formsOf, places)])) {
      const key = standing(formsOf(path), places);
      if (!stops.has(key)) stops.set(key, path);
    }
  }
  return [...stops.values()];
}

/**
 * True when a relative word of the command leads to a private place from a folder the command names, or that its `cd`s come to
 * (`cd ~ && cat .claude/x`, `tar -C ~ .claude`, `cd ..; cd ..; cat .claude/x`). A word that goes up first (`../.claude/x`) can come
 * in from any folder, the others only from one above a private place.
 * A folder worked out as the command runs is not followed (`cd "$X"`, a loop): the CLI's own rules and the macOS block stand behind this.
 * `signs` are the words that only look like `/` or the user's folder (`signsAmong`). A script in the text can still stand there, so those two
 * count beside a word that says the name of one of these places, or the beginning of it: not beside a pattern like `*.ts`.
 */
export function leadsIntoPrivate(texts: readonly string[], words: readonly string[], formsOf: (word: string) => Target, roots: Folders, places: PrivatePlaces, signs: ReadonlySet<string>): boolean {
  const stops = texts.map((text) => cdStops(text, formsOf, roots, places));
  if (stops.includes(null)) return true;
  const folders = [...new Set([...words, ...stops.flatMap((list) => list ?? [])])];
  const above = folders.filter((word) => isAbovePrivate(formsOf(word), places));
  // Python's and JavaScript's `.resolve()`, beside a `/`, is not the path `/.resolve`.
  const isCall = (word: string): boolean => foldCase(word) === '.resolve' && !/\.resolve(?!\()/iu.test(texts[0] ?? '');
  const steps = words.filter((word) => !isAbsolute(word) && word !== '~' && !word.startsWith('~/') && !isCall(word));
  const ends = ['.claude', ...places.dirs.map((dir) => basename(dir))];
  const taken = [...new Set([...signs].map((sign) => (sign.includes('/') ? '/' : roots.home)))];
  const canBeAnEnd = (part: string): boolean => ends.some((end) => canBegin(fold(part), end));
  const up = steps.filter((word) => word.split('/').includes('..') && word.split('/').some(canBeAnEnd));
  if ((above.length + taken.length) * steps.length + folders.length * up.length > MAX_PAIRS) return true;
  const comesIn = (folder: string, word: string): boolean => {
    const path = `${folder}${sep}${word}`;
    return folder !== word && [...new Set([path, ...wildcardPlaces(path, formsOf, places)])].some((place) => isPrivate(formsOf(place), places));
  };
  // `.*` stands in sentences and in code. Without a `$` a script can hardly stand in a folder that is not behind its `cd`.
  const inSentence = (word: string): boolean => /^\.\*\W*$/u.test(word) && !(texts[0] ?? '').includes('$');
  const says = (word: string): boolean => !word.includes('*') || (!inSentence(word) && word.split('/').some((part) => !part.startsWith('*') && canBeAnEnd(part)));
  return (
    above.some((folder) => steps.some((word) => comesIn(folder, word))) ||
    folders.some((folder) => up.some((word) => comesIn(folder, word))) ||
    taken.some((folder) => steps.some((word) => says(word) && comesIn(folder, word)))
  );
}
