/**
 * The shell's word grammar, shared by the sandbox command gate and the
 * permissions command canonicaliser so a rule and bash agree on which program
 * a command names (issues #159 and #161).
 *
 * Bash's parser splits words on blanks (space, tab) and newline whatever IFS
 * says (IFS governs splitting of expansions only). JavaScript's `\s` and
 * `trim()` also eat NBSP, U+2028, U+2029, VT, FF, U+3000 and BOM, which bash
 * keeps inside a word (NEL is not `\s`, but bash keeps it in a word too), so
 * `git<NBSP>x` read through `\s` is `git` while bash runs the program named
 * `git<NBSP>x`. Nothing in this module uses `\s`.
 *
 * A newline is a word separator for argv[0] but ends a command rather than
 * separating the words of one, so it is trimmed at the ends and never
 * collapsed into a space (`git\nstatus` is two commands, not `git status`).
 */

/** Trims spaces and tabs only. The sandbox gate uses this: it then denies a newline at either end. */
export function trimBlanks(value: string): string {
  return value.replace(/^[ \t]+|[ \t]+$/g, '');
}

/** Trims spaces, tabs and newlines at both ends. */
export function trimWordSeparators(value: string): string {
  return value.replace(/^[ \t\n]+|[ \t\n]+$/g, '');
}

/** Collapses each run of spaces and tabs to one space. Newlines are left alone. */
export function collapseBlanks(value: string): string {
  return value.replace(/[ \t]+/g, ' ');
}

/** The quoted pieces of a command, and the letters behind a `\`, in the order they stand. */
const QUOTED = /\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\$'(?:[^'\\]|\\[\s\S])*'/gu;

/** A letter by its number, as `$'…'` has them: `\056`, `\x{2e}` (bash's, which takes the last two digits), `\x2e`, `\u002e`, `\U0000002e`; and bash's `\c@`, a NUL. */
const NUMBER = /(?:([0-7]{1,3})|x\{([0-9A-Fa-f]*)\}?|(?:x([0-9A-Fa-f]{0,2})|u([0-9A-Fa-f]{0,4})|U([0-9A-Fa-f]{0,8}))|c[@` ])/u.source;
/** In `$'…'` itself, where `\\` is a backslash. */
const NUMBER_IN_QUOTES = new RegExp(`\\\\(?:\\\\|${NUMBER})`, 'gu');
/** Anywhere, behind any number of backslashes: each shell inside another one takes some off. */
const NUMBER_ANYWHERE = new RegExp(`(?<!\\\\)\\\\+${NUMBER}`, 'gu');

/**
 * The letters written by number. A sign that means something to the shell stays as written, and so does a NUL when `behind` is not given.
 * With it, a NUL ends the quoted text: bash goes on behind the quote (`''`); zsh, which also takes `\x` and `\u` with no digit for one, hands
 * a program nothing more of the word (`' '`).
 */
function lettersByNumber(text: string, numbers: RegExp, behind?: '' | ' '): string {
  const zsh = behind === ' ';
  const spelled = text.replace(numbers, (written: string, octal?: string, braced?: string, ...hex: unknown[]) => {
    const digits = hex.slice(0, 3).find((some): some is string => typeof some === 'string');
    if (written.endsWith('\\') || (digits === '' && !zsh)) return written;
    const inBraces = zsh ? '' : (braced ?? '').slice(-2);
    const code = octal === undefined ? Number.parseInt(`0${digits ?? inBraces}`, 16) : Number.parseInt(octal, 8) & 0xff;
    if (code === 0 && behind !== undefined) return '\0';
    const letter = code <= 0x10ffff ? String.fromCodePoint(code) : '';
    return /^[^\p{C}'"\\$`()<>|;&{}[\]*?!#]$/u.test(letter) ? letter : written;
  });
  return behind === undefined ? spelled : spelled.replace(/\0(?:[^'\\]|\\[\s\S])*'?/gu, (rest) => (rest.endsWith("'") ? `'${behind}` : behind));
}

/**
 * The command as written; with what `$'…'` spells by number read in it alone, as bash does and as zsh does; and read everywhere, for when a
 * lone quote hides where one starts. NULs in the command itself are dropped first, as bash drops them.
 */
export function spelledOut(command: string): string[] {
  const text = command.replaceAll('\0', '');
  if (!text.includes("$'")) return [text];
  const inQuotes = (['', ' '] as const).map((behind) => text.replace(QUOTED, (piece) => (piece.startsWith('$') ? lettersByNumber(piece, NUMBER_IN_QUOTES, behind) : piece)));
  return [...new Set([text, ...inQuotes, ...([undefined, '', ' '] as const).map((behind) => lettersByNumber(text, NUMBER_ANYWHERE, behind))])];
}

/** More ways than this to write out the braces of one word are not read, nor those of a longer word. */
const MAX_WRITTEN_OUT = 256;
const MAX_BRACED_WORD = 4_096;

/**
 * `{a,b}` written out, as the shell does before it looks for files: `{a}` is read as `a`, a range (`{a..e}`) as a wildcard. A word with too
 * many ways is read as anything below the folder it starts in, or anywhere when a part of it leads out of that: not one that may be a text
 * (a command's word with a blank in it), where `..` and `~` are common.
 */
export function writtenOut(word: string, mayBeText = /[ \t\n]/u.test(word)): string[] {
  let all = [word];
  for (let round = 0; all.some((one) => /\{[^{}]*\}/u.test(one)); round += 1) {
    if (word.length > MAX_BRACED_WORD || all.length > MAX_WRITTEN_OUT || round > 16) {
      const leads = !mayBeText && /\.\.|~|[{,]\//u.test(word);
      return [leads ? '/**' : `${word.slice(0, word.lastIndexOf('/', word.indexOf('{')) + 1)}**`];
    }
    all = all.flatMap((one) => {
      const plain = one.replace(/\{([^{},]*)\}/gu, (_group, inner: string) => (inner.includes('..') ? '*' : inner));
      const group = /\{([^{}]*)\}/u.exec(plain);
      return group === null ? [plain] : (group[1] ?? '').split(',').map((way) => plain.slice(0, group.index) + way + plain.slice(group.index + group[0].length));
    });
  }
  return all;
}

/** zsh, the Mac's shell, reads a glued `(a|b)` as a pattern, as bash can `@(a|b)`: each becomes a `*`, up to eight inside each other. */
export function groupsAsWildcards(command: string): string {
  let text = command;
  for (let depth = 0; depth < 8 && text.includes('('); depth += 1) text = text.replace(/(?<![$<>=])[@+!?*]?\([^()]*\)/gu, '*');
  return text;
}

/**
 * argv[0] as the shell reads it: leading separators skipped, then everything
 * up to the next one.
 */
export function firstShellWord(command: string): string {
  return command.replace(/^[ \t\n]+/, '').split(/[ \t\n]/, 1)[0] ?? '';
}

/**
 * The words of ONE simple command, quotes removed the way the shell removes
 * them (`--for'ce'` is `--force`), up to an unquoted comment. For a command
 * the sandbox gate already passed: that gate refuses every operator, `$`,
 * backtick, backslash and newline, so none of them is handled here. Globs and
 * tildes are left as written.
 */
export function splitShellWords(command: string): string[] {
  const words: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  for (const ch of command) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else word = (word ?? '') + ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      word ??= '';
    } else if (ch === ' ' || ch === '\t') {
      if (word !== null) words.push(word);
      word = null;
    } else if (ch === '#' && word === null) {
      return words;
    } else {
      word = (word ?? '') + ch;
    }
  }
  if (word !== null) words.push(word);
  return words;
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
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'csh', 'tcsh', 'fish', 'env', 'xargs',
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
