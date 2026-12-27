import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { osSandboxRefusal, SANDBOX_EXEC } from '../internal/os-sandbox.js';
import { type ClaudeFilesBlockInput, claudeFilesBlockArgs, claudeFilesBlockRefusal, openPathEntries, sharedTmpDirs } from './claude-files-block.js';
import { operatorClaudeFiles } from './claude-files.js';

let base: string;
let home: string;
let project: string;
beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'cf-block-')));
  home = join(base, 'home');
  project = join(home, 'work', 'app');
  for (const dir of [join(home, '.claude'), join(home, '.harness', 'claude-config'), project, join(base, 'code')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, '.claude', 'CLAUDE.md'), 'made-up\n');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

const input = (over: { own?: string; named?: string; codeDirs?: string[]; projectDir?: string; home?: string; tmpDirs?: string[] } = {}): ClaudeFilesBlockInput => ({
  files: operatorClaudeFiles({ home: over.home ?? home, cwd: project, named: over.named, own: over.own ?? join(home, '.harness', 'claude-config') }),
  projectDir: over.projectDir ?? project,
  codeDirs: over.codeDirs ?? [],
  tmpDirs: over.tmpDirs ?? [join(base, 'tmp')],
});

/** The profile's text, and its parameters as a map. */
const parts = (args: readonly string[]): { profile: string; params: Record<string, string> } => ({
  profile: args[1] ?? '',
  params: Object.fromEntries(args.slice(2).filter((arg) => arg !== '-D').map((arg) => [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)])),
});

/** What the user's other Claude sessions keep in a shared temporary folder, and a tmux server's socket, as the profile names them. */
const sessions = '(regex (string-append "^" (regex-quote (param "TMP_0")) "/([cC][lL][aA][uU][dD][eE]|[cC][cC]-|[tT][mM][uU][xX]-)"))';

describe('claudeFilesBlockArgs', () => {
  it('is the whole profile, inline, every path a parameter', () => {
    const args = claudeFilesBlockArgs(input({ codeDirs: [join(base, 'code')] }));
    expect(args[0]).toBe('-p');
    const { profile, params } = parts(args);
    const configs = '(regex (string-append "^" (regex-quote (param "HOME")) "/\\\\.[cC][lL][aA][uU][dD][eE]"))';
    const closed = `(require-any ${[0, 1, 2, 3, 4, 5, 6, 7, 8].map((n) => `(subpath (param "CLOSED_${n}"))`).join(' ')})`;
    const screen = '(regex #"^/private/var/folders/[^/]+/[^/]+/T/\\.[sS][cC][rR][eE][eE][nN]")';
    expect(profile.split('\n')).toEqual([
      '(version 1)',
      '(allow default)',
      `(deny file-read* file-write* ${sessions})`,
      `(deny network-outbound (remote unix-socket ${sessions}))`,
      `(deny file-read* file-write* ${configs})`,
      `(deny network-outbound (remote unix-socket ${configs}))`,
      `(deny file-read* file-write* ${closed})`,
      `(deny network-outbound (remote unix-socket ${closed}))`,
      `(deny file-read* file-write* ${screen})`,
      `(deny network-outbound (remote unix-socket ${screen}))`,
      '(deny file-write* (require-all (subpath (param "HARNESS")) (require-not (subpath (param "OWN")))))',
      '(deny network-outbound (remote unix-socket (subpath (param "HARNESS"))))',
      '(deny file-write* (subpath (param "CODE_0")))',
      expect.stringMatching(/^\(deny file-write-create file-write-unlink file-clone( \(literal \(param "ABOVE_\d+"\)\))+\)$/),
      '(deny file-write-unlink (regex #"^/private/var/folders/[^/]+/[^/]+/T$"))',
      '(deny job-creation)',
      '(deny file-mount)',
      '(deny lsopen)',
      '(deny appleevent-send)',
      '(deny signal)',
      '(allow signal (target same-sandbox))',
      '(deny mach-priv-task-port)',
      '(allow mach-priv-task-port (target same-sandbox))',
      '(deny system-debug)',
      '(deny file-ioctl (ioctl-command TIOCSTI))',
    ]);
    expect(profile).not.toContain(base);
    expect(params).toMatchObject({ HOME: home, HARNESS: join(home, '.harness'), OWN: join(home, '.harness', 'claude-config'), CODE_0: join(base, 'code'), CLOSED_0: join(home, '.claude'), TMP_0: join(base, 'tmp') });
    expect(Object.values(params)).toContain(join(home, 'Library', 'Keychains'));
  });

  it('names the real place of a linked folder and of a linked .claude.json, and keeps the links where they are', () => {
    mkdirSync(join(base, 'dots', 'claude'), { recursive: true });
    writeFileSync(join(base, 'dots', 'global.json'), '{}');
    rmSync(join(home, '.claude'), { recursive: true });
    symlinkSync(join(base, 'dots', 'claude'), join(home, '.claude'));
    symlinkSync(join(base, 'dots', 'global.json'), join(home, '.claude.json'));
    const { params } = parts(claudeFilesBlockArgs(input()));
    const closed = Object.entries(params).filter(([name]) => name.startsWith('CLOSED_')).map(([, value]) => value);
    const above = Object.entries(params).filter(([name]) => name.startsWith('ABOVE_')).map(([, value]) => value);
    expect(closed).toEqual(expect.arrayContaining([join(base, 'dots', 'claude'), join(base, 'dots', 'global.json')]));
    expect(above).toEqual(expect.arrayContaining([join(home, '.claude'), join(home, '.claude.json'), join(base, 'dots'), home, base]));
    expect(above).not.toContain('/');
  });

  it("leaves the harness's own code to the hook where the agent works on it, and has no line for none", () => {
    expect(parts(claudeFilesBlockArgs(input({ codeDirs: [join(project, 'dist')] }))).profile).not.toContain('CODE_');
    expect(parts(claudeFilesBlockArgs(input({ codeDirs: [join(home, 'work', 'app-2')] }))).params).toMatchObject({ CODE_0: join(home, 'work', 'app-2') });
  });
});

describe('the shared temporary folders', () => {
  const tmpParams = (env: NodeJS.ProcessEnv): unknown[] => {
    const { params } = parts(claudeFilesBlockArgs({ ...input(), tmpDirs: sharedTmpDirs(env) }));
    return Object.entries(params).filter(([name]) => name.startsWith('TMP_')).map(([, path]) => path);
  };

  it("are the CLI's own, and the one the user's sessions are told to use", () => {
    expect(tmpParams({})).toEqual([realpathSync.native('/tmp')]);
    expect(tmpParams({ CLAUDE_CODE_TMPDIR: '' })).toEqual([realpathSync.native('/tmp')]);
    expect(tmpParams({ CLAUDE_CODE_TMPDIR: base })).toEqual([realpathSync.native('/tmp'), base]);
    expect(tmpParams({ CLAUDE_CODE_TMPDIR: '/tmp/' })).toEqual([realpathSync.native('/tmp')]);
    expect(tmpParams({ XDG_RUNTIME_DIR: base })).toEqual([realpathSync.native('/tmp'), base]);
    expect(tmpParams({ XDG_RUNTIME_DIR: 'run' })).toEqual([realpathSync.native('/tmp')]);
    expect(tmpParams({ CLAUDE_CODE_TMPDIR: base, XDG_RUNTIME_DIR: home })).toEqual([realpathSync.native('/tmp'), base, home]);
  });

  it('leave the project open where it lies among their files, and nothing where it holds them', () => {
    const among = parts(claudeFilesBlockArgs(input({ projectDir: join(base, 'tmp', 'claude-501', 'app') }))).profile.split('\n');
    const filter = `(require-all ${sessions} (require-not (subpath (param "PROJECT"))))`;
    expect(among.slice(2, 5)).toEqual([
      `(deny file-read* file-write* ${filter})`,
      `(deny network-outbound (remote unix-socket ${filter}))`,
      expect.stringMatching(/^\(allow file-read-metadata( \(literal \(param "UP_\d+"\)\))+\)$/),
    ]);
    expect(parts(claudeFilesBlockArgs(input({ projectDir: join(base, 'tmp', 'claude-501', 'app') }))).params).toMatchObject({ PROJECT: join(base, 'tmp', 'claude-501', 'app'), UP_0: join(base, 'tmp', 'claude-501') });
    for (const projectDir of [join(base, 'tmp'), base, '/']) expect(parts(claudeFilesBlockArgs(input({ projectDir }))).profile).not.toMatch(/PROJECT|UP_/);
  });
});

describe('claudeFilesBlockRefusal', () => {
  it('is macOS only', () => {
    expect(claudeFilesBlockRefusal(input(), 'linux')).toMatch(/macOS only \(this is linux\)/);
  });

  it.each([
    ['one of the files the block closes', () => ({ own: join(home, '.claude') })],
    ['inside one', () => ({ own: join(home, '.claude', 'x') })],
    ['around one', () => ({ own: home })],
    ['beside ~/.claude under a name the block closes', () => ({ own: join(home, '.Claude-harness') })],
    ["the harness's whole folder", () => ({ own: join(home, '.harness') })],
    ['inside the folder CLAUDE_CONFIG_DIR named', () => ({ named: join(home, 'mine'), own: join(home, 'mine', 'child') })],
    ["among the user's other sessions' temporary files", () => ({ own: join(base, 'tmp', 'claude-501', 'child') })],
  ])("refuses a child's folder that is %s: the block would open or break it", (_what, over) => {
    expect(claudeFilesBlockRefusal(input(over()), 'darwin')).toMatch(/config folder/);
  });

  it('refuses a home at the root, and one whose links never end', () => {
    expect(claudeFilesBlockRefusal(input({ home: '/', own: join(base, 'child') }), 'darwin')).toMatch(/root/);
    rmSync(join(home, '.claude'), { recursive: true });
    symlinkSync(join(home, '.claude'), join(home, '.claude'));
    expect(claudeFilesBlockRefusal(input(), 'darwin')).toMatch(/could not be followed/);
  });

  it('refuses where macOS does not start it: no program there, one that starts nothing, and one that starts the command without the block', () => {
    const bare = join(base, 'bare.sh');
    writeFileSync(bare, '#!/bin/sh\nwhile [ "$1" != /bin/ls ]; do shift; done\nexec "$@"\n', { mode: 0o755 });
    for (const program of [join(base, 'missing'), '/usr/bin/true', bare]) expect(claudeFilesBlockRefusal(input(), 'darwin', program)).toMatch(/could not start/);
  });

  it('refuses an answer about another folder, one from a program that was killed, and none at all where the caller listed no folder', () => {
    const answering = (name: string, before: string, after: string): string => {
      const path = join(base, name);
      writeFileSync(path, `#!/bin/sh\nwhile [ "$1" != /bin/ls ]; do shift; done\nshift 2\nfor dir; do echo "ls: ${before}$dir: Operation not permitted" >&2; done\n${after}\n`, { mode: 0o755 });
      return path;
    };
    expect(claudeFilesBlockRefusal(input(), 'darwin', answering('right', '', 'exit 1'))).toBeNull();
    expect(claudeFilesBlockRefusal(input(), 'darwin', answering('other', '/other', 'exit 1'))).toMatch(/could not start/);
    // `ls` names what it could look at.
    expect(claudeFilesBlockRefusal(input(), 'darwin', answering('shown', '', 'echo "$1"; exit 1'))).toMatch(/could not start/);
    // A write past the file size limit ends the shell by a signal.
    expect(claudeFilesBlockRefusal(input(), 'darwin', answering('killed', '', 'ulimit -f 0; echo x > "$0.out"'))).toMatch(/could not start/);
    const none = { ...input(), files: { ...input().files, folders: [] } };
    expect(claudeFilesBlockRefusal(none, 'darwin', join(base, 'missing'))).toMatch(/could not start/);
  });

  it('refuses where the block holds for the folders and not for ~/.claude.json, by whatever name that file really has', () => {
    const open = join(base, 'open.sh');
    writeFileSync(open, '#!/bin/sh\nwhile [ "$1" != /bin/ls ]; do shift; done\nshift 2\nfor path; do case "$path" in *.json) echo "$path";; *) echo "ls: $path: Operation not permitted" >&2;; esac; done\nexit 1\n', { mode: 0o755 });
    writeFileSync(join(home, '.claude.json'), '{}');
    expect(claudeFilesBlockRefusal(input(), 'darwin', open)).toMatch(/could not start/);
    renameSync(join(home, '.claude.json'), join(base, 'global.json'));
    symlinkSync(join(base, 'global.json'), join(home, '.claude.json'));
    expect(claudeFilesBlockRefusal(input(), 'darwin', open)).toMatch(/could not start/);
  });

  it("refuses a working folder that is itself one of the user's sessions' folders, which the block would have to leave open", () => {
    for (const name of ['claude-501', 'CLAUDE-host', 'cc-socks']) {
      const projectDir = join(base, 'tmp', name);
      mkdirSync(projectDir, { recursive: true });
      expect(claudeFilesBlockRefusal(input({ projectDir }), 'darwin', '/nowhere')).toBe("the working folder holds the temporary files of the user's other Claude sessions");
      expect(claudeFilesBlockRefusal(input({ projectDir: join(projectDir, 'app') }), 'darwin', '/nowhere')).toContain('could not start');
    }
  });

  it('refuses the two folders in there that hold every session, or every session of one project', () => {
    for (const name of ['s', '-Users-jess-work']) {
      const projectDir = join(base, 'tmp', 'claude-501', name);
      expect(claudeFilesBlockRefusal(input({ projectDir }), 'darwin', '/nowhere')).toBe("the working folder holds the temporary files of the user's other Claude sessions");
      expect(claudeFilesBlockRefusal(input({ projectDir: join(projectDir, 'one') }), 'darwin', '/nowhere')).toContain('could not start');
    }
  });

  it('refuses a working folder that the block closes, and works in one that only holds such a folder', () => {
    for (const dir of [['.claude', 'x'], ['.Claude-work', 'app'], ['Library', 'Keychains'], ['mine', 'app']]) {
      const projectDir = join(home, ...dir);
      expect(claudeFilesBlockRefusal(input({ named: join(home, 'mine'), projectDir }), 'darwin', '/nowhere')).toBe('the working folder lies among the files the agent must not reach');
    }
    expect(claudeFilesBlockRefusal(input({ projectDir: home }), 'darwin', '/nowhere')).toContain('could not start');
  });

  it("takes the child's folder inside a project that lies among those temporary files", () => {
    const projectDir = join(base, 'tmp', 'claude-501', 'app');
    expect(claudeFilesBlockRefusal(input({ projectDir, own: join(projectDir, 'child') }), 'darwin', '/nowhere')).toContain('could not start');
  });
});

describe('openPathEntries', () => {
  it('drops an entry inside a closed folder, by any of its names, and keeps the rest in order', () => {
    symlinkSync(join(home, '.claude'), join(base, 'link'));
    const { files } = input();
    expect(openPathEntries(files, [join(home, '.claude', 'bin'), '/usr/bin', join(base, 'link', 'bin'), 'node_modules/.bin', '', '/bin'].join(':'))).toBe('/usr/bin:node_modules/.bin::/bin');
  });

  it("drops one the block closes by name, one among the other sessions' files, and one whose links never end", () => {
    symlinkSync(join(base, 'loop'), join(base, 'loop'));
    const path = [join(home, '.claude-tools', 'bin'), join(base, 'tmp', 'claude-501', 'bin'), join(base, 'loop', 'bin'), '/bin'].join(':');
    expect(openPathEntries(input().files, path, [join(base, 'tmp')])).toBe('/bin');
  });
});

describe.skipIf(process.platform !== 'darwin' || osSandboxRefusal('darwin') !== null)('the real block, on made-up files', () => {
  const run = (block: ClaudeFilesBlockInput, command: string, ...args: string[]): { status: number | null; out: string } => {
    const done = spawnSync(SANDBOX_EXEC, [...claudeFilesBlockArgs(block), command, ...args], { encoding: 'utf8', cwd: block.projectDir, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, timeout: 10_000 });
    return { status: done.status, out: `${done.stdout}${done.stderr}` };
  };
  const inBlock = (command: string, ...args: string[]): { status: number | null; out: string } => run(input(), command, ...args);

  it('starts, by its own check', () => {
    expect(claudeFilesBlockRefusal(input())).toBeNull();
  });

  it('starts where a closed folder is a link, leads nowhere, or has a file above it', () => {
    mkdirSync(join(base, 'dots', 'logs'), { recursive: true });
    mkdirSync(join(home, '.cache'));
    symlinkSync(join(base, 'dots', 'logs'), join(home, '.cache', 'claude-cli-nodejs'));
    writeFileSync(join(home, 'Library'), 'a file');
    expect(claudeFilesBlockRefusal(input())).toBeNull();
    rmSync(join(home, '.claude'), { recursive: true });
    symlinkSync(join(base, 'gone'), join(home, '.claude'));
    expect(claudeFilesBlockRefusal(input())).toBeNull();
  });

  it('closes `.claude`, `.claude.json` and what the CLI keeps beside them, in any letter case, with no folder listed', () => {
    const files = { ...input().files, folders: [] };
    for (const name of ['.claude.json', '.claude.json.backup', '.claude.json.lock', '.claude-custom-oauth.json', join('.claude', 'CLAUDE.md')]) {
      writeFileSync(join(home, name), 'made-up\n');
      for (const path of [join(home, name), join(home, name.toUpperCase())]) {
        expect(run({ ...input(), files }, '/bin/cat', path), path).toEqual({ status: 1, out: `cat: ${path}: ${existsSync(path) ? 'Operation not permitted' : 'No such file or directory'}\n` });
      }
    }
  });

  it('refuses a program the user\'s file, which the same program reads without the block', () => {
    const file = join(home, '.claude', 'CLAUDE.md');
    expect(spawnSync('/bin/cat', [file], { encoding: 'utf8' }).stdout).toBe('made-up\n');
    expect(inBlock('/bin/cat', file)).toEqual({ status: 1, out: `cat: ${file}: Operation not permitted\n` });
  });

  it("lets it work in the project and in the child's own folder", () => {
    expect(inBlock('/usr/bin/touch', join(project, 'a'), join(home, '.harness', 'claude-config', 'b'))).toEqual({ status: 0, out: '' });
    expect(inBlock('/usr/bin/touch', join(home, '.harness', 'settings.json')).status).toBe(1);
  });

  it("closes the user's other sessions' temporary files, and works in a project that lies among them", () => {
    const theirs = join(base, 'tmp', 'claude-501');
    const app = join(theirs, 'scratch', 'app');
    mkdirSync(app, { recursive: true });
    writeFileSync(join(theirs, 'task.output'), 'theirs\n');
    writeFileSync(join(app, 'mine'), 'mine\n');
    writeFileSync(join(base, 'tmp', 'plain'), 'plain\n');
    expect(inBlock('/bin/cat', join(theirs, 'task.output'))).toEqual({ status: 1, out: `cat: ${join(theirs, 'task.output')}: Operation not permitted\n` });
    expect(inBlock('/bin/cat', join(base, 'tmp', 'plain'))).toEqual({ status: 0, out: 'plain\n' });
    const among = input({ projectDir: app });
    expect(claudeFilesBlockRefusal(among)).toBeNull();
    expect(run(among, '/bin/cat', 'mine')).toEqual({ status: 0, out: 'mine\n' });
    expect(run(among, process.execPath, '-p', 'fs.realpathSync(".")')).toEqual({ status: 0, out: `${app}\n` });
    expect(run(among, '/bin/ls', theirs).status).toBe(1);
    expect(run(among, '/bin/cat', join(theirs, 'task.output')).status).toBe(1);
    expect(run(input({ projectDir: join(base, 'tmp') }), '/bin/cat', 'claude-501/task.output', 'plain')).toEqual({ status: 1, out: 'plain\ncat: claude-501/task.output: Operation not permitted\n' });
  });

  it("closes their sockets too, which a refusal of the file does not", async () => {
    // Short, since a socket's path may be 104 characters at most.
    const tmp = realpathSync.native(mkdtempSync('/tmp/cfb-'));
    const talk = 'const [mode, ...paths] = process.argv.slice(1); const net = require("node:net");'
      + 'if (mode === "serve") Promise.all(paths.map((path) => new Promise((up) => net.createServer((c) => c.end("ANSWER")).listen(path, up)))).then(() => console.log("up"));'
      + 'else net.connect(paths[0]).on("data", (d) => console.log(String(d))).on("error", (e) => console.log(e.code));';
    const theirs = join(tmp, 'cc-socks', 's');
    const other = join(tmp, 'other', 's');
    const app = join(tmp, 'claude-501', 'app');
    for (const dir of ['cc-socks', 'other', 'claude-501/app']) mkdirSync(join(tmp, dir), { recursive: true });
    const server = spawn(process.execPath, ['-e', talk, 'serve', theirs, other, join(app, 's')], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await once(server.stdout, 'data');
      const ask = (path: string): string => run(input({ tmpDirs: [tmp], projectDir: app }), process.execPath, '-e', talk, 'ask', path).out;
      expect(spawnSync(process.execPath, ['-e', talk, 'ask', theirs], { encoding: 'utf8' }).stdout).toBe('ANSWER\n');
      expect([ask(theirs), ask(other), ask(join(app, 's'))]).toEqual(['EPERM\n', 'ANSWER\n', 'ANSWER\n']);
    } finally {
      server.kill();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
