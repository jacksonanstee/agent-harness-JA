import { homedir } from 'node:os';
import { dirname, isAbsolute, posix } from 'node:path';

import { CASE_INSENSITIVE_PLATFORM } from '../../internal/tool-targets.js';
import { pathForms } from '../self-protection.js';
import { splitShellWords } from '../shell-words.js';

/** The directories a recursive delete must not reach, handed in so the rules read no process state. */
export interface ArgvPlaces {
  readonly home: string;
  /** The harness's working directory. The shell's own can differ after a `cd`. */
  readonly cwd: string;
}

/**
 * Destructive argument forms of programs an operator may well allowlist
 * (issue #189, ADR-0015). A guard against accidents and simple attacks, not
 * containment: an alias, a script, an interpreter, `find -exec` or
 * `npm exec` runs the same thing unseen.
 *
 * The rules lean towards refusing. A word starting with `-` counts as an
 * option even after `--` or where it is another option's value: working out
 * which it is needs each program's full option list, and a mistake there
 * would hide a real flag.
 */
export interface ArgvRule {
  readonly id: string;
  readonly program: string;
  /** What is refused and the safe alternative. Fixed text: it reaches telemetry, so it never echoes the command. */
  readonly reason: string;
  readonly denies: (args: readonly string[], places: ArgvPlaces) => boolean;
}

/** git's own options that take the next word as their value; the `--x=value` form needs no entry. */
const GIT_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source',
  '--shallow-file', // undocumented, in git.c
]);
/** git's own options that take no value. An option in neither set is judged as uncertain. */
const GIT_FLAG_OPTIONS: ReadonlySet<string> = new Set([
  '-p', '-P', '--paginate', '--no-pager', '--bare', '--no-replace-objects', '--no-lazy-fetch', '--no-optional-locks',
  '--no-advice', '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs',
]);

/** curl's short options that take a value (`curl --help all`, 8.7). */
const CURL_VALUE_LETTERS = 'EKCbcdDFPHhmoUQreXYytzTuAw';
const CURL_UPLOADS = [
  '--data', '--data-ascii', '--data-binary', '--data-raw', '--data-urlencode',
  '--form', '--form-string', '--json', '--upload-file', '--url-query',
];
const WGET_UPLOADS = ['--post-data', '--post-file', '--body-data', '--body-file'];
const UPLOAD_REASON = 'this sends data to a server. Instead, ask the user to send it; a read needs no data option.';

/**
 * Every option in `args`: long ones without their `=value`, short clusters
 * split into letters. A letter in `valueLetters` takes the rest of its cluster
 * as a value, so `-of` is `-o` with the value `f`.
 */
function optionsIn(args: readonly string[], valueLetters = ''): string[] {
  return args.flatMap((arg) => {
    if (arg.startsWith('--')) return [arg.split('=', 1)[0] ?? arg];
    if (!arg.startsWith('-')) return [];
    const letters = [...arg.slice(1)];
    const valueAt = letters.findIndex((letter) => valueLetters.includes(letter));
    return (valueAt === -1 ? letters : letters.slice(0, valueAt + 1)).map((letter) => `-${letter}`);
  });
}

/** git, GNU getopt and older curl accept any unambiguous prefix of a long option. */
function isPrefixOf(option: string, ...fullNames: readonly string[]): boolean {
  return option.length > 2 && fullNames.some((full) => full.startsWith(option));
}

/**
 * The arguments after `git [global options] <subcommand>`, or null for another
 * subcommand. An unknown global option may or may not take the next word, so
 * everything after it is judged if the subcommand is anywhere in it.
 */
function gitArgs(args: readonly string[], subcommand: string): readonly string[] | null {
  let at = 0;
  for (let option = args[at]; option?.startsWith('-') === true; option = args[at]) {
    if (GIT_VALUE_OPTIONS.has(option)) at += 2;
    else if (GIT_FLAG_OPTIONS.has(option) || option.includes('=')) at += 1;
    else return args.includes(subcommand, at + 1) ? args.slice(at + 1) : null;
  }
  return args[at] === subcommand ? args.slice(at + 1) : null;
}

function gitRule(
  id: string,
  subcommand: string,
  reason: string,
  denies: (args: readonly string[]) => boolean,
): ArgvRule {
  return {
    id,
    program: 'git',
    reason,
    denies: (args) => {
      const rest = gitArgs(args, subcommand);
      return rest !== null && denies(rest);
    },
  };
}

/**
 * True only when `-n` is certainly the dry-run flag: it sits in the leading run
 * of plain flags, where no `-e` or `--` can have made it a pattern or a path,
 * and nothing later undoes it.
 */
function isCleanDryRun(args: readonly string[]): boolean {
  const end = args.findIndex((arg) => !/^(?:-[dfinqxX]+|--dry-run|--force|--quiet)$/.test(arg));
  const leading = optionsIn(end === -1 ? args : args.slice(0, end));
  return (
    leading.some((option) => option === '-n' || option === '--dry-run') &&
    !optionsIn(args).some((option) => option.startsWith('--no-d'))
  );
}

/** `path` and every directory above it. */
function withAncestors(path: string): string[] {
  const parent = dirname(path);
  return parent === path ? [path] : [path, ...withAncestors(parent)];
}

/** A shell bracket expression: a leading `]` is a member, and `[:alpha:]` can sit inside. */
const BRACKET = String.raw`\[\]?(?:\[:\w+:\]|[^\]/])*\]`;
/** A last path component with nothing to name (empty, `.`) or all wildcard (`*`, `.*`, `[a-z]*`): it stands for its parent's contents. */
const OPEN_TAIL = new RegExp(String.raw`^(?:\.?|\.*(?:[*?]|${BRACKET})+)$`);

/** One piece of a path segment: a bracket expression, a run of `*`, or any single character. */
const SEGMENT_TOKEN = new RegExp(String.raw`${BRACKET}|\*+|[^]`, 'g');

/** Not a regex on purpose: as one, `*?*?*?...` backtracked for minutes against a long directory name. */
function segmentCanName(pattern: string, name: string): boolean {
  const tokens = pattern.match(SEGMENT_TOKEN) ?? [];
  let t = 0;
  let n = 0;
  let star = -1;
  let mark = 0;
  while (n < name.length) {
    const token = tokens[t];
    if (token?.startsWith('*') === true) {
      star = t;
      mark = n;
      t += 1;
    } else if (token !== undefined && (token === '?' || token.length > 1 || token === name[n])) {
      t += 1;
      n += 1;
    } else if (star !== -1) {
      t = star + 1;
      mark += 1;
      n = mark;
    } else {
      return false;
    }
  }
  while (tokens[t]?.startsWith('*') === true) t += 1;
  return t === tokens.length;
}

/** Whether a path that may hold globs can name `path`. A bracket expression counts as any one character. */
function globCanName(pattern: string, path: string): boolean {
  const want = pattern.split('/');
  const have = path.split('/');
  return want.length === have.length && want.every((segment, i) => segmentCanName(segment, have[i] ?? ''));
}

/**
 * True when `target` is, or can expand to, the home directory, the working
 * directory or a parent of either (so `/` too), compared as written and
 * through symlinks, and for everything directly inside one (`*`, `~/*`).
 */
function isBroadTarget(target: string, { home, cwd }: ArgvPlaces): boolean {
  const expanded = target.replace(/^~(?=\/|$)/, () => home).replace(/^~\+(?=\/|$)/, () => cwd);
  if (expanded.startsWith('~')) return true; // another user's home: not known here
  const parts = (isAbsolute(expanded) ? expanded : `${cwd}/${expanded}`).split('/');
  while (OPEN_TAIL.test(parts.at(-1) ?? 'end')) parts.pop();
  const reached = pathForms(parts.join('/') || '/');
  if (!reached.resolved) return true;
  const kept = [home, cwd].flatMap((place) => pathForms(place).forms).flatMap(withAncestors);
  return reached.forms.some((form) => kept.some((path) => globCanName(form, path)));
}

export const ARGV_RULES: readonly ArgvRule[] = [
  gitRule(
    'git-force-push',
    'push',
    'a forced push overwrites history on the remote. Instead, push without force, or push to a new branch.',
    (args) =>
      args.some((arg) => arg.startsWith('+')) ||
      optionsIn(args, 'o').some(
        (option) => option === '-f' || isPrefixOf(option, '--force', '--force-with-lease', '--mirror'),
      ),
  ),
  gitRule(
    'git-hard-reset',
    'reset',
    'a hard reset discards uncommitted work. Instead, use git stash, or git reset --keep, which stops rather than lose changes.',
    (args) => optionsIn(args).some((option) => isPrefixOf(option, '--hard')),
  ),
  gitRule(
    'git-clean',
    'clean',
    'git clean deletes untracked files for good. Instead, list them with git clean -n (put -n first), then remove the ones you mean by name.',
    (args) => !isCleanDryRun(args),
  ),
  gitRule(
    'git-branch-force-delete',
    'branch',
    'a forced branch delete drops unmerged commits. Instead, use git branch -d, which refuses an unmerged branch.',
    (args) => {
      const options = optionsIn(args, 'u');
      return (
        options.includes('-D') ||
        (options.some((option) => option === '-d' || isPrefixOf(option, '--delete')) &&
          options.some((option) => option === '-f' || isPrefixOf(option, '--force')))
      );
    },
  ),
  {
    id: 'rm-recursive-broad',
    program: 'rm',
    reason:
      'a recursive delete of the root, home or working directory, of a directory that holds one, or of a bare glob. Instead, name the specific subdirectory to remove.',
    denies: (args, places) =>
      optionsIn(args).some((option) => option === '-r' || option === '-R' || isPrefixOf(option, '--recursive')) &&
      args.some((arg) => isBroadTarget(arg, places)),
  },
  {
    id: 'curl-upload',
    program: 'curl',
    reason: UPLOAD_REASON,
    denies: (args) =>
      optionsIn(args, CURL_VALUE_LETTERS).some((option) => {
        // `--expand-data` is `--data` with variables; older curl ignores the case of a long option.
        const name = option.startsWith('--') ? option.toLowerCase().replace(/^--expand-/, '--') : option;
        return ['-d', '-F', '-T'].includes(name) || (name !== '--url' && isPrefixOf(name, ...CURL_UPLOADS));
      }),
  },
  {
    id: 'wget-upload',
    program: 'wget',
    reason: UPLOAD_REASON,
    denies: (args) => optionsIn(args).some((option) => isPrefixOf(option, ...WGET_UPLOADS)),
  },
];

/**
 * The first rule that refuses `command`. Give it only a command the sandbox
 * gate has passed: one simple command, no expansion (see splitShellWords).
 */
export function deniedByArgvRule(command: string, places: ArgvPlaces): ArgvRule | undefined {
  const [argv0 = '', ...args] = splitShellWords(command);
  const name = posix.basename(argv0);
  const program = CASE_INSENSITIVE_PLATFORM ? name.toLowerCase() : name;
  return ARGV_RULES.find((rule) => rule.program === program && rule.denies(args, places));
}

/** The reason an argv rule refuses `command` in this process, or undefined. */
export function argvDenial(command: string): string | undefined {
  const rule = deniedByArgvRule(command, { home: homedir(), cwd: process.cwd() });
  return rule && `refused by argv rule ${rule.id}: ${rule.reason}`;
}
