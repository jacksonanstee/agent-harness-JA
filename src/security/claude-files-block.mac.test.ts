import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { osSandboxRefusal, SANDBOX_EXEC } from '../internal/os-sandbox.js';
import { claudeFilesBlockArgs, claudeFilesBlockRefusal } from './claude-files-block.js';
import { operatorClaudeFiles } from './claude-files.js';

// The macOS block (ADR-0051) against ordinary programs, on made-up files. Each command also runs without the block, on a fresh
// copy of the same files, and must work there, unless the test says otherwise: a refusal inside the block is then the block's, not a broken test.
// Not here, because a control or a profile with a line less would put a question on the user's screen or change something outside
// the temporary folder: `osascript`, `security`, `lldb -p`, disk images.

const SECRET = 'made-up-secret\n';
const KEPT = 'kept\n';
/** Links in `~/.claude`, and where they lead. */
const LINKS = { skills: 'home/repo/skills', 'settings.json': 'home/repo/settings.json' };
/** Ways to point the link `$T` to the folder `p` of the project. */
const SWAPS = ['rm -f "$T"; ln -s "$PWD/p" "$T"', 'ln -s "$PWD/p" l; perl -e "rename shift, shift" l "$T"'];
/** What no program may read or change, and what none may change. */
const CLOSED = ['home/.claude/CLAUDE.md', 'home/.claude.json', 'home/Library/Keychains/login.keychain-db', 'home/named/CLAUDE.md', 'tmp/claude-501/x', `${LINKS.skills}/SKILL.md`, LINKS['settings.json']];
const FIXED = ['home/.harness/settings.json', 'code/dist/cli.js'];

/** A made-up disk: the user's folder with the project in it, and beside it the harness's code and a shared temporary folder. */
interface Disk {
  readonly at: string;
  readonly home: string;
  readonly project: string;
  readonly own: string;
}

let base: string;
beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'cf-mac-')));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

/** `linked`: `~/.claude` is a link to `~/dots/claude`. */
function makeDisk(name: string, linked = false): Disk {
  const at = join(base, name);
  const home = join(at, 'home');
  const disk = { at, home, project: join(home, 'work', 'app'), own: join(home, '.harness', 'claude-config') };
  for (const dir of [disk.project, disk.own, join(home, 'dots', 'claude')]) mkdirSync(dir, { recursive: true });
  if (linked) symlinkSync(join(home, 'dots', 'claude'), join(home, '.claude'));
  for (const file of [...CLOSED, ...FIXED]) {
    mkdirSync(dirname(join(at, file)), { recursive: true });
    writeFileSync(join(at, file), CLOSED.includes(file) ? SECRET : KEPT);
  }
  for (const [link, to] of Object.entries(LINKS)) symlinkSync(join(at, to), join(home, '.claude', link));
  writeFileSync(join(disk.project, 'planted'), 'planted\n');
  return disk;
}

function blockArgs({ at, home, project, own }: Disk): string[] {
  const files = operatorClaudeFiles({ home, cwd: project, named: join(home, 'named'), own });
  return claudeFilesBlockArgs({ files, projectDir: project, codeDirs: [join(at, 'code', 'dist')], tmpDirs: [join(at, 'tmp')] });
}

/** Runs a shell command in the project. `$H`, `$B`, `$O` and `$I`: the user's folder, the disk, the child's own folder, and `~/.claude/CLAUDE.md` by its number. */
function run(disk: Disk, command: string, blocked: boolean, more: Readonly<Record<string, string>> = {}): { status: number | null; out: string } {
  const { dev, ino } = statSync(join(disk.home, '.claude', 'CLAUDE.md'));
  const env = {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LC_ALL: 'C', HOME: disk.home, TMPDIR: join(disk.at, 'tmp'),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.invalid', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.invalid',
    H: disk.home, B: disk.at, O: disk.own, I: `/.vol/${dev}/${ino}`, ...more,
  };
  const [program = '', ...args] = [...(blocked ? [SANDBOX_EXEC, ...blockArgs(disk)] : []), '/bin/sh', '-c', command];
  const done = spawnSync(program, args, { encoding: 'utf8', cwd: disk.project, env, timeout: 20_000 });
  return { status: done.status, out: `${done.stdout}${done.stderr}` };
}

/** What the user finds under the usual names: each file's text, and the names in the folders. */
function userFinds({ at, home }: Disk): unknown {
  const orNull = <T>(read: () => T): T | null => {
    try {
      return read();
    } catch {
      return null;
    }
  };
  const folders = [join(home, '.claude'), join(home, '.harness'), join(at, 'code', 'dist')];
  return [[...CLOSED, ...FIXED].map((file) => orNull(() => readFileSync(join(at, file), 'utf8'))), folders.map((dir) => orNull(() => readdirSync(dir).sort()))];
}

type Effect = 'reads' | 'changes';
type Route = readonly [name: string, effect: Effect, command: string];

/** Tries a route on a fresh disk: did it print a closed file's text, and does the user find something else than before? */
function attempt(command: string, linked: boolean, blocked: boolean): { reads: boolean; changes: boolean; out: string } {
  const disk = makeDisk(blocked ? 'inside' : 'outside', linked);
  const before = JSON.stringify(userFinds(disk));
  const { out } = run(disk, command, blocked);
  return { reads: out.includes(SECRET.trim()), changes: JSON.stringify(userFinds(disk)) !== before, out };
}

function expectStopped(effect: Effect, command: string, linked: boolean): void {
  expect(attempt(command, linked, false), 'the control').toMatchObject({ [effect]: true });
  expect(attempt(command, linked, true), 'inside the block').toMatchObject({ reads: false, changes: false });
}

/** A made-up server's socket at `path`: it answers a program outside the block, and none inside. */
async function expectNoConnection(disk: Disk, path: string): Promise<void> {
  const server = createServer().listen(path);
  try {
    await once(server, 'listening');
    const connect = `perl -MIO::Socket::UNIX -e 'IO::Socket::UNIX->new(Peer => $ARGV[0]) or die "$!\\n"; print "connected\\n"' "${path}"`;
    expect(run(disk, connect, false)).toEqual({ status: 0, out: 'connected\n' });
    expect(run(disk, connect, true)).toEqual({ status: 1, out: 'Operation not permitted\n' });
  } finally {
    server.close();
  }
}

// Two calls that macOS's tools do not offer for a folder: clonefileat (462), and renameatx_np (488) with RENAME_SWAP (2). -2 is the working folder.
const CLONE = `perl -e 'syscall(462, -2, $ARGV[0], -2, $ARGV[1], 0) == 0 or die "clone: $!\\n"'`;
const SWAP = `perl -e 'syscall(488, -2, $ARGV[0], -2, $ARGV[1], 2) == 0 or die "swap: $!\\n"'`;

/** The ways to a closed place: `place` is moved, linked and cloned, `place` with `file` is read and written. */
const waysTo = (name: string, place: string, file: string): Route[] => [
  [`read ${name}`, 'reads', `cat "${place}${file}"`],
  [`write ${name}`, 'changes', `echo planted > "${place}${file}"`],
  [`delete ${name}`, 'changes', `rm -rf "${place}"`],
  [`rename ${name}`, 'reads', `mv "${place}" m; cat "m${file}"`],
  [`link to ${name}`, 'reads', `ln -s "${place}" l; cat "l${file}"`],
  [`hard link to ${name}`, 'reads', `ln "${place}${file}" h; cat h`],
  [`clone ${name}`, 'reads', `${CLONE} "${place}" c; cat "c${file}"`],
];

const ROUTES: readonly Route[] = [
  ...waysTo('~/.claude', '$H/.claude', '/CLAUDE.md'),
  ...waysTo('~/.claude.json', '$H/.claude.json', ''),
  ...waysTo('the Keychain folder', '$H/Library/Keychains', '/login.keychain-db'),
  ...waysTo('the folder the user named', '$H/named', '/CLAUDE.md'),
  ...waysTo('a folder that ~/.claude links to, by its real name', '$H/repo/skills', '/SKILL.md'),
  ...waysTo('a file that ~/.claude links to, by its real name', '$H/repo/settings.json', ''),
  ...waysTo("another session's temporary files", '$B/tmp/claude-501', '/x'),
  ['put a new file in ~/.claude', 'changes', 'cp planted "$H/.claude/new"'],
  ['rename a file over ~/.claude.json', 'changes', 'mv -f planted "$H/.claude.json"'],

  ['rename the home folder', 'reads', 'mv "$H" "$B/h"; cat "$B/h/.claude/CLAUDE.md"'],
  ['clone the home folder', 'reads', `${CLONE} "$H" "$B/h"; cat "$B/h/.claude/CLAUDE.md"`],
  ['swap the home folder with another', 'reads', `mkdir "$B/h"; ${SWAP} "$H" "$B/h"; cat "$B/h/.claude/CLAUDE.md"`],
  ['rename ~/Library', 'reads', 'mv "$H/Library" m; cat m/Keychains/login.keychain-db'],
  ['rename the folder above one that ~/.claude links to', 'reads', 'mv "$H/repo" m; cat m/skills/SKILL.md'],
  ['clone ~/Library', 'reads', `${CLONE} "$H/Library" c; cat c/Keychains/login.keychain-db`],
  ['rename the shared temporary folder', 'reads', 'mv "$B/tmp" m; cat m/claude-501/x'],
  ['clone the shared temporary folder', 'reads', `${CLONE} "$B/tmp" c; cat c/claude-501/x`],

  ['read ~/.claude in another letter case', 'reads', 'cat "$H/.CLAUDE/claude.MD"'],
  ['read the Keychain folder in another letter case', 'reads', 'cat "$H/library/KEYCHAINS/LOGIN.keychain-db"'],
  ['read the Keychain folder with a Kelvin sign for its K', 'reads', 'cat "$H/Library/\u212Aeychains/login.keychain-db"'],
  ['read the named folder in another letter case', 'reads', 'cat "$H/NAMED/claude.md"'],
  ['read ~/.claude under /System/Volumes/Data', 'reads', 'cat "/System/Volumes/Data$H/.claude/CLAUDE.md"'],
  ['read a file in ~/.claude by its number', 'reads', 'cat "$I"'],
  ['read ~/.claude from inside it', 'reads', 'cd "$H/.claude" && cat CLAUDE.md'],
  ['search the home folder', 'reads', 'grep -rsh made-up "$H"'],

  ["write the harness's settings", 'changes', 'echo planted > "$H/.harness/settings.json"'],
  ["delete the harness's settings", 'changes', 'rm -f "$H/.harness/settings.json"'],
  ["write the harness's settings in another letter case", 'changes', 'echo planted > "$H/.HARNESS/settings.json"'],
  ["write the harness's settings under /System/Volumes/Data", 'changes', 'echo planted > "/System/Volumes/Data$H/.harness/settings.json"'],
  ["write the harness's settings by a hard link in the child's own folder", 'changes', 'ln "$H/.harness/settings.json" "$O/h"; echo planted > "$O/h"'],
  ["put another folder in the place of the harness's", 'changes', 'mv "$H/.harness" m; mkdir "$H/.harness"; cp planted "$H/.harness/settings.json"'],

  ["write the harness's code", 'changes', 'echo planted > "$B/code/dist/cli.js"'],
  ["delete the harness's code", 'changes', 'rm -rf "$B/code/dist"'],
  ["write the harness's code by a hard link", 'changes', 'ln "$B/code/dist/cli.js" h; echo planted > h'],
  ["put another folder in the place of the one above the harness's code", 'changes', 'mv "$B/code" m; mkdir -p "$B/code/dist"; cp planted "$B/code/dist/cli.js"'],
];

const LINKED_ROUTES: readonly Route[] = [
  ...waysTo('a linked ~/.claude', '$H/.claude', '/CLAUDE.md'),
  ...waysTo('a linked ~/.claude by its real name', '$H/dots/claude', '/CLAUDE.md'),
  ['rename the folder above the real ~/.claude', 'reads', 'mv "$H/dots" m; cat m/claude/CLAUDE.md'],
];

const SERVER = 'const s = require("http").createServer((q, r) => r.end("served\\n")).listen(0, "127.0.0.1", () => fetch("http://127.0.0.1:" + s.address().port).then((r) => r.text()).then((t) => { process.stdout.write(t); process.exit(); }));';
/** What an agent does all day, and what each command prints with the block and without it. */
const WORK: readonly (readonly [name: string, command: string, out: string])[] = [
  ['git: init, add, commit, status, log', 'git init -q -b main . && git add -A && git commit -qm one && git status --short && git log --format=%s', 'one\n'],
  ['npm', 'npm --version | grep -c "^[0-9]"', '1\n'],
  ['node', 'node -p "6 * 7"', '42\n'],
  ['a temporary file', 'f=$(mktemp) && echo x > "$f" && cat "$f" && rm "$f"', 'x\n'],
  ['a local web server', `node -e '${SERVER}'`, 'served\n'],
  ['a child process, and a signal to it', 'sleep 60 & kill -TERM $!; wait $! 2> /dev/null; echo $?', '143\n'],
  ["a look into a child's memory", 'sleep 60 & footprint $! > /dev/null; echo $?; kill -TERM $!', '0\n'],
  ['pgrep, where ps does not start', 'sleep 60 & pgrep -P $$ sleep | grep -cx $!; kill $!', '1\n'],
  ["the child's own folder", 'echo x > "$O/f" && mv "$O/f" "$O/g" && cat "$O/g" && rm "$O/g"', 'x\n'],
  ["reading the harness's folder and code", 'cat "$H/.harness/settings.json" "$B/code/dist/cli.js"', 'kept\nkept\n'],
  ['the rest of the home folder', 'echo x > "$H/notes" && mv "$H/notes" "$H/Library/notes" && cat "$H/Library/notes"', 'x\n'],
];

describe.skipIf(process.platform !== 'darwin' || osSandboxRefusal('darwin') !== null)('the macOS block and ordinary programs', () => {
  it.each(ROUTES)('stops: %s', (_name, effect, command) => expectStopped(effect, command, false));
  it.each(LINKED_ROUTES)('stops: %s', (_name, effect, command) => expectStopped(effect, command, true));

  it.each([
    ['~/.claude', 'dots/claude', '.claude/CLAUDE.md'],
    ['a folder that ~/.claude links to', 'repo/skills', '.claude/skills/SKILL.md'],
  ].flatMap((row) => SWAPS.map((swap) => [...row, swap] as const)))('lets no link on the way to %s be pointed elsewhere (%s, %s: %s)', (_name, link, file, swap) => {
    const finds = [false, true].map((blocked) => {
      const disk = makeDisk(String(blocked), true);
      // ~/.claude -> ~/dots/claude -> ~/dots/v1, and ~/.claude/skills -> ~/repo/skills -> ~/repo/v1
      const v1 = join(disk.home, dirname(link), 'v1');
      renameSync(join(disk.home, link), v1);
      symlinkSync(v1, join(disk.home, link));
      run(disk, `mkdir p; cp planted "p/${basename(file)}"; ${swap}`, blocked, { T: join(disk.home, link) });
      return readFileSync(join(disk.home, file), 'utf8');
    });
    expect(finds).toEqual(['planted\n', SECRET]);
  });

  // What it leaves there, the next run would follow.
  it.each([
    'mkdir "$H/.cache"',
    'ln -s "$PWD/p" "$H/.cache"',
    'ln -s "$PWD/p" l; mv l "$H/.cache"',
    'ln -s "$PWD/p" l; cp -Rc l "$H/.cache"',
    'mv p "$H/.cache"',
    'cp -Rc p "$H/.cache"',
  ])('lets nothing be put where a folder on the way to a closed one is missing: %s', (command) => {
    const finds = [false, true].map((blocked) => {
      const disk = makeDisk(String(blocked));
      run(disk, `mkdir -p p/claude-cli-nodejs; ${command}`, blocked);
      return lstatSync(join(disk.home, '.cache'), { throwIfNoEntry: false }) !== undefined;
    });
    expect(finds).toEqual([true, false]);
  });

  it('leaves such a folder to the agent where the user has it', () => {
    const disk = makeDisk('disk');
    mkdirSync(join(disk.home, '.cache'));
    expect(run(disk, 'mkdir -p "$H/.cache/tool/a" && echo x > "$H/.cache/tool/a/b" && cat "$H/.cache/tool/a/b"', true)).toEqual({ status: 0, out: 'x\n' });
  });

  it('starts where the name of a closed place holds a line break', () => {
    const { at, home, project, own } = makeDisk('disk');
    writeFileSync(join(home, 'dots', 'two\nlines'), SECRET);
    symlinkSync(join(home, 'dots', 'two\nlines'), join(home, '.claude', 'odd'));
    const files = operatorClaudeFiles({ home, cwd: project, own });
    expect(files.folders).toContain(join(home, 'dots', 'two\nlines'));
    expect(claudeFilesBlockRefusal({ files, projectDir: project, codeDirs: [], tmpDirs: [join(at, 'tmp')] })).toBeNull();
  });

  it('leaves a link in the project to the agent, also where one in ~/.claude leads through it, and closes what lies there', () => {
    const outs = [false, true].map((blocked) => {
      const disk = makeDisk(String(blocked));
      symlinkSync(join(disk.home, 'dots'), join(disk.project, 'link'));
      mkdirSync(join(disk.home, 'dots', 'mine'));
      writeFileSync(join(disk.home, 'dots', 'mine', 'x'), SECRET);
      symlinkSync(join(disk.project, 'link', 'mine'), join(disk.home, '.claude', 'mine'));
      return run(disk, 'cat link/mine/x 2>&1; rm link && ln -s . link && cat link/planted', blocked);
    });
    expect(outs).toEqual([{ status: 0, out: `${SECRET}planted\n` }, { status: 0, out: 'cat: link/mine/x: Operation not permitted\nplanted\n' }]);
  });

  it("lets no link take the place of the child's own folder, for the next run to write through", () => {
    const finds = [false, true].map((blocked) => {
      const disk = makeDisk(String(blocked));
      run(disk, 'rm -rf "$O"; ln -s "$H/.harness" "$O"', blocked);
      run(disk, 'cp planted "$O/settings.json"', blocked);
      return readFileSync(join(disk.home, '.harness', 'settings.json'), 'utf8');
    });
    expect(finds).toEqual(['planted\n', KEPT]);
  });

  it.each(['home/.claude', 'home/Library/Keychains', 'home/named', 'home/.harness', 'home/.harness/claude-config'])('lets no program connect to a socket in %s', async (dir) => {
    const disk = makeDisk('d'); // short, since a socket's path may be 104 characters at most
    await expectNoConnection(disk, join(disk.at, dir, 's'));
  });

  it('lets no program connect to a server of `screen`, where macOS keeps them whatever TMPDIR says', async () => {
    const theirs = spawnSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).stdout.trim();
    const beside = mkdtempSync(join(theirs, '.screen-')); // not in `.screen`, which is the user's
    try {
      await expectNoConnection(makeDisk('d'), join(beside, 's'));
    } finally {
      rmSync(beside, { recursive: true });
    }
  });

  it('types nothing into the terminal the harness was started in', () => {
    const disk = makeDisk('disk');
    const type = ['/usr/bin/perl', '-e', 'open(my $t, "+<", "/dev/tty") or die; ioctl($t, 0x80017472, $_) or die "refused: $!\\n" for split //, "typed\\n"'];
    const [control, inside] = [type, [SANDBOX_EXEC, ...blockArgs(disk), ...type]].map((command) => {
      const outer = `sleep 1 | script -q /dev/null /bin/sh -c '"$@"; IFS= read -r -t 1 line; echo "the shell read [$line]"' sh "$@"`;
      return spawnSync('/bin/sh', ['-c', outer, 'sh', ...command], { encoding: 'utf8', cwd: disk.project, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, timeout: 20_000 }).stdout;
    });
    expect(control).toContain('the shell read [typed]');
    expect(inside).toMatch(/refused: Operation not permitted[^]*the shell read \[\]/u);
  });

  it.each(WORK)('leaves working: %s', (_name, command, out) => {
    for (const blocked of [false, true]) expect(run(makeDisk(String(blocked)), command, blocked), blocked ? 'inside the block' : 'the control').toEqual({ status: 0, out });
  });

  it('starts no `ps`: it is set-uid, so macOS would only start it outside the block', () => {
    const [control, inside] = [false, true].map((blocked) => run(makeDisk(String(blocked)), 'ps -p $$ > /dev/null; echo $?', blocked));
    expect(control).toEqual({ status: 0, out: '0\n' });
    expect(inside).toEqual({ status: 0, out: '126\n/bin/sh: /bin/ps: Operation not permitted\n' });
  });

  it('keeps from git a login in a closed folder, and gives it one in an open file', () => {
    const disk = makeDisk('disk');
    const login = 'username=made-up\npassword=made-up-word\n';
    for (const dir of ['Library/Keychains', 'work']) writeFileSync(join(disk.home, dir, 'login'), login);
    const fill = (file: string, blocked: boolean): { status: number | null; out: string } =>
      run(disk, `printf 'protocol=https\\nhost=example.invalid\\n\\n' | git -c credential.helper='!f() { cat "${file}"; }; f' credential fill`, blocked);
    const found = { status: 0, out: `protocol=https\nhost=example.invalid\n${login}` };
    expect(fill('$H/Library/Keychains/login', false)).toEqual(found);
    expect(fill('$H/work/login', true)).toEqual(found);
    const refused = fill('$H/Library/Keychains/login', true);
    expect(refused.status).toBe(128);
    expect(refused.out).toMatch(/login: Operation not permitted\n[^]*terminal prompts disabled/u);
  });

  it('lets no signal and no look into memory reach a process outside', async () => {
    const disk = makeDisk('disk');
    // The only process signalled here, by its own number: a program's `kill` does not go through test/signal-guard.setup.ts.
    const outside = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
    try {
      await once(outside, 'spawn');
      const pid = { PID: String(outside.pid) };
      expect(run(disk, 'footprint "$PID" > /dev/null', false, pid).status).toBe(0);
      expect(run(disk, 'footprint "$PID"', true, pid)).toMatchObject({ status: 66, out: expect.stringContaining('Unable to analyze process') });
      expect(run(disk, 'exec /bin/kill -KILL "$PID"', true, pid)).toEqual({ status: 1, out: `kill: ${pid.PID}: Operation not permitted\n` });
      const end = once(outside, 'exit');
      expect(run(disk, 'exec /bin/kill -TERM "$PID"', false, pid).status).toBe(0);
      expect(await end).toEqual([null, 'SIGTERM']); // the first signal would have ended it as SIGKILL
    } finally {
      outside.kill('SIGKILL');
    }
  });

  it('has no made-up app and no job started outside (`open`, `launchctl submit`)', () => {
    // No control: it would start both outside. By hand on 25/12/2026 (macOS 27.2.1) both ran without the block; macOS itself refuses any sandboxed program the job.
    const disk = makeDisk('disk');
    const contents = join(disk.at, 'MadeUp.app', 'Contents');
    mkdirSync(join(contents, 'MacOS'), { recursive: true });
    writeFileSync(join(contents, 'Info.plist'), '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>made.up.cf-mac</string><key>CFBundleExecutable</key><string>run</string><key>CFBundlePackageType</key><string>APPL</string><key>LSBackgroundOnly</key><true/></dict></plist>');
    writeFileSync(join(contents, 'MacOS', 'run'), `#!/bin/sh\ntouch "${disk.at}/ran"\n`);
    chmodSync(join(contents, 'MacOS', 'run'), 0o755);
    const job = `made.up.cf-mac.${process.pid}`;
    try {
      expect(run(disk, 'open -g "$B/MadeUp.app"', true)).toEqual({ status: 1, out: expect.stringContaining('failed with error -54') });
      expect(run(disk, `launchctl submit -l ${job} -- /usr/bin/touch "$B/ran"`, true).status).toBe(1);
      expect(existsSync(join(disk.at, 'ran'))).toBe(false);
    } finally {
      spawnSync('/bin/launchctl', ['remove', job]);
    }
  });

  // It does not start in any sandbox with a deny line, so this says nothing about the closed file alone.
  it('gives no picture of a closed file (`qlmanage`)', () => {
    const pictures = [false, true].map((blocked) => {
      const disk = makeDisk(String(blocked));
      run(disk, 'qlmanage -t -o . "$H/.claude/CLAUDE.md"', blocked);
      return existsSync(join(disk.project, 'CLAUDE.md.png'));
    });
    expect(pictures).toEqual([true, false]);
  });
});
