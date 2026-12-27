// The words of a Bash command that can be paths, for `self-protection.ts`. Text only: nothing is run or looked up here.
import { basename } from 'node:path';

import { foldCase } from '../internal/tool-targets.js';
import { name, SHELLS, withoutRedirects } from './git-protection.js';
import type { Folders } from './private-places.js';
import { shellCommands } from './shell-commands.js';

/**
 * Stand-ins for the user and the working directory while a command is split,
 * so a space or an apostrophe in their names splits nothing. A NUL cannot be
 * in a file name, and any in the command are dropped first, as Bash drops them.
 */
export const HOME_MARK = '\0h';
export const CWD_MARK = '\0c';
export function unmark(text: string, roots: Folders): string {
  return text.includes('\0') ? text.replaceAll(HOME_MARK, () => roots.home).replaceAll(CWD_MARK, () => roots.cwd) : text;
}

/** A word that starts at the folder the shell stands in, as a relative one: after a `cd` that is not the project's any more. */
export const fromHere = (word: string): string => word.replace(/^\0c\//u, './');

/** The folder the shell stands in, by its variable or by the command that prints it. Not read: `$(command pwd)`, `${PWD:-x}`. */
const HERE = /\$PWD(?![A-Za-z0-9_])|\$\{PWD\}|\$\(\s*pwd(?:\s+-[LP]+)?\s*\)|`\s*pwd(?:\s+-[LP]+)?\s*`/gu;

/**
 * The command with `HOME` and `~` spellings replaced, for matching only:
 * every `${HOME…}` form (one nesting level) and `$HOME` become the mark for the user
 * directory, a word-initial `~` too; `HERE` and `~+` the working directory's; the `$`
 * of `$"…"` is dropped. Not a shell: a path built at run time
 * still gets past it (R-23).
 */
export function expandHome(command: string, home: string): string {
  return command.replaceAll('\0', '')
    .replace(/\$(?=")/gu, '')
    // Commands in it (`${HOME:+$(…)}`) stay, to be read.
    .replace(/\$\{HOME(?:[^{}]|\{[^{}]*\})*\}/gu, (form) => (/[(`]/u.test(form) ? form : '') + HOME_MARK)
    .replace(/\$HOME(?![A-Za-z0-9_])/gu, HOME_MARK)
    .replace(HERE, CWD_MARK)
    .replace(/(^|[\s=:(<>|;&`'"])~\+(?=\/|$|[\s;&|)<>'"])/gu, `$1${CWD_MARK}`)
    // `~` and `~name`, the user's own name in any letter case.
    .replace(/(^|[\s=:(<>|;&`'"])~([^\s/;&|)<>'"`]*)(?=\/|$|[\s;&|)<>'"`])/gu, (text, before: string, user: string) =>
      user === '' || foldCase(user) === foldCase(basename(home)) ? before + HOME_MARK : text,
    );
}

/** A cluster of more letters than this after one `-` is refused: each suffix could be a glued path. */
const MAX_GLUED_LETTERS = 64;
/** A command that names more different paths than this is refused: each costs file-system calls. */
export const MAX_CANDIDATES = 20_000;

/** The scripts among the words of a simple command: beside a shell's name, each word a shell would split. Shorter than the command, or reading them would not end (`$(x)sh`). */
function scripts(words: readonly string[], command: string): string[] {
  return words.some((word) => SHELLS.has(name(word))) ? words.filter((word) => /[\s;&|<>()`]/u.test(word) && word.length < command.length) : [];
}

/** The words of a command with a blank in them (what a shell splits at), and those inside each. A script's own words count too, with a blank or without. */
function quotedWords(command: string): string[] {
  return shellCommands(command, true).flatMap((words) => {
    const inShell = scripts(words, command);
    return [...new Set([...inShell, ...words.filter((word) => /[ \t\n]/u.test(word))])].flatMap((word) => [word, ...(inShell.includes(word) ? shellCommands(word).flat() : []), ...quotedWords(word)]);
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
export function candidatePaths(command: string): ReadonlySet<string> | null {
  return pathsAmong([...shellCommands(command).flat(), ...quotedWords(command)]);
}

/** The same for words that are split already. */
export function pathsAmong(words: readonly string[]): ReadonlySet<string> | null {
  const out = new Set<string>();
  for (const word of words) {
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

/** The simple commands of a command, and those of each script it hands to a shell. */
export function simpleCommands(command: string): string[][] {
  return shellCommands(command, true).flatMap((words) => [words, ...scripts(words, command).flatMap(simpleCommands)]);
}

/** The place before a program to which a here-document is only text. */
const TAKES_TEXT = /(?<=^|[\n;&|(])(?=[ \t]*(?:\w+=[^\s;&|()]*[ \t]+)*(?:[^\s;&|()]*\/)?(?:python[\d.]*|node|tee|git|gh)[ \t])/gu;

/** The simple commands the shell itself reads: no comment, and no line of a here-document that is only text to its program. Null when the command cannot be read to its end. */
export function ownCommands(command: string): string[][] | null {
  // In `"$(…)"` the shell reader keeps the here-document of a `cat` in one piece, so each of those programs is made an argument of `cat`.
  const commands = simpleCommands(`"$(${command.replace(TAKES_TEXT, 'cat ')}\n)"END`);
  return commands.at(-1)?.join(' ') === '$()END' ? commands.filter((words) => words[0]?.startsWith('#') !== true) : null;
}

/** A shell that is given no script of its own, so the text of a here-document may come to it: `( … ) | sh`, `>(sh)`, `eval "$x"`, `. <(…)`. */
export function takesAnyScript(words: readonly string[]): boolean {
  const at = words.findIndex((word, i) => SHELLS.has(name(word)) || (i === 0 && (word === '.' || word === 'source')));
  const script = withoutRedirects(words.slice(at + 1)).find((word) => !word.startsWith('-'));
  return at !== -1 && (script === undefined || /^\$[^/]*$/u.test(script));
}

/** What the shell's own words can name, but for those with a blank in them. A `${…}` before a sign can be empty (`"${x:+a b}"/**`). */
function ownPaths(command: string): ReadonlySet<string> | null {
  const own = ownCommands(command);
  if (own === null || own.some(takesAnyScript)) return null;
  return pathsAmong(own.flat().map((word) => word.replace(/^.*\}/su, '')).filter((word) => !/\s/u.test(word)));
}

/** A word that can be the folder `/`, all that is in it, or the user's folder. */
const SIGN = /^(?:\/[/*]*|\0h)$/u;
/** Such a sign between two words, as a sum has it (`a / b`) or a sentence (`about ~ 5 s`). Behind an option or a `cd` it is a folder (`tar -C / x`). */
const BETWEEN_WORDS = /(?<!\S)((?![^\w\s]*-|(?:\S*\W)?(?:cd|chdir|pushd)\s)\S+[ \t]+)(?:\/(?:\/*|\*+)|\0h)(?=[ \t]+[^\s.]|>)/gu;
/** One that opens a comment: at the start of a line, or behind a bracket or a quote. */
const OPENS_A_COMMENT = /(^[ \t]*|[({"'`])\/(?:\/+|\*+)(?=\s)/gmu;
/** Settings with which a pattern finds hidden names, or `**` goes through every folder. */
const FINDS_HIDDEN = /glob_?star|dot_?glob|glob_?dots|globignore|include_?hidden/iu;

/**
 * Those of a command's words that only look like the folder `/`, all that is in it, or the user's folder: a comment's `/**`, the slash of a
 * sum. Any pattern in the text could be filled in from there, so code that has both would be refused. A sign that is a word of the shell
 * itself, or that stands anywhere else too, is not among them.
 * shortcut: a script that is only written here can still use one as a folder (`f x / y`), and is refused only for a pattern that says the name
 * of a closed place (`leadsIntoPrivate`), until a script's own words are read too.
 */
export function signsAmong(words: ReadonlySet<string>, command: string): ReadonlySet<string> {
  const without = command.replace(BETWEEN_WORDS, '$1_').replace(OPENS_A_COMMENT, '$1_');
  const own = without === command || FINDS_HIDDEN.test(command) ? null : ownPaths(command);
  const left = own === null || [...own].some((word) => SIGN.test(word)) ? words : candidatePaths(without);
  return new Set([...words].filter((word) => SIGN.test(word) && left?.has(word) === false));
}
