// Does a Bash command start macOS's `security`, for `self-protection.ts` (ADR-0051)?
import { normalize } from 'node:path';

import { ownCommands, simpleCommands, takesAnyScript } from './command-paths.js';
import { name, withoutRedirects } from './git-protection.js';
import { EXEC_WRAPPER_BINARIES, SHELL_BUILTIN_COMMANDS, SHELL_RUNNER_BINARIES, writtenOut } from './shell-words.js';

/** What can stand before the name of the program a simple command starts. */
const BEFORE_A_PROGRAM: ReadonlySet<string> = new Set([
  '{', '!', 'if', 'then', 'elif', 'else', 'while', 'until', 'do', 'xcrun', 'arch', 'caffeinate',
  ...SHELL_BUILTIN_COMMANDS, ...EXEC_WRAPPER_BINARIES, ...SHELL_RUNNER_BINARIES,
]);
/** The options of those that take the next word as their value, unless it is a number, which is never the program: by letter for each, and the long ones of them all. */
const VALUE_LETTERS: Readonly<Record<string, string>> = {
  sudo: 'DghpRrTtUu', doas: 'aCu', env: 'aCPu', xargs: 'adEIJ', timeout: 's', time: 'fo', stdbuf: 'eio', exec: 'a', arch: 'd',
};
const VALUE_NAMES: readonly string[] = [
  'user', 'group', 'host', 'prompt', 'chroot', 'chdir', 'role', 'type', 'command-timeout', 'other-user', // sudo
  'argv0', 'unset', 'signal', 'format', 'input', 'output', 'error', // env, timeout, time, stdbuf
  'arg-file', 'delimiter', 'sdk', 'toolchain', 'arch', // xargs, xcrun, arch
];
/** `env -S'security -i'`: what stands behind it is the program and its words. */
const SPLIT_STRING = /^-(?:[0iv]*S|-split-string=)(?=.)/su;
/** Behind one of these, `find` starts another program. */
const STARTS_ANOTHER = /^-(?:exec|ok)(?:dir)?$/u;

/** The commands of `security` that hand out, change or open what it keeps. */
const KEYCHAIN_COMMAND = /(?:add|delete|find|set)-(?:generic|internet)-password|(?:create|default|delete|dump|list|lock|login|set|show|unlock)-keychain/iu;
/** Those that only name keys and public certificates. Whole words: `security` may take a shorter one for another command. */
const NO_SECRET = new Set(['find-key', 'find-identity', 'find-certificate']);
/** The first word of the name of each. */
const ITS_COMMANDS = [
  'add', 'authorize', 'authorizationdb', 'cms', 'create', 'default', 'delete', 'dump', 'error', 'execute', 'export', 'filevault', 'find', 'get', 'help', 'import',
  'install', 'leaks', 'list', 'lock', 'login', 'remove', 'set', 'show', 'smartcards', 'translocate', 'trust', 'unlock', 'user', 'verify',
];

/** Can this word stand behind the program, and not only behind the word in a line of text (`Security review done`)? The beginning of a command's name is enough for it. */
function canBeItsCommand(word: string): boolean {
  return word !== '' && (/^-.|^\w+-|[$`*?[{]/u.test(word) || ITS_COMMANDS.some((command) => command.startsWith(word.toLowerCase())));
}

/** Does this option take the next word as its value? A long one may be shortened (`--use jess`). */
function takesNext(option: string, letters: string): boolean {
  if (option.startsWith('--')) return option.length > 2 && VALUE_NAMES.some((long) => long.startsWith(option.slice(2)));
  const at = Array.from(option).findIndex((letter) => letters.includes(letter));
  return VALUE_NAMES.includes(option.slice(1)) || (at !== -1 && at === Array.from(option).length - 1);
}

/** The program that is started at `from`, and the word behind it. */
function programAt(words: readonly string[], from: number): readonly [program: string, next?: string] {
  let letters = '';
  for (let at = from; at < words.length; at += 1) {
    const word = letters === VALUE_LETTERS.env ? (words[at] ?? '').replace(SPLIT_STRING, '') : (words[at] ?? '');
    if (BEFORE_A_PROGRAM.has(name(word))) letters = VALUE_LETTERS[name(word)] ?? '';
    else if (STARTS_ANOTHER.test(word)) break;
    else if (word.startsWith('-')) at += takesNext(word, letters) ? 1 : 0;
    else if (!/^(?:\w+=|[\d.]+[smhd]?$)/u.test(word)) {
      // `{security,-i}`, and `env -S 'security -i'`.
      const [program = '', next = words[at + 1]] = writtenOut(word).join(' ').split(/[ \t\n]+/u);
      return [program, next];
    }
  }
  return [''];
}

/** Does one of these commands start the program with such a word behind it? */
function startsIt(commands: readonly string[][], fits: (next: string) => boolean): boolean {
  return commands.map(withoutRedirects).some((words) =>
    words.some((_word, at) => {
      if (at > 0 && !STARTS_ANOTHER.test(words[at - 1] ?? '')) return false;
      const [program, next = ''] = programAt(words, at);
      if (!/^(?:=?|.*\/usr\/bin\/)security$/iu.test(normalize(program)) || NO_SECRET.has(next)) return false;
      return fits(next) || words.some((word) => name(word) === 'xargs'); // which puts words of its own there (`xargs -I@ security @`)
    }));
}

/**
 * Does the command start macOS's `security`, which hands out what the Keychain holds, the CLI's login too? Behind a program that is not
 * on the list above, the name of its command tells, wherever it stands.
 */
export function readsKeychain(command: string): boolean {
  const letters = command.replace(/["'\\]/gu, '');
  if (/\bsecurity\b/iu.test(letters) && KEYCHAIN_COMMAND.test(letters)) return true;
  const commands = simpleCommands(command);
  const alone = (next: string): boolean => next === '';
  // Alone it reads its commands from the input. A line of text with only this word starts nothing, unless a shell can read that text or it
  // comes back as words (`$(cat <<E …) < y`): there the ` sh ` makes the shell reader take it as commands. In quotes ` sh ` is only text.
  const own = (): string[][] => ownCommands(command.replace(/\$\(|`|[<>]\(/gu, ' sh $&')) ?? commands;
  return startsIt(commands, canBeItsCommand) || (startsIt(commands, alone) && (commands.some(takesAnyScript) || startsIt(own(), alone)));
}
