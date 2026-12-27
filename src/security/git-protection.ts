import { statSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

import { readBounded } from '../internal/bounded-read.js';
import { foldCase } from '../internal/tool-targets.js';
import { linkedGitDirs, MAX_GIT_FILE_BYTES } from './agent-definitions.js';

/**
 * What a later git command would run (ADR-0042, amended 23/12/2026): a hook,
 * or a program that git configuration names. Git runs either one outside the
 * harness, with the owner's rights. The writer tools are refused anywhere in a
 * `.git`; a Bash command only where it names one of the places below, sets
 * configuration, or replaces a `.git`, so ordinary git keeps working.
 */

/** Any path at or in a `.git`: nothing there is the agent's to write with a file tool. */
export const IN_GIT_DIR = /\/\.git(?:\/|$)/u;
/** The parts of a `.git`, a submodule's and a worktree's included, that can name code git runs. */
export const GIT_RUNS = {
  // Two steps, not one pattern with `.*` in it: that one starts again at every `.git/`, so its cost was the square of their number.
  test(path: string): boolean {
    const at = path.indexOf('/.git/');
    return at !== -1 && /\/(?:hooks(?:\/|$)|(?:config(?:\.worktree)?|commondir|git-rebase-todo)$)/u.test(path.slice(at + '/.git'.length));
  },
};
/** A `.git` itself. */
export const GIT_DIR = /\/\.git$/u;

export interface GitRoots {
  readonly dirs: readonly string[];
  readonly files: readonly string[];
}

/** What is at `path`, or undefined when nothing is or it cannot be told (a link that goes round, a name too long). */
function statOf(path: string): Stats | undefined {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

/** The first folder from `cwd` up that holds a `.git`, or null. */
function repositoryTop(cwd: string): string | null {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (statOf(join(dir, '.git')) !== undefined) return dir;
    if (dirname(dir) === dir) return null;
  }
}

const VALUE_ESCAPES: Readonly<Record<string, string>> = { n: '\n', t: '\t', b: '\b' };

/** The value that starts at `from`, as git reads it, and where its line ends: quotes, escapes and comments are git's own. */
function configValue(text: string, from: number): { value: string; end: number } {
  let value = '';
  let kept = 0; // the length without the spaces that end it; a quote or a backslash after a space keeps it
  let quoted = false;
  let i = from;
  for (; i < text.length && text[i] !== '\n'; i += 1) {
    const ch = text[i] ?? '';
    if (!quoted && /[ \t\r]/u.test(ch)) {
      if (value !== '') value += ch;
    } else if (!quoted && (ch === '#' || ch === ';')) {
      const end = text.indexOf('\n', i);
      return { value: value.slice(0, kept), end: end === -1 ? text.length : end };
    } else {
      if (ch === '"') quoted = !quoted;
      else if (ch !== '\\') value += ch;
      else if (text[(i += 1)] !== '\n') value += VALUE_ESCAPES[text[i] ?? ''] ?? text[i] ?? ''; // else the value goes on in the next line
      kept = value.length;
    }
  }
  return { value: value.slice(0, kept), end: i };
}

/** The `section.key` names (lower case; of a subsection only that there is one, `core.*.key`) and values in git configuration text, in one pass. A line git would refuse is skipped. */
function configEntries(raw: string): { key: string; value: string }[] {
  const text = raw.replace(/^\uFEFF/u, '').replaceAll('\r\n', '\n');
  const token = /[ \t\r\n]+|\[([\w.-]*)([ \t]+"[^"\\\n]*(?:\\.[^"\\\n]*)*")?\]|([a-z][a-z0-9-]*)[ \t]*(=?)|[^\n]+/iuy;
  const entries: { key: string; value: string }[] = [];
  let section = '';
  for (let match = token.exec(text); match !== null; match = token.exec(text)) {
    if (match[1] !== undefined) section = match[1].replace(/\..*$/u, '.*') + (match[2] === undefined ? '' : '.*');
    if (match[4] !== '=') continue;
    const { value, end } = configValue(text, token.lastIndex);
    entries.push({ key: `${section}.${match[3] ?? ''}`.toLowerCase(), value });
    token.lastIndex = end;
  }
  return entries;
}

/** Files can include one another for ever, so the walk has an end. git itself stops at ten deep. */
const MAX_CONFIG_FILES = 100;
/** What `%(prefix)/` can stand for: where git is usually installed. Only git itself knows which. */
const GIT_PREFIXES = ['/usr', '/usr/local', '/opt/homebrew/opt/git', '/Library/Developer/CommandLineTools/usr', '/Applications/Xcode.app/Contents/Developer/usr'];

/** The hooks and configuration of the repository `cwd` is in, a linked worktree's shared ones included, and of the user, with every file those include. */
export function gitRoots(cwd: string, home: string): GitRoots {
  const top = repositoryTop(cwd);
  const userDir = join(home, '.config', 'git');
  const dirs = [userDir];
  const files = [join(home, '.gitconfig'), join(userDir, 'config')];
  if (top !== null) {
    const dotGit = join(top, '.git');
    const linked = linkedGitDirs(dotGit);
    if (linked !== null) files.push(dotGit);
    for (const gitDir of linked ?? [dotGit]) {
      dirs.push(join(gitDir, 'hooks'));
      files.push(...['config', 'config.worktree', 'commondir'].map((name) => join(gitDir, name)));
    }
  }
  const named = (from: string, value: string): string[] => {
    if (value.startsWith('%(prefix)/')) return GIT_PREFIXES.map((prefix) => join(prefix, value.slice('%(prefix)/'.length)));
    const [first = '', ...rest] = value.split('/');
    return [first === '~' || first === `~${basename(home)}` ? join(home, ...rest) : resolve(from, value)];
  };
  // `files` grows while it is walked: an included file can include more.
  for (const file of files) {
    const bytes = readBounded(file, MAX_GIT_FILE_BYTES);
    const entries = typeof bytes === 'string' ? [] : configEntries(bytes.toString('utf8'));
    for (const { key, value } of entries) {
      if (key !== 'include.path' && key !== 'includeif.*.path') continue;
      for (const path of named(dirname(file), value)) {
        // One that is there and is not a file (`/dev/null`) is left out: a root there would refuse everything.
        if (files.length < MAX_CONFIG_FILES && !files.includes(path) && statOf(path)?.isFile() !== false) files.push(path);
      }
    }
    // Of several in one file, git uses the last. One that is not a folder or that holds `cwd` is left out, for the same reason.
    const hooks = entries.filter(({ key }) => key === 'core.hookspath').at(-1);
    if (hooks === undefined) continue;
    for (const dir of named(top ?? cwd, hooks.value.replace(/^:\(optional\)/u, ''))) {
      if (statOf(dir)?.isDirectory() !== false && !`${cwd}${sep}`.startsWith(dir.endsWith(sep) ? dir : dir + sep)) dirs.push(dir);
    }
  }
  return { dirs, files };
}

/** The program a word names: without its folder, and without a `$()` or `${…}` in front, which can be empty. */
export const name = (word: string): string => foldCase(word.slice(Math.max(...['/', ')', '}'].map((end) => word.lastIndexOf(end))) + 1));
/** Commands that put something in place of, or work from inside, a folder they are given. */
const PLACES = new Set(['cp', 'mv', 'ln', 'tee', 'ditto', 'cd', 'pushd']);
export const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'csh', 'tcsh', 'fish', 'eval', 'trap']);
/** git's own options that take the next word as their value. */
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source', '--shallow-file']);
/** Options of `git config` that take a value: the next word, unless it is glued on. None of them says whether it reads or writes. */
const CONFIG_VALUE_OPTIONS = new Set(['-f', '--file', '--blob', '--type', '--default']);
const CONFIG_GLUED_VALUE = /^(?:-f.|--(?:file|blob|type|default)=)/su;
const CONFIG_SCOPES = new Set(['--global', '--local', '--system', '--worktree', '--show-origin', '--show-scope', '--name-only', '--null', '-z', '--includes', '--no-includes', '--bool', '--int', '--bool-or-int', '--bool-or-str', '--path', '--expiry-date', '--no-type']);
const CONFIG_READS = /^(?:--get.*|--list|-l|get|list|--help|-h)$/su;
/** Ways to change a key that say so before naming it: `--unset core.pager` has no value to go by. */
const CONFIG_WRITES = new Set(['set', 'unset', '--unset', '--add']);
/** Every start of `--template` that git takes for it. `git init` takes `--t`; `--ta…` is `git clone`'s `--tags`. */
const TEMPLATE_OPTION = /^--t(?!a)/u;
/** Keys that name no program, file or address. Git has too many that do to list those instead. */
const PLAIN_KEYS = /^(?:user\.(?:name|email)|init\.defaultbranch|pull\.(?:rebase|ff)|push\.(?:default|autosetupremote)|fetch\.prune|core\.(?:autocrlf|eol|filemode|ignorecase|longpaths|quotepath)|(?:commit|tag)\.gpgsign|color\.ui|advice\.\w+)$/iu;

/** The words of a command without its redirections. */
export function withoutRedirects(words: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    if (words[i] === '>' || words[i] === '<') i += 1;
    else out.push(words[i] ?? '');
  }
  return out;
}

/** True when the word at `i` is a `git clone` option (`-c`, alone or after other flags, or a start of `--config`) that saves a key which is not plain. */
function cloneSetsKey(words: readonly string[], i: number): boolean {
  const word = words[i] ?? '';
  const [option = '', ...value] = word.split('=');
  const glued = option.length > 2 && '--config'.startsWith(option) ? value.join('=') : /^-[46lnqsv]*c(.*)$/su.exec(word)?.[1];
  if (glued === undefined) return false;
  const setting = glued === '' ? words[i + 1] : glued;
  return setting !== undefined && !PLAIN_KEYS.test(setting.split('=', 1)[0] ?? '');
}

/**
 * True when a `git` among `words` sets configuration or copies hooks from a
 * template. Each word is walked over once as an option of git and once as one
 * of `git config`, however many words are `git`: where an earlier walk went on
 * from there and found nothing, so would this one.
 */
function gitSetsCode(words: readonly string[]): boolean {
  const lastTemplate = words.map((word) => TEMPLATE_OPTION.test(word)).lastIndexOf(true);
  const lastCloneKey = words.map((_, i) => cloneSetsKey(words, i)).lastIndexOf(true);
  const walked = [new Set<number>(), new Set<number>()] as const;
  const setsCode = (start: number): boolean => {
    let at = start;
    // One that starts with `$` could be an option, or nothing.
    for (; /^[-$]/u.test(words[at] ?? ''); at += GIT_VALUE_OPTIONS.has(words[at] ?? '') ? 2 : 1) {
      if (walked[0].has(at)) return false;
      walked[0].add(at);
    }
    const subcommand = words[at] ?? '';
    if (subcommand === 'init' || subcommand === 'init-db' || subcommand === 'clone') return Math.max(lastTemplate, lastCloneKey) > at;
    if (subcommand !== 'config') return false;
    for (at += 1; CONFIG_SCOPES.has(words[at] ?? '') || CONFIG_GLUED_VALUE.test(words[at] ?? '') || CONFIG_VALUE_OPTIONS.has(words[at] ?? ''); at += CONFIG_VALUE_OPTIONS.has(words[at] ?? '') ? 2 : 1) {
      if (walked[1].has(at)) return false;
      walked[1].add(at);
    }
    if (CONFIG_READS.test(words[at] ?? '')) return false;
    const writes = CONFIG_WRITES.has(words[at] ?? '');
    if (writes) at += 1;
    const key = words[at];
    if (key === undefined) return false;
    if (key.startsWith('-') || key === 'edit') return true;
    return (writes || at + 1 < words.length) && !PLAIN_KEYS.test(key);
  };
  return words.some((word, i) => name(word) === 'git' && setsCode(i + 1));
}

/**
 * True when a command, as `split` gives it (one word list per simple command,
 * each unquoted `>` and `<` a word of its own), sets git configuration or
 * replaces a `.git`. Text, not a shell: R-23's limits hold here too.
 */
export function changesGit(command: string, split: (command: string) => string[][], isGitDir: (word: string) => boolean): boolean {
  return split(command).some((words) => {
    if (words.some((word) => /^GIT_TEMPLATE_DIR\+?=/u.test(word))) return true;
    const place = words.findIndex((word) => PLACES.has(name(word)));
    if (words.some((word, i) => (words[i - 1] === '>' || (place !== -1 && i > place)) && isGitDir(word))) return true;
    const plain = withoutRedirects(words);
    // A `$…` can turn out to be empty, and is then no word at all.
    if (gitSetsCode(plain) || gitSetsCode(plain.filter((word) => !word.startsWith('$')))) return true;
    return words.some((word) => SHELLS.has(name(word))) && words.some((word) => /[ \t\n]/u.test(word) && word !== command && changesGit(word, split, isGitDir));
  });
}
