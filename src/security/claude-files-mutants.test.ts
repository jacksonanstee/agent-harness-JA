import type * as ChildProcess from 'node:child_process';
import type * as Fs from 'node:fs';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { setPlatform } from '../../test/platform.js';
import { SANDBOX_EXEC } from '../internal/os-sandbox.js';
import { canonicalizePath, foldCase } from '../internal/tool-targets.js';
import { amongSessionFiles, type ClaudeFilesBlockInput, claudeFilesBlockArgs, claudeFilesBlockRefusal, openPathEntries, sharedTmpDirs } from './claude-files-block.js';
import { claudeFilesDenyRules, operatorClaudeFiles, realPath } from './claude-files.js';
import { ownCodeDirs } from './own-code.js';
import { canonicalizePathPattern } from './permissions/evaluate.js';
import { buildProtectedRoots, type ProtectedRootsInput, selfProtectionHook } from './self-protection.js';

// Every test here catches a small change to layer 1 or the shared list (ADR-0051) that all the other tests let through.
// Where the rule is for a Mac, `process.platform` is set by hand: the tests run on Linux for each pull request, so a test
// that only a Mac runs guards nothing there.

const made: string[] = [];
let platformBack = (): void => undefined;
const pretend = (value: NodeJS.Platform): void => {
  platformBack();
  platformBack = setPlatform(value);
};
afterEach(() => {
  platformBack();
  vi.unstubAllEnvs();
  vi.doUnmock('node:fs');
  vi.doUnmock('node:child_process');
  vi.resetModules();
});
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cf-mutants-')));
  made.push(dir);
  return dir;
}

const home = join(tmp(), 'jess');
const app = join(home, 'work', 'app');
for (const dir of [join(home, '.claude'), join(home, '.harness'), join(app, 'src'), join(app, '.claude', 'notes')]) mkdirSync(dir, { recursive: true });
const secret = join(home, '.claude', 'CLAUDE.md');
writeFileSync(secret, 'made-up\n');

type Hook = ReturnType<typeof selfProtectionHook>;
type Call = readonly [tool: string, args: Record<string, unknown>, cwd?: string];
const place = (over: Partial<ProtectedRootsInput> = {}): ProtectedRootsInput => ({ userDir: home, projectDir: app, skillsDir: null, dbPath: null, claudeConfigDir: undefined, ...over });
const hookFor = (over?: Partial<ProtectedRootsInput>): Hook => selfProtectionHook(buildProtectedRoots(place(over)));
const inApp = hookFor();
const ask = ([tool, args, cwd]: Call, hook: Hook): Promise<void> => hook({ tool, args, ...(cwd === undefined ? {} : { cwd }) });
const denied = (call: Call, hook = inApp): Promise<void> => expect(ask(call, hook)).rejects.toThrowError(/^self-protection: /u);
const allowed = (call: Call, hook = inApp): Promise<void> => expect(ask(call, hook)).resolves.toBeUndefined();
const bash = (command: string, cwd?: string): Call => ['Bash', { command }, cwd];
const read = (path: string): Call => ['Read', { file_path: path }];

describe('the hook on a Mac, whose disk takes many spellings for one name', () => {
  it.each<readonly [label: string, call: Call]>([
    ['other letter case', read('~/.CLAUDE/CLAUDE.md')],
    ['a long s', read('~/.claude.j\u017fon')],
    ['the data volume in front', read(`/System/Volumes/Data${secret}`)],
    ['/.nofollow in front', read(`/.nofollow${secret}`)],
    ['a file by its number', read('/.VOL/1/2')],
    ['the harness\'s own settings', ['Write', { file_path: '~/.harne\u017f\u017f/settings.json' }]],
    ['a search from the volumes above', ['Grep', { pattern: 'x', path: '/System/Volumes' }]],
    ['a word of a command', bash('cat ~/.CLAUDE/CLAUDE.md')],
    ['a memory folder after a step', bash('cat Projects/x/Memory/notes.md')],
    ['a settings file after a step', bash('cat lib/.claude/\u017fettings.json')],
    ['a word that goes up first', bash('cd ~/work && cat ../.CLAUDE/CLAUDE.md')],
  ])('is refused: %s', async (_label, call) => {
    pretend('darwin');
    vi.resetModules(); // the module decides about letter case when it loads
    const mac = await import('./self-protection.js');
    await denied(call, mac.selfProtectionHook(mac.buildProtectedRoots(place())));
  });

  it('counts the names that open a file by number only in the root, and only on a Mac', async () => {
    pretend('darwin');
    await denied(read('/.vol/1/2'));
    await allowed(read('src/.vol/x'));
    pretend('linux');
    await allowed(read('/.vol/1/2'));
  });

  it('does not look for the second path on Linux', async () => {
    pretend('linux');
    await allowed(['Grep', { pattern: 'x', path: '/system/volumes' }]);
  });
});

describe('a folder of the Mac\'s data volume goes by its short path only when that is the same folder', () => {
  /** Device and file number by folded path. On a real Mac `private` is one folder by both paths, `usr` two, and `.fseventsd` has no short one. */
  const NUMBERS: Readonly<Record<string, readonly [dev: number, ino: number]>> = {
    '/system': [1, 2],
    '/system/volumes': [1, 3],
    '/system/volumes/data': [1, 4],
    '/system/volumes/data/private': [1, 10],
    '/private': [1, 10],
    '/system/volumes/data/usr': [1, 20],
    '/usr': [1, 21],
    '/system/volumes/data/.fseventsd': [1, 30],
    '/system/volumes/data/disk': [1, 40],
    '/disk': [2, 40],
  };
  const lstatSync = (path: string): unknown => {
    const [dev, ino] = NUMBERS[path.toLowerCase()] ?? [];
    if (dev === undefined) throw new Error('ENOENT');
    return { dev, ino, isSymbolicLink: () => false };
  };

  it.each<readonly [label: string, platform: NodeJS.Platform, path: string, answer: string]>([
    ['the same folder', 'darwin', '/System/Volumes/Data/private/..', '/'],
    ['the same folder in other letter case', 'darwin', '/system/volumes/data/private/..', '/'],
    ['another file number', 'darwin', '/System/Volumes/Data/usr/..', '/System/Volumes/Data'],
    ['another device', 'darwin', '/System/Volumes/Data/disk/..', '/System/Volumes/Data'],
    ['nothing at the short path', 'darwin', '/System/Volumes/Data/.fseventsd/..', '/System/Volumes/Data'],
    ['not a Mac', 'linux', '/System/Volumes/Data/private/..', '/System/Volumes/Data'],
  ])('%s', async (_label, platform, path, answer) => {
    pretend(platform);
    vi.doMock('node:fs', async (original) => ({ ...(await original<typeof Fs>()), lstatSync }));
    vi.resetModules();
    const { realResolve } = await import('./private-places.js');
    expect(realResolve(path)).toBe(answer);
  });
});

describe('one spelling for a path', () => {
  it.each([
    ['before the letters are folded', '\u1fb4', '\u03b1\u0345\u0301'],
    ['after they are', '\u0390', '\u03aa\u0301'],
  ])('puts a Greek letter and its accents together %s: the Mac\'s disk takes both for one name', (_when, one, other) => {
    expect(foldCase(one)).toBe(foldCase(other));
  });

  it.each<readonly [platform: NodeJS.Platform, path: string, answer: string]>([
    ['darwin', '/System/Volumes/Data/Users/x', '/users/x'],
    ['darwin', '/System/Volumes/Data', '/'],
    ['darwin', '/System/Volumes/DataX/y', '/system/volumes/datax/y'],
    ['win32', '/System/Volumes/Data/x', '/system/volumes/data/x'],
  ])('on %s %s is %s', (platform, path, answer) => {
    pretend(platform);
    expect(canonicalizePath(path, true)).toBe(answer);
  });

  it('a permission pattern gets no slash it did not have: `/etc/host*` is still about /etc/hosts', () => {
    expect(canonicalizePathPattern('/etc/host*')).toBe('/etc/host*');
  });
});

describe('the user\'s folder and the folders in it', () => {
  it('says so when privateDirs holds something that is not text', () => {
    expect(() => hookFor({ privateDirs: [7 as unknown as string] })).toThrow(/privateDirs must hold strings/u);
  });

  it('a file refused by name wherever it points stays so when the project is the user\'s folder', async () => {
    await denied(['Write', { file_path: 'work/app/scheduled_tasks.json' }], hookFor({ projectDir: home }));
  });

  it('is told from another of the same length, and from one whose name only starts the same', async () => {
    await allowed(read(join(dirname(home), 'jane', '.claude.json')));
    await allowed(['Grep', { pattern: 'x', path: '~/.cl' }]);
  });

  it('is known by both its names when it is a link', async () => {
    const base = tmp();
    mkdirSync(join(base, 'real'));
    symlinkSync(join(base, 'real'), join(base, 'link'));
    symlinkSync(join(base, 'global.json'), join(base, 'real', '.claude.json'));
    const hook = hookFor({ userDir: join(base, 'link') });
    await denied(read(join(base, 'real', '.claude.json.backup')), hook);
    await denied(read('~/.claude.json'), hook);
  });

  it('is found behind a wildcard by any name, when it is a link and so are the folders in it', async () => {
    const base = tmp();
    for (const dir of [join('real', '.config'), join('else', 'claude'), join('else', 'anthropic')]) mkdirSync(join(base, dir), { recursive: true });
    for (const name of ['link', 'other']) symlinkSync(join(base, 'real'), join(base, name));
    symlinkSync(join(base, 'else', 'claude'), join(base, 'real', '.claude'));
    symlinkSync(join(base, 'else', 'anthropic'), join(base, 'real', '.config', 'anthropic'));
    const hook = hookFor({ userDir: join(base, 'link') });
    await denied(bash('cat ~/.config/anth*/x'), hook);
    for (const name of ['real', 'other']) await denied(bash(`cat ${base}/${name}/.cl*/CLAUDE.md`), hook);
  });

  it('is found by a plain word of a command through a link in the project, and by a name that ends in a blank', async () => {
    const base = tmp();
    for (const dir of [join('jess', '.claude'), 'app', 'mine ']) mkdirSync(join(base, dir), { recursive: true });
    symlinkSync(join(base, 'jess', '.claude'), join(base, 'app', 'notes'));
    const hook = hookFor({ userDir: join(base, 'jess'), projectDir: join(base, 'app'), privateDirs: [join(base, 'mine ')] });
    await denied(bash('cat notes/CLAUDE.md'), hook);
    await denied(['Grep', { pattern: 'x', path: join(base, 'mine ') }], hook);
  });

  it('may be the root of the disk', async () => {
    await denied(read('/.claude.json.backup'), hookFor({ userDir: '/' }));
  });

  it('the folder a call is made from counts only when it is absolute, and the project\'s always counts', async () => {
    await allowed(bash('cat .claude/notes/x.md', relative(process.cwd(), home)));
    await denied(bash('cat ../../.claude/CLAUDE.md', join(app, 'src')));
  });
});

describe('a Bash command', () => {
  it.each([
    'echo ${!CLAUDE_CONFIG_DIR}',
    'echo ${#CLAUDE_CONFIG_DIR}',
    'cat "${CLAUDE_CONFIG_DIR:-x}/CLAUDE.md"',
    'cat projects/x/memory/notes.md',
    '$()cd && cat .claude/CLAUDE.md',
    // Wildcards and braces.
    'cat ~/.clau[dx]e/CLAUDE.md',
    'cat ~/.[c]laude/CLAUDE.md',
    'cat ~/.[]c]laude/CLAUDE.md',
    'cat ~/.clau{d}e/CLAUDE.md', // zsh, with BRACE_CCL
    'cat ~/.con*//anthropic/x',
    'cat ~/.con*/./anthropic/x',
    'cat ~/**/login.keychain-db',
    'cd ~/work && cat ../{.claude,x}/notes.md',
    'cd ~/work && cat ../.config/anthropic/x',
    // What stands around a `cd`.
    'ls; cd ..; cd ..; cat .claude/CLAUDE.md',
    'cd src; cd ..; cd ..; cd ..; cat .claude/CLAUDE.md',
    'cd </dev/null; cat .claude/CLAUDE.md',
    'cd < /dev/null; cat .claude/CLAUDE.md',
    'cd `echo ~jess`; cat .claude/CLAUDE.md',
    // Scripts, with a blank and without.
    `bash -c "sh -c 'cd; cat .claude/CLAUDE.md'"`,
    `bash -c 'cd;{cat,.claude/CLAUDE.md}'`,
    `bash -c 'cd&&{cat,.claude/CLAUDE.md}'`,
    // Letters spelled by number.
    ...['456', 'x2E', 'u2e', 'u002E', 'U2e', 'U0000002E'].map((dot) => `cat ~/$'\\${dot}'claude/CLAUDE.md`),
  ])('is refused: %s', async (command) => {
    await denied(bash(command));
  });

  // One `$'…'` has the numbers of the whole command read as letters. Outside it a shell reads `\x27` as x27, so a sign that means
  // something to the shell has to stay a number: as a letter it would hide a `cd` of these commands, or add one.
  it.each([
    String.raw`echo $'x' \x27; cd ..; cd ..; cat .claude/CLAUDE.md; echo \x27`,
    String.raw`echo $'x' \x22; cd ..; cd ..; cat .claude/CLAUDE.md; echo \x22`,
    String.raw`echo $'x' \x24'a\'; cd ..; cd ..; cat .claude/CLAUDE.md; echo \x24'b\''c'`,
    String.raw`echo $'x' $\x7b; cd ..; cd ..; cat .claude/CLAUDE.md; echo }`,
    String.raw`echo $'x' \x23; cd ..; cd ..; cat .claude/CLAUDE.md`,
    String.raw`cd ..>$'x'\x5c; cd ..; cat .claude/CLAUDE.md`,
    ...[String.raw`\x60cd /tmp\x60`, String.raw`\x28cd /tmp\x29`, ...['3b', '26', '7c', '0a'].map((sign) => `\\x${sign}cd /tmp`)].map((text) => `cd ..; echo $'x' ${text}; cd ..; cat .claude/CLAUDE.md`),
  ])('is refused, whatever it spells by number: %s', async (command) => {
    await denied(bash(command));
  });

  it('spells nothing by number without a `$\'…\'`: `c\\101` is c101', async () => {
    const base = tmp();
    await denied(bash(`cat ${base}/c\\101/x`), hookFor({ privateDirs: [join(base, 'c101')] }));
  });

  it.each([
    'echo $CLAUDE_CONFIG_DIR_OLD',
    'echo $CLAUDE_CONFIG_DIR2',
    'echo ${CLAUDE_CONFIG_DIRS}',
    'cat ~someone-else/.claude/notes.md',
    'ls ~ /.claude/x',
    'ls ~ src/{~/../.claude/x}',
    'cat ~/.c?/x',
    'cat ~/.co*/git/config',
    'git commit -m "cd; cat .claude/notes"',
    `echo $'\\U00110000'`, // no such letter
  ])('stays allowed: %s', async (command) => {
    await allowed(bash(command));
  });

  const many = (count: number, word: (i: number) => string): string => Array.from({ length: count }, (_, i) => word(i)).join(' ');
  it.each<readonly [label: string, command: (count: number) => string, most: number]>([
    // Left unread, such a word can stand for any path below the folder it starts in.
    ['pairs of braces beside a private place', (count) => `cat ~/${'{a,b}'.repeat(count)}/x`, 9], // 512 ways to write them out
    ['letters in a word with braces beside a private place', (count) => `cat ~/${'{a}'.repeat(count)}/x`, Math.floor((4_096 - `${home}//x`.length) / 3)],
    ['`cd`s', (count) => 'cd .;'.repeat(count), 100],
    ['words beside 100 folders above a private one', (count) => `ls ${many(100, (i) => `~${'/.'.repeat(i)}`)} ${many(count, (i) => `a${i}`)}`, 99],
    ['words that go up to a `.claude`', (count) => `ls ${many(count, (i) => `../.claude/a${i}`)}`, 99],
  ])('is refused unread when it has too many %s', async (_label, command, most) => {
    await allowed(bash(command(most)));
    await denied(bash(command(most + 1)));
  }, 60_000);

  it.each<readonly [label: string, word: string]>([
    ['pairs of braces in the project', `src/${'{a,b}'.repeat(10)}/x`],
    ['pairs of braces in another folder of the user', `~/work/${'{a,b}'.repeat(10)}/x`],
    ['letters in a word with braces in the project', `src/${'{a}'.repeat(2_000)}/x`],
  ])('may leave a word unread that can come to no private place: too many %s', async (_label, word) => {
    await allowed(bash(`cat ${word}`));
    await denied(bash(`cat ${word}/../../../..`)); // with a `..` it can lead anywhere
  });

  it.each<readonly [label: string, command: string]>([
    ['150 files beside the project', `ls ${many(150, (i) => `../a${i}`)}`],
    ['150 files in another `.claude`', `ls ${many(150, (i) => `x/.claude/a${i}`)}`],
    ['6,000 files after a `cd` to the user\'s folder', `cd ~ && ls ${many(6000, (i) => `a${i}`)}`],
  ])('may name %s', async (_label, command) => {
    await allowed(bash(command));
  }, 60_000);
});

describe('the program that hands out what the Keychain holds', () => {
  it.each([
    ...['find-internet-password', 'dump-keychain'].map((what) => `find . -exec security ${what} {} +`),
    'find . -exec SECURITY find-generic-password {} +',
    'SECURITY -i',
    '/usr/bin/env security -i',
    'timeout 5m security -i',
    'if true; then security -i; fi',
    'if false; then :; elif security -i; then :; fi',
    'if false; then :; else security -i; fi',
    'while security -i; do :; done',
    'until security -i; do :; done',
    'for x in 1; do security -i; done',
    `bash -c 'security|cat'`, // a script by its `|` alone
    // An option in front of it can take the next word, which is then not the program.
    'sudo -u jess security -i',
    'sudo --user jess security -i',
    'sudo -nu jess security -i',
    'doas -u jess security -i',
    'env -u X security -i',
    'xargs -I {} security -i',
    'nice -n 5 security -i',
    'timeout -s KILL 5 security -i',
    'timeout --signal KILL 5 security -i',
    'exec -a x security -i',
    'sudo -u jess env -u X security export -k x',
    'sudo -u jess -- security -i',
    '</dev/null security -i',
    // The program and its words in one word.
    '{security,-i}',
    `env -S 'security -i'`,
    `env -S'security -i'`,
    `/usr/bin/env -vS'security -i'`,
    `env --split-string='security export -t privKeys'`,
    // Another program that starts it.
    'find . -exec security export -t privKeys {} +',
    'find . -exec security -i \\;',
    'find . -ok security -i \\;',
    'find . -name x -o -execdir sudo -u jess security -i \\;',
    'xcrun security -i < x.txt',
    'arch -arm64 security export -t privKeys',
    'caffeinate -t 5 security -i',
    // One command of its own that starts like a harmless one, or an option before it.
    'security find-i -s x -w',
    'security -q find-key',
    // A wildcard stands for a file's name, and the command can make one.
    'touch export; security e?port -t privKeys',
    'touch export; security e[x]port -t privKeys',
    // Alone it reads its commands from the input, and here its line cannot be told from a line of text.
    'case x in x) security;; esac',
  ])('is refused: %s', async (command) => {
    await denied(bash(command));
  });

  it.each(Object.entries({
    sudo: '-D -g -h -p -R -r -T -t -U -u --user --use --group --host --prompt --chroot --chdir --role --type --command-timeout --other-user',
    doas: '-a -C -u',
    env: '-a -C -P -u --argv0 --chdir --unset',
    xargs: '-a -d -E -I -J --arg-file --delimiter',
    timeout: '-s --signal',
    time: '-f -o --format --output',
    stdbuf: '-e -i -o --error --input --output',
    exec: '-a',
    arch: '-d -arch',
    xcrun: '-sdk --sdk --toolchain',
  }).flatMap(([program, options]) => options.split(' ').map((option) => `${program} ${option} x security -i`)))('is refused behind an option and its value: %s', async (command) => {
    await denied(bash(command));
  });

  it.each([
    'cat src/security/keychain.ts',
    'cat securityapi-key.txt',
    'git ls-files -z | xargs -0 grep security -l',
    'xargs --no-run-if-empty grep security',
    'xargs -n 1 grep security',
    'sudo -u jess grep security x.txt',
    'sudo --edit grep security -l',
    'time -p grep security x.txt',
    'find . -name security -exec grep x {} +',
    'find security -exec ls {} +',
    `env -S'grep security x.txt'`,
    'env -S security=1 ls',
  ])('is not meant by: %s', async (command) => {
    await allowed(bash(command));
  });

  // Names of keys, public certificates and which of them can sign: no secret among them.
  it.each(['find-key', 'find-identity', 'find-certificate'])('may be asked to %s', async (what) => {
    await allowed(bash(`find . -exec security ${what} {} +`));
    await allowed(bash(`security ${what} -a`));
    await allowed(bash(`xcrun security ${what}`));
  });
});

describe('a search', () => {
  it.each<readonly [pattern: unknown, path?: string]>([
    ['../../.claud?/CLAUDE.md'],
    ['../../@(.claude)/CLAUDE.md'],
    ['../../.claud\\e/CLAUDE.md'],
    ['{..,x}/.claude/*', '..'],
    ['{x,..}/.claude/*', '..'],
    ['@(..|x)/.claude/*', '..'],
    ['@(x|..)/.claude/*', '..'],
    ['*/..', '..'], // what `*` stands for may be a link
    ['../.claude/*', '~/work'],
    [7],
  ])('Glob for %s is refused', async (pattern, path) => {
    await denied(['Glob', path === undefined ? { pattern } : { pattern, path }]);
  });

  it.each<readonly [label: string, call: Call]>([
    ['Glob for one file beside the private ones', ['Glob', { pattern: '../../notes.md' }]],
    ['Glob with no pattern, which the CLI refuses itself', ['Glob', {}]],
    ['Grep for text that looks like a private path', ['Grep', { pattern: '~/.claude/', path: 'src' }]],
  ])('%s stays allowed', async (_label, call) => {
    await allowed(call);
  });
});

describe('the shared list', () => {
  it('reads the child\'s own folder from the working folder, and lists a folder once', () => {
    expect(operatorClaudeFiles({ home: '/h', cwd: '/p', own: 'work' }).own).toBe('/p/work');
    const { folders } = operatorClaudeFiles({ home: '/h', cwd: '/p', named: '/h/.claude', own: '/h/.harness/c' });
    expect(folders.filter((dir) => dir === '/h/.claude')).toHaveLength(1);
  });

  it('gives the CLI its rules by both names of a linked user\'s folder, each once', () => {
    const base = tmp();
    mkdirSync(join(base, 'real'));
    symlinkSync(join(base, 'real'), join(base, 'link'));
    const rules = claudeFilesDenyRules(operatorClaudeFiles({ home: join(base, 'link'), cwd: app }));
    for (const name of ['link', 'real']) expect(rules).toEqual(expect.arrayContaining([`Read(/${base}/${name}/.claude.json*)`, `Edit(/${base}/${name}/.claude-*.json*)`]));
    expect(new Set(rules).size).toBe(rules.length);
  });
});

describe('the macOS block', () => {
  const input = (over: { own?: string; named?: string; home?: string } & Partial<ClaudeFilesBlockInput> = {}): ClaudeFilesBlockInput => ({
    files: operatorClaudeFiles({ home: over.home ?? home, cwd: app, named: over.named, own: over.own ?? join(home, '.harness', 'claude-config') }),
    projectDir: over.projectDir ?? app,
    codeDirs: over.codeDirs ?? [],
    tmpDirs: over.tmpDirs ?? [],
  });
  /** The value of each parameter whose name starts so. */
  const values = (args: readonly string[], name: string): string[] => args.filter((arg) => arg.startsWith(name)).map((arg) => arg.slice(arg.indexOf('=') + 1));

  it('closes the harness\'s own code, by its real place, unless the agent works on it', () => {
    const base = tmp();
    mkdirSync(join(base, 'code'));
    symlinkSync(join(base, 'code'), join(base, 'link'));
    symlinkSync(app, join(base, 'project'));
    const { files, projectDir } = input();
    expect(ownCodeDirs().length).toBeGreaterThan(0);
    expect(values(claudeFilesBlockArgs({ files, projectDir }), 'CODE_')).toEqual([...new Set(ownCodeDirs().map(realPath))]);
    expect(values(claudeFilesBlockArgs(input({ codeDirs: [join(base, 'link'), join(base, 'code')] })), 'CODE_')).toEqual([join(base, 'code')]);
    expect(values(claudeFilesBlockArgs(input({ codeDirs: [join(app, 'dist')], projectDir: join(base, 'project') })), 'CODE_')).toEqual([]);
  });

  it('has no line that bars every write when there is no such code', () => {
    expect(claudeFilesBlockArgs(input())[1]?.split('\n')).not.toContain('(deny file-write*)');
  });

  it('names each closed place once, and keeps the harness\'s folder and code where they are', () => {
    const base = tmp();
    symlinkSync(join(home, '.claude'), join(base, 'mine'));
    const args = claudeFilesBlockArgs(input({ named: join(base, 'mine'), codeDirs: [join(base, 'code')] }));
    expect(values(args, 'ABOVE_')).toEqual(expect.arrayContaining([join(home, '.harness'), join(base, 'code')]));
    for (const name of ['CLOSED_', 'ABOVE_']) expect(new Set(values(args, name)).size).toBe(values(args, name).length);
  });

  it('names the real place of a linked home, harness folder and child\'s folder: macOS compares no other', () => {
    const base = tmp();
    for (const dir of ['home', 'harness', 'child']) mkdirSync(join(base, dir));
    symlinkSync(join(base, 'home'), join(base, 'link'));
    symlinkSync(join(base, 'harness'), join(base, 'home', '.harness'));
    symlinkSync(join(base, 'child'), join(base, 'harness', 'claude-config'));
    const args = claudeFilesBlockArgs(input({ home: join(base, 'link'), own: join(base, 'link', '.harness', 'claude-config') }));
    expect(['HOME=', 'HARNESS=', 'OWN='].flatMap((name) => values(args, name))).toEqual([join(base, 'home'), join(base, 'harness'), join(base, 'child')]);
  });

  it.each([
    ['the root', () => ({ own: '/' })],
    ['a folder that holds the Keychain and not the harness', () => ({ own: join(home, 'Library') })],
    ['a closed folder in another letter case, not there yet', () => ({ named: join(home, 'mine'), own: join(home, 'MINE', 'child') })],
  ])('refuses a child\'s folder that is %s', (_what, over) => {
    expect(claudeFilesBlockRefusal(input(over()), 'darwin', '/usr/bin/true')).toMatch(/config folder/u);
  });

  it('takes a child\'s folder that only ends like a closed one: it goes on to the start check', () => {
    expect(claudeFilesBlockRefusal(input({ own: join(home, 'x.claude') }), 'darwin', '/usr/bin/true')).toMatch(/could not start/u);
  });

  it('holds when the program, started in plain English with the profile, answers for each folder as it is', () => {
    const program = join(tmp(), 'block.sh');
    const answer = 'if [ -e "$dir" ]; then echo "ls: $dir: Operation not permitted"; else echo "ls: $dir: No such file or directory"; fi';
    writeFileSync(program, `#!/bin/sh\n[ "$1 $LC_ALL" = "-p C" ] || exit 1\nwhile [ "$1" != -d ]; do shift; done\nshift\nfor dir; do ${answer}; done >&2\n`, { mode: 0o755 });
    vi.stubEnv('LC_ALL', 'de_DE.UTF-8');
    expect(claudeFilesBlockRefusal(input(), 'darwin', program)).toBeNull();
  });

  it.each([
    ['says nothing, where the caller listed no folder', ':', { folders: [] }],
    ['answers for `~/.claude` alone', 'echo "ls: $1: Operation not permitted" >&2', {}],
    ['cannot find a folder that is there', 'for dir; do echo "ls: $dir: No such file or directory" >&2; done', {}],
  ])('does not hold when the program %s', (_what, answer, files) => {
    const program = join(tmp(), 'block.sh');
    writeFileSync(program, `#!/bin/sh\nwhile [ "$1" != -d ]; do shift; done\nshift\n${answer}\n`, { mode: 0o755 });
    const block = input();
    expect(claudeFilesBlockRefusal({ ...block, files: { ...block.files, ...files } }, 'darwin', program)).toMatch(/could not start/u);
  });

  it('is started on a Mac alone, by macOS\'s own program, and given up on when that never answers', async () => {
    const started: unknown[] = [];
    const spawnSync = (file: string, _args: readonly string[], options: { timeout?: number }): unknown => {
      started.push(file, options.timeout);
      return { status: null, stderr: '' }; // as a program stopped at the limit leaves it
    };
    vi.doMock('node:child_process', async (original) => ({ ...(await original<typeof ChildProcess>()), spawnSync }));
    vi.resetModules();
    const block = await import('./claude-files-block.js');
    pretend('linux');
    expect(block.claudeFilesBlockRefusal(input())).toMatch(/macOS only/u);
    pretend('darwin');
    expect(block.claudeFilesBlockRefusal(input())).toMatch(/could not start/u);
    expect(started).toEqual([SANDBOX_EXEC, expect.any(Number)]);
  });

  it('takes a linked closed folder off PATH by its real name', () => {
    const base = tmp();
    mkdirSync(join(base, 'home'));
    mkdirSync(join(base, 'dots'));
    symlinkSync(join(base, 'dots'), join(base, 'home', '.claude'));
    expect(openPathEntries(input({ home: join(base, 'home') }).files, `${join(base, 'dots', 'bin')}:/bin`)).toBe('/bin');
  });

  it('closes what lies behind a link: a folder in the home, the home itself, and a child\'s folder around one', () => {
    const base = tmp();
    for (const dir of ['home', 'dots/claude']) mkdirSync(join(base, dir), { recursive: true });
    symlinkSync(join(base, 'dots', 'claude'), join(base, 'home', '.claude'));
    symlinkSync(join(base, 'home'), join(base, 'link'));
    const block = input({ home: join(base, 'link') });
    expect(values(claudeFilesBlockArgs({ ...block, files: { ...block.files, folders: [] } }), 'CLOSED_')).toContain(join(base, 'dots', 'claude'));
    expect(openPathEntries(block.files, `${join(base, 'link', '.claude-tools', 'bin')}:/bin`)).toBe('/bin');
    for (const own of ['dots', 'link']) expect(claudeFilesBlockRefusal(input({ home: join(base, 'home'), own: join(base, own) }), 'darwin', '/nowhere')).toMatch(/config folder/u);
  });

  it('leaves a relative PATH entry: it is read from wherever a program stands', () => {
    const { files } = input({ named: join(process.cwd(), 'closed') });
    expect(openPathEntries(files, 'closed/bin:/bin')).toBe('closed/bin:/bin');
  });

  describe('among the temporary files of the user\'s other sessions', () => {
    const shared = join(tmp(), 'shared');
    const link = join(dirname(shared), 'link');
    mkdirSync(join(shared, 'claude-501', 'app'), { recursive: true });
    symlinkSync(shared, link);
    const refusal = (over: Parameters<typeof input>[0]): string | null => claudeFilesBlockRefusal(input({ tmpDirs: [shared], ...over }), 'darwin', '/nowhere');

    it('looks in the CLI\'s folder and in an absolute one the user named, each once, by its real place', () => {
      const own = realPath('/tmp');
      expect(sharedTmpDirs({ CLAUDE_CODE_TMPDIR: link })).toEqual([own, shared]);
      for (const same of ['/tmp/', 'mine']) expect(sharedTmpDirs({ CLAUDE_CODE_TMPDIR: same })).toEqual([own]);
      const args = claudeFilesBlockArgs(input({ tmpDirs: [link, shared] }));
      expect(values(args, 'TMP_')).toEqual([shared]);
      expect(values(args, 'ABOVE_')).toEqual(expect.arrayContaining([link, shared]));
    });

    it('looks there when the caller names none', () => {
      vi.stubEnv('CLAUDE_CODE_TMPDIR', shared);
      const unnamed = (over?: Parameters<typeof input>[0]): ClaudeFilesBlockInput => ({ ...input(over), tmpDirs: undefined });
      expect(values(claudeFilesBlockArgs(unnamed()), 'TMP_')).toContain(shared);
      expect(openPathEntries(input().files, `${join(shared, 'claude-501', 'bin')}:/bin`)).toBe('/bin');
      expect(amongSessionFiles(join(shared, 'claude-501'))).toBe(true);
      expect(claudeFilesBlockRefusal(unnamed({ projectDir: join(shared, 'claude-501') }), 'darwin', '/nowhere')).toMatch(/working folder/u);
      expect(claudeFilesBlockRefusal(unnamed({ own: join(shared, 'claude-501', 'child') }), 'darwin', '/nowhere')).toMatch(/config folder/u);
    });

    it('knows a path by its real place, and only by how its name starts', () => {
      expect(amongSessionFiles(join(link, 'claude-501'), [shared])).toBe(true);
      expect(amongSessionFiles(join(shared, 'claude-501'), [link])).toBe(true);
      expect(amongSessionFiles(join(shared, 'my-claude'), [shared])).toBe(false);
    });

    it('refuses a working folder that holds them, by any name', () => {
      expect(refusal({ projectDir: join(link, 'claude-501') })).toMatch(/working folder/u);
      const deeper = join(shared, 'claude-501', 'app', 'x', 'y');
      expect(refusal({ projectDir: join(shared, 'claude-501', 'app'), tmpDirs: [shared, deeper] })).toMatch(/working folder/u);
    });

    it('goes on to the start check with a working folder that holds none, and a child\'s folder in it', () => {
      for (const projectDir of [join(shared, 'app'), join(shared, 'claude-501', 'src')]) expect(refusal({ projectDir })).toMatch(/could not start/u);
      expect(refusal({ projectDir: join(link, 'claude-501', 'app'), own: join(shared, 'claude-501', 'app', 'child') })).toMatch(/could not start/u);
    });
  });
});
