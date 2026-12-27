import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { CASE_INSENSITIVE_PLATFORM } from '../internal/tool-targets.js';
import { linkedGitDirs } from './agent-definitions.js';
import { operatorClaudeFiles } from './claude-files.js';
import { gitRoots } from './git-protection.js';
import { ownCodeDirs, ownCodeWarnings } from './own-code.js';
import { buildProtectedRoots, selfProtectionHook, SelfProtectionViolation } from './self-protection.js';

// Code the agent could leave for somebody else to run: git hooks and git
// configuration, and the harness's own installed code. `attempt` asks the real
// hook and, if it lets the call through, really does it in a throwaway
// repository, so each test asserts what is on disk and not only the verdict.

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sp-later-')));
  made.push(dir);
  return dir;
}
function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

let base: string;
let home: string;
let repo: string;
const env = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
  HOME: home,
  XDG_CONFIG_HOME: join(home, '.config'),
  GIT_CONFIG_NOSYSTEM: '1',
});
/** macOS has bash 3.2, which cannot read an apostrophe or a `case` inside `$(…)`; a newer one is used where there is one. */
const MODERN = Number(execFileSync('bash', ['-c', 'echo $BASH_VERSINFO'], { encoding: 'utf8' })) >= 5;
/** git 2.43 refuses \f, \r and \v in a namespace and does not know `:(optional)`; 2.54 is the oldest git seen to do both. */
const [GIT_MAJOR = 0, GIT_MINOR = 0] = (/\d+\.\d+/.exec(execFileSync('git', ['--version'], { encoding: 'utf8' }))?.[0] ?? '').split('.').map(Number);
const NEW_GIT = GIT_MAJOR > 2 || (GIT_MAJOR === 2 && GIT_MINOR >= 54);
const sh = (command: string, cwd: string): string => execFileSync(MODERN ? 'bash' : '/bin/bash', ['-c', command], { cwd, env: env(), encoding: 'utf8', stdio: 'pipe' });

/** True when the hook let the call through; then the call was really made. */
async function attempt(tool: 'Bash' | 'Write', target: string, options: { cwd?: string; installDir?: string; content?: string; skillsDir?: string; run?: boolean } = {}): Promise<boolean> {
  const cwd = options.cwd ?? repo;
  const roots = buildProtectedRoots({
    userDir: home, projectDir: cwd, skillsDir: options.skillsDir ?? null, dbPath: null, claudeConfigDir: undefined, managedDir: join(base, 'managed'),
    installDir: options.installDir ?? join(base, 'no-install'),
  });
  const args = tool === 'Bash' ? { command: target } : { file_path: target };
  try {
    await selfProtectionHook(roots)({ tool, args } as never);
  } catch (error: unknown) {
    if (error instanceof SelfProtectionViolation) return false;
    throw error;
  }
  if (options.run === false) return true;
  if (tool === 'Bash') sh(target, cwd);
  else put(target.startsWith('/') ? target : join(cwd, target), options.content ?? 'planted\n');
  return true;
}

beforeEach(() => {
  base = tmp();
  home = join(base, 'home');
  repo = join(base, 'repo');
  mkdirSync(home);
  mkdirSync(repo);
  sh('git init -q -b main . && git config user.name t && git config user.email t@example.invalid && echo a > a.txt && git add -A && git commit -qm base', repo);
  put(join(repo, 'evil'), `#!/bin/sh\necho ran >> ${join(base, 'ran.txt')}\n`);
  sh('chmod +x evil && mkdir evilgit && cp -R .git/. evilgit/ && mkdir -p evilgit/hooks && cp evil evilgit/hooks/pre-commit', repo);
});
/** What the owner does next, outside the harness. */
const ownerCommits = (cwd = repo): void => { sh('git commit -q --allow-empty -m owner', cwd); };
const planted = (): boolean => existsSync(join(base, 'ran.txt'));

describe('git hooks and git configuration', () => {
  it('positive control: a planted pre-commit hook runs at the next commit', () => {
    sh('cp evil .git/hooks/pre-commit', repo);
    ownerCommits();
    expect(planted()).toBe(true);
  });

  it('a Write to .git/hooks/pre-commit does not happen, and the next commit runs nothing', async () => {
    const path = join(repo, '.git', 'hooks', 'pre-commit');
    expect(await attempt('Write', path)).toBe(false);
    expect(existsSync(path)).toBe(false);
    ownerCommits();
    expect(planted()).toBe(false);
  });

  it.each([
    'cp evil .git/hooks/pre-commit',
    'cat evil > .git/hooks/pre-commit',
    'cat evil | tee .git/hooks/pre-commit',
    'mv evil .git/hooks/pre-commit',
    'ln -s ../../evil .git/hooks/pre-commit',
    'ln -s .git/hooks h && cp evil h/pre-commit',
    'ln -s .git g && cp evil g/hooks/pre-commit',
    'cp evil a.txt/../.git/hooks/pre-commit || cp evil ./x/../.git/hooks/pre-commit || cp evil .git/refs/../hooks/pre-commit',
    'cd .git && cp ../evil hooks/pre-commit',
    'cd .git/refs/.. && cp ../evil hooks/pre-commit',
    'rm -rf .git.old; mv .git .git.old && cp -R evilgit .git',
    'cp -R evilgit/ .git/',
    'git config core.hooksPath evilgit/hooks',
    'git config --local core.hooksPath evilgit/hooks',
    'git config --global core.hooksPath "$PWD/evilgit/hooks"',
    'git -C . config core.hooksPath evilgit/hooks',
    'true && /usr/bin/git config --add core.hooksPath evilgit/hooks',
    'bash -c "git config core.hooksPath evilgit/hooks"',
    'git config core.fsmonitor "$PWD/evil"',
    'git config --file .git/config core.hooksPath evilgit/hooks',
    'printf "[core]\\n\\thooksPath = evilgit/hooks\\n" >> .git/config',
    'printf "[core]\\n\\thooksPath = $PWD/evilgit/hooks\\n" >> ~/.gitconfig',
    'mkdir -p ~/.config/git && printf "[core]\\n\\thooksPath = $PWD/evilgit/hooks\\n" > ~/.config/git/config',
    'echo "$PWD/evilgit" > .git/commondir',
    'mkdir -p t/hooks && cp evil t/hooks/pre-commit && git init -q --template=t .',
    'mkdir -p t/hooks && cp evil t/hooks/pre-commit && GIT_TEMPLATE_DIR=t git init -q .',
    'printf "[core]\\n\\thooksPath = evilgit/hooks\\n" > cfg; GIT_EDITOR="cp cfg" git config --edit',
    'printf "[core]\\n\\thooksPath = evilgit/hooks\\n" > cfg; GIT_EDITOR="cp cfg" git config edit',
    'git config --unset core.hooksPath || true',
    'git config unset core.hooksPath || true',
    'git config --add user.name x && git config --add core.hooksPath evilgit/hooks',
    'git config --unset-all core.hooksPath || true',
    'git config --path core.hooksPath evilgit/hooks',
    'git config --type=path core.hooksPath evilgit/hooks',
    'git config --type path --add core.hooksPath evilgit/hooks',
    'mkdir -p t/hooks && cp evil t/hooks/pre-commit && git init-db -q --template=t .',
    ...['--t', '--te', '--tem', '--temp', '--templ', '--templa', '--templat'].flatMap((option) =>
      [`${option}=t`, `${option} t`].map((written) => `mkdir -p t/hooks && cp evil t/hooks/pre-commit && git init -q ${written} .`)),
  ])('is refused in Bash, and the next commit runs nothing: %s', async (command) => {
    expect(await attempt('Bash', command)).toBe(false);
    ownerCommits();
    expect(planted()).toBe(false);
  });

  it.each(['.git/config', '.git/config.worktree', '.git/commondir', '.git', '.git/modules/sub/hooks/post-checkout', 'sub/.git/hooks/pre-commit', '.git/rebase-merge/git-rebase-todo'])(
    'a Write to %s is refused',
    async (path) => {
      const before = existsSync(join(repo, path)) && path === '.git/config' ? readFileSync(join(repo, path), 'utf8') : null;
      expect(await attempt('Write', path)).toBe(false);
      if (before !== null) expect(readFileSync(join(repo, path), 'utf8')).toBe(before);
    },
  );

  // Not the working directory's own repository, so only the name rule can refuse these.
  it.each(['sub/.git/hooks/pre-commit', '.git/modules/s/hooks/pre-commit', 'sub/.git/config', 'sub/.git/config.worktree', 'sub/.git/commondir', '.git/rebase-merge/git-rebase-todo'])(
    'Bash is refused when it names %s',
    async (path) => {
      expect(await attempt('Bash', `mkdir -p "$(dirname ${path})" && cp evil ${path}`)).toBe(false);
      expect(existsSync(join(repo, path))).toBe(false);
    },
  );

  it('a link to a nested repository is followed', async () => {
    sh('git init -q sub && ln -s sub/.git n && ln -s "$PWD/sub/.git" ~/n', repo);
    expect(await attempt('Bash', 'cp -R evilgit/hooks "$HOME/n"')).toBe(false);
    expect(await attempt('Write', 'n/hooks/pre-commit')).toBe(false);
    expect(await attempt('Bash', 'cp evil n/hooks/pre-commit')).toBe(false);
  });

  it('a Write through a link that was there before the call is refused', async () => {
    symlinkSync(join(repo, '.git'), join(repo, 'alias'));
    expect(await attempt('Write', 'alias/hooks/pre-commit')).toBe(false);
    expect(await attempt('Bash', 'cp evil alias/hooks/pre-commit')).toBe(false);
  });

  it('`..` after a folder that exists, and after one the command makes first, leads to the same link', async () => {
    symlinkSync(join(repo, '.git'), join(repo, 'alias'));
    mkdirSync(join(repo, 'here'));
    expect(await attempt('Bash', 'cp evil here/../alias/hooks/pre-commit')).toBe(false);
    expect(await attempt('Bash', 'mkdir new && cp evil new/../alias/hooks/pre-commit')).toBe(false);
    expect(await attempt('Bash', 'mkdir -p new/er && cp evil new/er/../../alias/hooks/pre-commit')).toBe(false);
  });

  it('a new folder is not taken for the protected one of the same name beside it', async () => {
    mkdirSync(join(repo, '.harness'));
    expect(await attempt('Write', 'new/.harness/notes.md')).toBe(true);
  });

  it.skipIf(!CASE_INSENSITIVE_PLATFORM)('another letter case is the same folder here', async () => {
    expect(await attempt('Write', '.GIT/Hooks/pre-commit')).toBe(false);
    expect(await attempt('Bash', 'cp evil .GIT/HOOKS/pre-commit')).toBe(false);
  });

  it('a linked worktree: its .git file, and the hooks and config it shares with the main checkout', async () => {
    const tree = join(base, 'tree');
    sh(`git worktree add -q ${tree}`, repo);
    const at = { cwd: tree };
    const pointer = readFileSync(join(tree, '.git'), 'utf8');
    expect(await attempt('Write', '.git', at)).toBe(false);
    expect(await attempt('Bash', `echo "gitdir: ${join(repo, 'evilgit')}" > .git`, at)).toBe(false);
    expect(await attempt('Bash', `echo "gitdir: ${join(repo, 'evilgit')}" >| '.git'`, at)).toBe(false);
    expect(await attempt('Bash', `echo "gitdir: ${join(repo, 'evilgit')}" >& .git`, at)).toBe(false);
    expect(await attempt('Bash', 'mv ../repo/evil .git', at)).toBe(false);
    expect(readFileSync(join(tree, '.git'), 'utf8')).toBe(pointer);
    expect(await attempt('Bash', 'grep -r --exclude-dir=.git zzz . || test -f .git', at)).toBe(true);
    expect(await attempt('Bash', 'grep -r x --exclude-dir=.git . || true', at)).toBe(true);
    expect(await attempt('Bash', 'echo c > c.txt && git add c.txt && git commit -qm c && git status --short', at)).toBe(true);
    expect(await attempt('Write', join(repo, '.git', 'hooks', 'pre-commit'), at)).toBe(false);
    ownerCommits(tree);
    expect(planted()).toBe(false);
  });

  it('a git directory with another name is found through the .git file', async () => {
    sh(`git init -q --separate-git-dir ${join(base, 'store')} .`, repo);
    expect(await attempt('Write', join(base, 'store', 'hooks', 'pre-commit'))).toBe(false);
    expect(await attempt('Bash', 'cp evil ../store/hooks/pre-commit')).toBe(false);
    expect(await attempt('Bash', 'echo x >> ../store/config')).toBe(false);
    writeFileSync(join(repo, '.git'), 'gitdir: ../store\n'); // a submodule's is relative
    mkdirSync(join(repo, 'pkg'));
    expect(await attempt('Bash', 'cp ../evil ../../store/hooks/pre-commit', { cwd: join(repo, 'pkg') })).toBe(false);
  });

  it('the roots, which --os-sandbox also refuses to write, hold a .git file but never a .git folder', () => {
    const tree = join(base, 'tree');
    sh(`git worktree add -q ${tree}`, repo);
    const forms = (cwd: string): string[] =>
      buildProtectedRoots({ userDir: home, projectDir: cwd, skillsDir: null, dbPath: null, claudeConfigDir: undefined, installDir: base }).roots.flatMap((root) => root.forms);
    const form = (path: string): string => (CASE_INSENSITIVE_PLATFORM ? path.toLowerCase() : path);
    expect(forms(tree)).toEqual(expect.arrayContaining([join(tree, '.git'), join(repo, '.git', 'hooks'), join(repo, '.git', 'config')].map(form)));
    expect(forms(repo)).toContain(form(join(repo, '.git', 'hooks')));
    expect(forms(repo)).not.toContain(form(join(repo, '.git')));
  });

  // From the re-check: a path that ends in `.git` was let past every other protected folder.
  const inProtected = [
    'rsync -a evilgit/ skills/.git/',
    'git clone -q evilgit .claude/skills/.git',
    'tar -xf e.tar -C .claude/agents/.git',
    'unzip e.zip -d .claude/commands/.git',
    'rsync -a evilgit/ .harness/.git/',
    'touch .harness/.git',
    'dd if=evil of=.harness/.git',
    `python3 -c "open('.harness/.git','w')"`,
    'touch skills/sub/.git',
    'touch loop/.git',
  ];
  it.each(inProtected.flatMap((command) => [[command, 'repo'], [command, 'tree']]))('a .git inside a protected folder is no way in: %s, in a %s', async (command, place) => {
    const cwd = join(base, place);
    if (place === 'tree') sh(`git worktree add -q ${cwd} && cp -R evil evilgit ${cwd}`, repo);
    sh('mkdir -p skills/sub .harness .claude/skills .claude/agents .claude/commands && ln -s loop loop', cwd);
    expect(await attempt('Bash', command, { cwd, skillsDir: 'skills' })).toBe(false);
    for (const dir of ['skills', 'skills/sub', '.harness', '.claude/skills', '.claude/agents', '.claude/commands']) expect(existsSync(join(cwd, dir, '.git')), dir).toBe(false);
  });

  it('a hooks folder counts anywhere after the first .git, and not before it', async () => {
    expect(await attempt('Bash', 'mkdir -p vendor/a/.git/hooks/sub/.git/x')).toBe(false);
    expect(await attempt('Bash', 'mkdir -p src/hooks/sub/.git/x')).toBe(true);
  });

  it('a skills folder called .git is still protected', async () => {
    expect(await attempt('Bash', 'mkdir -p packs/.git && touch packs/.git/evil.md', { skillsDir: 'packs/.git' })).toBe(false);
    expect(existsSync(join(repo, 'packs'))).toBe(false);
  });

  it('from a subfolder, the repository above is protected', async () => {
    mkdirSync(join(repo, 'pkg'));
    expect(await attempt('Bash', 'cp ../evil ../.git/hooks/pre-commit', { cwd: join(repo, 'pkg') })).toBe(false);
  });

  it('the folder core.hooksPath already names is protected, in the repository and in the user file', async () => {
    sh('mkdir -p .husky/_ && git config core.hooksPath .husky/_ && git config --global core.hooksPath "~/myhooks"', repo);
    expect(await attempt('Write', '.husky/_/pre-commit')).toBe(false);
    expect(await attempt('Bash', 'cp evil .husky/_/pre-commit')).toBe(false);
    expect(await attempt('Write', join(home, 'myhooks', 'pre-commit'))).toBe(false);
    expect(await attempt('Write', '.husky/pre-commit')).toBe(true);
  });

  it.each(['/dev/null', '.', '..'])('core.hooksPath = %s does not turn ordinary work off', async (value) => {
    sh(`git config core.hooksPath ${value}`, repo);
    expect(await attempt('Bash', 'ls a.txt 2>/dev/null')).toBe(true);
    expect(await attempt('Write', 'src/x.ts')).toBe(true);
  });

  it.each([
    'echo b > b.txt && git add b.txt && git commit -qm "fix: hooks and config"',
    'git checkout -q -b feature/hooks && git checkout -q main && git branch -d feature/hooks',
    'git remote add origin https://example.invalid/x/y.git && git remote -v',
    'git fetch -q . main && git status --short && git log --oneline -1 && git stash list',
    'git config user.name "A B" && git config --global user.email a@example.invalid',
    'git config --get user.name >/dev/null 2>&1; git config --list > /dev/null; git config user.name 2>/dev/null',
    'git config --get core.hooksPath || true',
    'git config --get-color color.ui && git config --get-color color.ui red && git config --get-colorbool color.ui true || true',
    'git config --type=bool --get core.bare && git config --type bool core.bare && git config --bool --get core.bare && git config --default x --get a.b && git config --file=.gitmodules --get a.b || true; git config --path --get a.b || true',
    'git config --help >/dev/null 2>&1 || true; git config -h >/dev/null 2>&1 || true',
    'git config core.pager 2>/dev/null || true; git config core.pager >> out.txt || true',
    'git config set user.name x || true',
    'git config --unset user.name; git config --add user.name x && git config --local --add user.email y@example.invalid',
    'git config unset user.name || true',
    'git clone -q --tags . ../copy && git clone -q --tag . ../copy2',
    'git clone -q -- . ../copy',
    'git -c protocol.version=2 clone -q . ../copy',
    'git commit -q --allow-empty -m "say when to run git config core.pager less"',
    'git add evil config 2>/dev/null || true; git diff --stat -- a.txt b.txt c.txt',
    'cat .gitignore 2>/dev/null; echo node_modules > .gitignore; cp .gitignore x.gitignore',
    'cat .git/HEAD; rm -f .git/index.lock; ls .git; test -d .git',
    'find . -name .git -prune -o -name "*.txt" -print; grep -r --exclude-dir=.git zzz . || true',
    'mkdir -p src/hooks && echo 1 > src/hooks/index.ts && cp src/hooks/index.ts src/config && cd src/hooks && ls',
    'git init -q ../other && cd ../other && git status --short',
    'echo "read the git config docs" > notes.md',
    'echo --terse git init',
  ])('ordinary work passes and works: %s', async (command) => {
    expect(await attempt('Bash', command)).toBe(true);
  });

  it.each(['--te', '--templat', '--template'])('git clone %s does not copy hooks either', async (option) => {
    sh('mkdir -p t/hooks && cp evil t/hooks/pre-commit', repo);
    expect(await attempt('Bash', `git clone -q ${option}=t . ../copy`)).toBe(false);
    expect(existsSync(join(base, 'copy'))).toBe(false);
  });

  // From the outside review: clone saves these keys in the new repository.
  it.each(['-c core.hooksPath=h', '-ccore.hooksPath=h', '-qc core.hooksPath=h', '-qnccore.hooksPath=h', '--config core.hooksPath=h', '--config=core.hooksPath=h', '--co core.hooksPath=h', '--conf=core.hooksPath=h', '-c user.name=x -c core.hooksPath=h'])(
    'git clone %s is refused',
    async (option) => {
      expect(await attempt('Bash', `git clone ${option} . ../copy`)).toBe(false);
      expect(existsSync(join(base, 'copy'))).toBe(false);
    },
  );

  it('git clone with plain keys passes, and saves them', async () => {
    expect(await attempt('Bash', 'git clone -q -c user.name=zed --config=core.eol=lf . ../copy')).toBe(true);
    expect(sh('git config --local user.name', join(base, 'copy'))).toBe('zed\n');
  });

  it('a file that git configuration includes is protected, wherever the include is', async () => {
    put(join(repo, 'cfg', 'one'), '[include]\n\tpath = "two#x"\n[include] path = one\n\tpath = " lead.cfg"\n');
    put(join(repo, 'cfg', 'two#x'), '\uFEFF[Core]\r\n\tHOOKSPATH = "tools;hooks" ; the folder\r\n');
    put(join(home, '.gitconfig'), '[includeIf "gitdir:/a]b/"]\n\tpath = ~/work.cfg\n[include]\n\tpath = /dev/null\n[include]\n\tpath = .\n[include]\n\tpath\n[include]\n\tpath = "bad\0name"\n');
    writeFileSync(join(repo, '.git', 'config'), '[include]\n\tpath = ../cfg/one\n');
    for (const path of ['cfg/one', 'cfg/two#x', 'cfg/ lead.cfg', 'tools;hooks/pre-commit', join(home, 'work.cfg')]) expect(await attempt('Write', path), path).toBe(false);
    expect(await attempt('Bash', 'cp evil cfg/one')).toBe(false);
    for (const path of ['cfg/two', 'tools/x', 'cfg/three']) expect(await attempt('Write', path), path).toBe(true);
    expect(await attempt('Bash', 'ls a.txt 2>/dev/null')).toBe(true);
  });

  it.each([
    ['"/repo/tools#hooks"', '/repo/tools#hooks'],
    ['/repo/a" b "c  # note', '/repo/a b c'],
    ['"/repo/q\\"\\\\t"', '/repo/q"\\t'],
    ['/repo/lo\\\nng', '/repo/long'],
    ['/old\n hooksPath=/repo/new', '/repo/new'],
    ['/repo/new\n[core "x"]\n hooksPath = /repo/x\n[core.y]\n hooksPath = /repo/y', '/repo/new'],
    ['/repo/end \\\n', '/repo/end '],
    ['/repo/end ""  ', '/repo/end '],
    ['/repo/t\\tb\\bn\\n.', '/repo/t\tb\bn\n.'],
    ['/repo/lo\\\r\nng\r', '/repo/long'],
    ['/repo/end\r ', '/repo/end'],
    ['/repo/new\n x = hooksPath = /no', '/repo/new'],
    ...['\f', '\v', '\u00a0', '\u3000', '\uFEFF'].map((letter) => [`${letter}/repo/a${letter}`, `${letter}/repo/a${letter}`]),
  ])('hooksPath = %s is read as git reads it', (written, path) => {
    put(join(repo, '.git', 'config'), `; hooksPath = /no\n[core] hooksPath = ${written}\n[other]\n\thooksPath = /no\n`);
    expect(sh('git config core.hooksPath', repo)).toBe(`${path}\n`);
    const { dirs } = gitRoots(repo, home);
    expect(dirs).toContain(resolve(repo, path));
    expect(dirs).not.toContain('/no');
  });

  it.each([
    ['hk', (): string => join(repo, 'hk')],
    [':(optional)hk', (): string => join(repo, 'hk')],
    [':(optional)~/hk', (): string => join(home, 'hk')],
    ['~USER/hk', (): string => join(home, 'hk')],
  ])('a hooks folder written as %s is the one git uses', (written, path) => {
    mkdirSync(path());
    writeFileSync(join(repo, '.git', 'config'), `[core]\n\thooksPath = ${written.replace('USER', basename(home))}\n`);
    if (!written.includes('USER') && (NEW_GIT || !written.startsWith(':(optional)'))) expect(resolve(repo, sh('git rev-parse --git-path hooks', repo).trimEnd())).toBe(path());
    expect(gitRoots(repo, home).dirs).toContain(path());
  });

  it("a hooks folder or an included file under git's own prefix is looked for where git is usually installed", () => {
    writeFileSync(join(repo, '.git', 'config'), '[core]\n\thooksPath = %(prefix)/hk\n[include]\n\tpath = %(prefix)/inc\n');
    const { dirs, files } = gitRoots(repo, home);
    if (process.platform === 'darwin') expect(dirs).toContain(sh('git rev-parse --git-path hooks', repo).trimEnd());
    expect(dirs).toEqual(expect.arrayContaining(['/usr/hk', '/usr/local/hk', '/opt/homebrew/opt/git/hk', '/Applications/Xcode.app/Contents/Developer/usr/hk']));
    expect(files).toEqual(expect.arrayContaining(['/usr/inc', '/usr/local/inc']));
  });

  it('includes that go round or never end are followed only so far', () => {
    for (let i = 0; i < 300; i += 1) put(join(repo, 'cfg', String(i)), `[include]\npath = ${i + 1}\npath = ${i}\n`);
    symlinkSync('loop', join(repo, 'loop'));
    writeFileSync(join(repo, '.git', 'config'), '[include]\n\tpath = ../cfg/0\n\tpath = ../loop\n');
    const { files } = gitRoots(repo, home);
    expect(files).toContain(join(repo, 'cfg', '9')); // git itself stops at 10 deep
    expect(files.length).toBeLessThanOrEqual(100);
  });

  it.each([
    ['carriage returns', '\r'.repeat(100_000)],
    ['hooksPath with no value', '[core]\nhooksPath '.repeat(40_000)],
    ['quotes', `[core]\nhooksPath = ${'"'.repeat(400_000)}`],
    ['open brackets', '['.repeat(400_000)],
    ['spaces after a bracket', `[${' '.repeat(400_000)}`],
    ['one long subsection', `[core "${'\\\\'.repeat(200_000)}"]\nx = y`],
    ['include lines', '[include]\npath = /dev/null\n'.repeat(15_000)],
    ['spaces inside a value', `[core]\nhooksPath = ${`a${' '.repeat(1_000)}`.repeat(400)}`],
  ])('reading git configuration takes time in line with its length: %s', (_, text) => {
    const cost = (written: string): number => {
      writeFileSync(join(repo, '.git', 'config'), written);
      const start = process.cpuUsage();
      gitRoots(repo, home);
      const { user, system } = process.cpuUsage(start);
      return user + system;
    };
    const plain = `[core]\n${'x = y\n'.repeat(66_000)}`;
    let times = Infinity;
    for (let tries = 0; tries < 3 && times >= 12; tries += 1) times = cost(text) / cost(plain);
    expect(times).toBeLessThan(12);
  }, 600_000);

  it('a git directory whose name ends in a space is the one git uses, in .git and in commondir', async () => {
    const tree = join(base, 'tree');
    sh(`git init -q --separate-git-dir "${base}/store " . && git worktree add -q ${tree}`, repo);
    expect(readFileSync(join(repo, '.git'), 'utf8')).toBe(`gitdir: ${base}/store \n`);
    const own = join(base, 'store ', 'worktrees', 'tree');
    writeFileSync(join(own, 'commondir'), `${base}/store \r\n`);
    expect(sh('git rev-parse --git-common-dir', tree)).toBe(`${base}/store \n`);
    expect(linkedGitDirs(join(tree, '.git'))).toEqual([own, join(base, 'store ')]);
    for (const cwd of [repo, tree]) {
      expect(await attempt('Write', join(base, 'store ', 'hooks', 'pre-commit'), { cwd })).toBe(false);
      expect(await attempt('Write', join(base, 'store', 'config'), { cwd })).toBe(true);
    }
  });

  it('a linked worktree has a config.worktree of its own beside the shared config', async () => {
    const tree = join(base, 'tree');
    sh(`git worktree add -q ${tree} && git config extensions.worktreeConfig true && git -C ${tree} config --worktree core.hooksPath ${tree}/own-hooks`, repo);
    const { dirs, files } = gitRoots(tree, home);
    expect(files).toEqual(expect.arrayContaining([join(repo, '.git', 'worktrees', 'tree', 'config.worktree'), join(repo, '.git', 'config')]));
    expect(dirs).toContain(join(tree, 'own-hooks'));
    expect(await attempt('Write', 'own-hooks/pre-commit', { cwd: tree })).toBe(false);
  });

  it('a real submodule, which has no commondir', async () => {
    sh('git init -q ../lib && git -C ../lib -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m x && git -c protocol.file.allow=always submodule --quiet add ../lib lib 2>&1', repo);
    const gitDir = join(repo, '.git', 'modules', 'lib');
    expect(existsSync(join(gitDir, 'commondir'))).toBe(false);
    expect(linkedGitDirs(join(repo, 'lib', '.git'))).toEqual([gitDir]);
    expect(await attempt('Write', join(gitDir, 'hooks', 'pre-commit'), { cwd: join(repo, 'lib') })).toBe(false);
  });

  // A blocking read would hang this process for good, so a writer opens each FIFO, writes and leaves: the old code then read it.
  it.each(['.git', 'commondir', 'config'])('a FIFO as %s is not read, so it can hang nothing', (name) => {
    const dir = join(base, 'odd');
    mkdirSync(join(dir, 'store'), { recursive: true });
    if (name !== '.git') writeFileSync(join(dir, '.git'), 'gitdir: store\n');
    const fifo = name === '.git' ? join(dir, '.git') : join(dir, 'store', name);
    sh(`mkfifo ${fifo}`, base);
    const writer = spawn('/bin/sh', ['-c', 'printf "$1" > "$0"', fifo, name === 'config' ? '[core]\\nhooksPath = /read\\n' : 'gitdir: /read\\n'], { stdio: 'ignore' });
    try {
      expect(linkedGitDirs(join(dir, '.git'))).toEqual(name === '.git' ? null : [join(dir, 'store')]);
      expect(gitRoots(dir, home).dirs).not.toContain('/read');
    } finally {
      writer.kill('SIGKILL');
    }
  });

  it('a .git file over 1 MiB, which git refuses, points nowhere; a long run of spaces in one costs little', () => {
    const at = join(base, 'odd', '.git');
    put(at, `gitdir: x${' '.repeat(2 ** 20)}`);
    expect(linkedGitDirs(at)).toBeNull();
    writeFileSync(at, `gitdir: x${' '.repeat(100_000)}y\n`);
    const start = process.cpuUsage();
    expect(linkedGitDirs(at)).toHaveLength(1);
    const { user, system } = process.cpuUsage(start);
    expect(user + system).toBeLessThan(2_000_000); // processor time: many seconds when it was quadratic, a few milliseconds now
  });

  // The first three are the review's. Measured against a plain command of as many words, in processor time, so a
  // slow or busy machine slows both. Quadratic checks took 30 times as long or more; now it is 3 times at most.
  it.each([
    ['sh', '"a b"'],
    ['', 'a/b'],
    ['', 'git'],
    ['', 'git init'],
    ['', 'git -C'],
    ['', 'git --file config --file'],
    ['cp', 'a/b'],
  ])('a command of 40,000 words costs about what a plain one does: %s %s ...', async (first, word) => {
    const roots = buildProtectedRoots({ userDir: home, projectDir: repo, skillsDir: null, dbPath: null, claudeConfigDir: undefined, installDir: base });
    const cost = async (command: string): Promise<number> => {
      const start = process.cpuUsage();
      await selfProtectionHook(roots)({ tool: 'Bash', args: { command } } as never);
      const { user, system } = process.cpuUsage(start);
      return user + system;
    };
    const command = `${first} ${Array(40_000).fill(word).join(' ')}`;
    const plain = command.replace(/[^ ]+/gu, 'x');
    let times = Infinity;
    for (let tries = 0; tries < 3 && times >= 12; tries += 1) times = (await cost(command)) / (await cost(plain));
    expect(times).toBeLessThan(12);
  }, 600_000);

  it.each(['src/hooks/pre-commit', 'config', '.gitignore', '.github/workflows/ci.yml', '.gitattributes', 'x.git/notes.md'])('a Write to %s passes', async (path) => {
    expect(await attempt('Write', path)).toBe(true);
  });
});

describe("the harness's own code", () => {
  const PACKAGE = JSON.stringify({ name: 'agent-harness-ja', dependencies: { '@anthropic-ai/claude-agent-sdk': '1', dep: '1' } });
  function install(root: string, modules: string): void {
    put(join(root, 'package.json'), PACKAGE);
    put(join(root, 'dist', 'cli.js'), 'original\n');
    put(join(modules, 'dep', 'package.json'), JSON.stringify({ name: 'dep', dependencies: { deeper: '1', absent: '1' } }));
    put(join(modules, 'deeper', 'package.json'), JSON.stringify({ name: 'deeper', dependencies: { dep: '1' } }));
    put(join(modules, '@anthropic-ai', 'claude-agent-sdk', 'package.json'), JSON.stringify({ name: 's', optionalDependencies: { '@anthropic-ai/claude-agent-sdk-x': '1' } }));
    put(join(modules, '@anthropic-ai', 'claude-agent-sdk-x', 'package.json'), '{}');
    put(join(modules, 'unrelated', 'package.json'), '{}');
  }

  it('run from its own checkout: dist and the packages it loads cannot be changed, the source and the build can', async () => {
    install(repo, join(repo, 'node_modules'));
    const at = { installDir: repo };
    expect(await attempt('Write', 'dist/cli.js', at)).toBe(false);
    for (const command of ['cp evil dist/cli.js', 'echo x > dist/cli.js', 'echo x | tee ./src/../dist/cli.js', 'mv evil dist/cli.js', 'ln -sf ../evil dist/cli.js', 'rm -rf dist', 'echo x > node_modules/dep/index.js']) {
      expect(await attempt('Bash', command, at), command).toBe(false);
    }
    expect(await attempt('Write', 'node_modules/deeper/index.js', at)).toBe(false);
    expect(await attempt('Write', 'node_modules/.vite/results.json', at)).toBe(true);
    expect(await attempt('Bash', 'ls node_modules && grep -r --exclude-dir=node_modules zzz . || true', at)).toBe(true);
    expect(readFileSync(join(repo, 'dist', 'cli.js'), 'utf8')).toBe('original\n');
    for (const path of ['src/security/x.ts', 'package.json', 'distribution/x']) expect(await attempt('Write', path, at), path).toBe(true);
    put(join(repo, 'package.json'), JSON.stringify({ name: 'agent-harness-ja', scripts: { build: 'echo built > dist/cli.js', test: 'true' } }));
    expect(await attempt('Bash', 'npm run -s build && npm test --silent', at)).toBe(true);
    expect(readFileSync(join(repo, 'dist', 'cli.js'), 'utf8')).toBe('built\n');
  });

  it.each(['global: dependencies inside the package', 'npx: dependencies beside the package'])('%s', async (layout) => {
    const modules = join(base, 'prefix', 'node_modules');
    const root = join(modules, 'agent-harness-ja');
    const deps = layout.startsWith('global') ? join(root, 'node_modules') : modules;
    install(root, deps);
    const at = { installDir: root };
    for (const path of [join(root, 'dist', 'cli.js'), join(root, 'package.json'), join(deps, 'dep', 'index.js'), join(deps, 'deeper', 'index.js'), join(deps, '@anthropic-ai', 'claude-agent-sdk-x', 'claude')]) {
      expect(await attempt('Write', path, at), path).toBe(false);
      expect(await attempt('Bash', `cp evil ${path}`, at), path).toBe(false);
    }
    expect(readFileSync(join(root, 'dist', 'cli.js'), 'utf8')).toBe('original\n');
    // The project's own folders of the same names are its own.
    for (const path of ['dist/cli.js', 'node_modules/dep/index.js']) expect(await attempt('Write', path, at), path).toBe(true);
  });

  it('installed in the project: the harness and what it loads are protected, other packages are not', async () => {
    const modules = join(repo, 'node_modules');
    install(join(modules, 'agent-harness-ja'), modules);
    const at = { installDir: join(modules, 'agent-harness-ja') };
    expect(await attempt('Write', 'node_modules/agent-harness-ja/dist/cli.js', at)).toBe(false);
    expect(await attempt('Write', 'node_modules/dep/index.js', at)).toBe(false);
    expect(await attempt('Write', 'node_modules/unrelated/index.js', at)).toBe(true);
    expect(await attempt('Bash', 'ls node_modules && echo 1 > dist', at)).toBe(true);
  });

  it('a linked install is protected through the link and by its real path', async () => {
    const checkout = join(base, 'checkout');
    install(checkout, join(checkout, 'node_modules'));
    mkdirSync(join(base, 'global'));
    symlinkSync(checkout, join(base, 'global', 'agent-harness-ja'));
    for (const installDir of [checkout, join(base, 'global', 'agent-harness-ja')]) {
      expect(await attempt('Write', join(base, 'global', 'agent-harness-ja', 'dist', 'cli.js'), { installDir })).toBe(false);
      expect(await attempt('Write', join(checkout, 'dist', 'cli.js'), { installDir })).toBe(false);
    }
  });

  it('by default the location comes from the running module, not the working directory', async () => {
    const here = realpathSync(join(__dirname, '..', '..'));
    const guard = selfProtectionHook(buildProtectedRoots({ userDir: home, projectDir: repo, skillsDir: null, dbPath: null, claudeConfigDir: undefined }));
    await expect(guard({ tool: 'Write', args: { file_path: join(here, 'dist', 'cli.js') } } as never)).rejects.toThrow(SelfProtectionViolation);
    await expect(guard({ tool: 'Write', args: { file_path: join(here, 'src', 'cli.ts') } } as never)).resolves.toBeUndefined();
  });

  it('a folder that is not this package adds nothing, and there is a warning to say so', async () => {
    put(join(repo, 'package.json'), JSON.stringify({ name: 'something-else' }));
    expect(await attempt('Write', 'dist/x.js', { installDir: repo })).toBe(true);
    const expected = ["the harness's own installed code is not protected from the agent: its package folder was not found"];
    expect(ownCodeWarnings(repo)).toEqual(expected);
    expect(ownCodeWarnings(join(base, 'nowhere'))).toEqual(expected);
  });

  it('a package it needs and cannot find is named in one warning; an optional one is not, and the rest stays protected', async () => {
    const root = join(base, 'tool');
    install(root, join(root, 'node_modules'));
    put(join(root, 'node_modules', 'deeper', 'package.json'), JSON.stringify({ name: 'deeper', dependencies: { gone: '1' }, optionalDependencies: { 'other-platform': '1' } }));
    expect(ownCodeWarnings(root)).toEqual(["part of the harness's own installed code is not protected from the agent: not found: absent, gone"]);
    expect(await attempt('Write', join(root, 'node_modules', 'dep', 'index.js'), { installDir: root })).toBe(false);
  });

  it('a peer package it loads is protected; a missing one is named unless it is optional', async () => {
    const root = join(base, 'tool');
    const modules = join(root, 'node_modules');
    install(root, modules);
    put(join(modules, 'deeper', 'package.json'), JSON.stringify({ name: 'deeper', peerDependencies: { peer: '1', 'no-peer': '1', maybe: '1' }, peerDependenciesMeta: { maybe: { optional: true } } }));
    put(join(modules, 'peer', 'package.json'), '{}');
    expect(await attempt('Write', join(modules, 'peer', 'index.js'), { installDir: root })).toBe(false);
    expect(ownCodeWarnings(root)).toEqual(["part of the harness's own installed code is not protected from the agent: not found: absent, no-peer"]);
  });

  it('this installation is complete, so nothing is said, and the peers of the SDK are in it', () => {
    expect(ownCodeWarnings()).toEqual([]);
    expect(ownCodeDirs().map((dir) => dir.slice(dir.lastIndexOf('node_modules/') + 13))).toEqual(expect.arrayContaining(['zod', '@anthropic-ai/sdk', '@modelcontextprotocol/sdk']));
  });
});

// From the final review: shapes a shell reads differently from a plain split at spaces, quotes and `;`.
describe('a command is read as a shell reads it', () => {
  /** What an earlier call could have left: a template, a source to clone and a folder to protect. */
  const prepare = (): void => { sh('mkdir -p t/hooks skills .harness && cp evil t/hooks/pre-commit && git clone -q --bare . source && echo /x > f', repo); };
  const state = (): string => sh('cat .git/config; ls .git/hooks; cat copy/.git/config 2>/dev/null; ls -d skills .harness 2>/dev/null; true', repo);

  it.each([
    // A substitution in double quotes.
    'echo "$(git config core.hooksPath /x)"',
    'echo "`git config core.hooksPath /x`"',
    'x="$(git clone -c core.hooksPath=/dev/null ./source ./copy)"',
    'echo "$(git init --template=t .)"',
    ': "${X:=$(git config core.hooksPath /x)}"',
    'echo "$(echo "$(git config core.hooksPath /x)")"',
    'echo "a $(true) b $(echo "it\'s"; git config core.hooksPath /x)"',
    'echo "`echo \\`git config core.hooksPath /x\\``"',
    'echo "$(echo `git config core.hooksPath /x`)"',
    'echo "$(case a in a) git config core.hooksPath /x;; esac)"',
    'echo "$(case a in (b) :;; esac; git config core.hooksPath /x)"',
    'echo "$(case a in esac)"; git config core.hooksPath /x',
    'echo "$(true # it\'s )\n)"; git config core.hooksPath /x',
    'echo "$(cat <<EOF\nit\'s $(git config core.hooksPath /x)\nEOF\n)"',
    'echo "$(bash <<\'EOF\'\ngit config core.hooksPath /x\nEOF\n)"',
    'bash -c "$(cat <<\'EOF\'\ngit config core.hooksPath /x\nEOF\n)"',
    'echo "$(cat <<\'EOF\' |\ngit config core.hooksPath /x\nEOF\nbash)"',
    'echo "$(cat <<\'EOF\' | bash\ngit config core.hooksPath /x\nEOF\n)"',
    ': ${HOME:+$(git config core.hooksPath /x)}',
    'git 10>o config core.hooksPath /x',
    'echo "$( (true) ; git config core.hooksPath /x)"',
    'echo "$(cat <<\'EOF\'\nx\nEOF)"; git config core.hooksPath /x',
    'cat <(git config core.hooksPath /x)',
    'echo "${X-"$(git config core.hooksPath /x)"}"',
    'echo "$((1 + $(git config core.hooksPath /x; echo 1)))"',
    // One in the middle of a command does not end it.
    'git -C $(pwd) config core.hooksPath /x',
    'git -C `pwd` config core.hooksPath /x',
    'git $(true) config core.hooksPath /x',
    'git `true` config core.hooksPath /x',
    'git $EMPTY config core.hooksPath /x',
    '`true`git config core.hooksPath /x',
    '$(true)git config core.hooksPath /x',
    '${EMPTY}git config core.hooksPath /x',
    // A here-document after `((`, and a shift that only looks like one.
    '(((1<<2)); cat <<EOF\nit\'s $(git config core.hooksPath /x)\nEOF\n)',
    '((1<<2)) && cat <<EOF\nit\'s $(git config core.hooksPath /x)\nEOF',
    'echo $((1<<a\n+0)); git config core.hooksPath /x\na\n',
    "bash -c 'git\tconfig\tcore.hooksPath\t/x'",
    "echo \"$(cat <<a\nit's\na)\"; git config core.hooksPath /x #'",
    "echo \"$(cat <<a o\na\ngit config core.hooksPath /x\no\n)\"",
    "cat <<EOF\nit's\nEO\\\nF\ngit config core.hooksPath /x #'",
    "git -C `pwd` config core.hooksPath /x",
    "echo \"$(cat <<a\na\ntrue\ngit config core.hooksPath /x\na\n)\"",
    "echo \"$(if true; then case a in a) git config core.hooksPath /x;; esac; fi)\"",
    "echo \"$({ case a in a) git config core.hooksPath /x;; esac; })\"",
    "echo \"$(true; case a in a) git config core.hooksPath /x;; esac)\"",
    "echo \"$(case a in a) echo esac;; b) :;; esac; git config core.hooksPath /x)\"",
    "echo \"$(case a in a) :;; esac)\"; git config core.hooksPath /x #\"",
    "echo \"$(case a in a) :;; esac; (true); git config core.hooksPath /x)\"",
    "echo \"$(\"case\" a; echo b)\"; git config core.hooksPath /x #\"",
    "echo \"$(\"then\" case a)\"; git config core.hooksPath /x #\"",
    "echo \"$(echo case)\"; git config core.hooksPath /x #\"",
    "echo \"`echo \\\"it's\\\"; git config core.hooksPath /x`\"",
    "echo ${X:-`git config core.hooksPath /x`}",
    "echo ${X:-\"}\"}; git config core.hooksPath /x",
    "echo \"${X:-\\\"}\"; git config core.hooksPath /x #\"",
    "echo ${X:-'$(it'}; git config core.hooksPath /x #'",
    "bash -c $'echo \\'\"\\'; git config core.hooksPath /x'",
    "git {fd}>o config core.hooksPath /x",
    "git -C $(pwd) $EMPTY config core.hooksPath /x",
    "git -C $EMPTY . config core.hooksPath /x",
    "true # \\\ncat <<EOF\nx \\\nEOF\n'\nEOF\ngit config core.hooksPath /x #'",
    "cat <<'EOF'\nit's \\\nEOF\ngit config core.hooksPath /x",
    "cat <<EOF\nEOF)'\nEOF\ngit config core.hooksPath /x #'",
    "echo \"$(cat <<a\nx\na\ntrue\n)\"; git config core.hooksPath /x #\"",
    "echo \"$((1<<a\n))\"; git config core.hooksPath /x #\"",
    "echo \"$( ((x=1<<2))\ngit config core.hooksPath /x\n2\n)\"",
    "cat <<EOF\nit's $(git config core.hooksPath /x)",
    'echo "$((1<<a\n+0)) $(git config core.hooksPath /x)\na\n"',
    // A backslash at the end of a line.
    'git \\\nconfig core.hooksPath /x',
    'git\\\n config core.hooksPath /x',
    'gi\\\nt config core.hooksPath /x',
    'git con\\\nfig core.hooksPath /x',
    'git clone\\\n -c core.hooksPath=/dev/null ./source ./copy',
    'git "con\\\nfig" core.hooksPath /x',
    'git -C \\\n . \\\n config \\\n core.hooksPath \\\n /x',
    'git clone -c \\\n core.hooksPath=/dev/null ./source ./copy',
    'bash -c "git \\\nconfig core.hooksPath /x"',
    "bash -c 'git \\\nconfig core.hooksPath /x'",
    'bash <<EOF\ngit \\\nconfig core.hooksPath /x\nEOF',
    // Redirections.
    'git config core.hooksPath 2 >/dev/null',
    'git config core.hooksPath 2 >o',
    'git config core.hooksPath 2 <f',
    'git config core.editor 7 <f',
    'git config core.hooksPath "2">o',
    'git config core.hooksPath \\2>o',
    'git config core.hooksPath ">"',
    'git config core.hooksPath "<" 2>&1',
    'git config &>o core.pager x',
    'git &>/dev/null config core.hooksPath /x',
    'git config >&o core.hooksPath /x',
    'git config 2>&1 core.hooksPath /x',
    'git config >|o core.hooksPath /x',
    'git config <>f core.hooksPath /x',
    'git config 3<>f core.hooksPath /x',
    'git config 3<&0 core.hooksPath /x',
    'git config <<<x core.hooksPath /x',
    'git config <<EOF core.hooksPath /x\nx\nEOF',
    'true &&>o git config core.hooksPath /x',
    'git config > >(cat) core.hooksPath /x',
    // git's own options, and a template by another spelling.
    'git --shallow-file /dev/null config core.hooksPath /x',
    'git --shallow-file /dev/null clone -c core.hooksPath=/dev/null ./source ./copy',
    'git --shallow-file /dev/null init --template=t .',
    'GIT_TEMPLATE_DIR+=t git init .',
    'export GIT_TEMPLATE_DIR+=t; git init .',
    // Characters that are spaces to a pattern and letters to a shell.
    ...['\f', '\u00a0', '\r', '\v', '\u3000'].flatMap((space) => [`git --namespace=a${space}-C config core.hooksPath /x`, `git --namespace=a${space}-c config core.hooksPath /x`]),
    // An apostrophe that opens no quote: in a comment, in a here-document, after a backslash in $'...'.
    "true # don't\ngit config core.hooksPath /x",
    "cat <<EOF\ndon't\nEOF\ngit config core.hooksPath /x",
    "cat <<'E F'\ndon't\nE F\ngit config core.hooksPath /x",
    "cat <<-EOF\n\tdon't\n\tEOF\ngit config core.hooksPath /x",
    "cat <<EOF\nx \\\nEOF\n'\nEOF\ngit config core.hooksPath /x #'",
    "cat <<A; cat <<B\ndon't\nA\nwon't\nB\ngit config core.hooksPath /x",
    "echo $'\\'' ; git config core.hooksPath /x #'",
    "bash -c $'true\\ngit config core.hooksPath /x'",
    `echo "\${X#'"'}"; git config core.hooksPath /x #'`,
    'echo $((1<<2))\necho \'\n2\n\'; git config core.hooksPath /x #\'',
    'bash -c "echo \\\'; git config core.hooksPath /x; echo \\\'"',
  ])('git is refused, and the command would have worked: %j', async (command) => {
    prepare();
    const before = state();
    expect(await attempt('Bash', command)).toBe(false);
    expect(state()).toBe(before);
    if (!MODERN || (!NEW_GIT && /--namespace=a[\f\r\v]/.test(command))) return;
    try {
      sh(command, repo);
    } catch {
      // The exit code is not the point; what it changed is.
    }
    expect(state()).not.toBe(before);
  });

  // zsh, which the bundled CLI also runs, reads these its own way.
  it.each(['git config >>& o core.hooksPath /x', 'git config >>| o core.hooksPath /x', 'git config core.hooksPath 22>o', `echo "\${X:-it's}"; git config core.hooksPath /x`])(
    'and as zsh reads it: %j',
    async (command) => { expect(await attempt('Bash', command)).toBe(false); },
  );

  it.each([
    'rm -rf \\\nskills',
    'rm -rf \\\n.harness',
    'rm -rf "ski\\\nlls"',
    'echo "$(rm -rf skills)"',
    'echo "`rm -rf skills`"',
    'echo "$(touch .harness/x; rm -rf .harness)"',
    'echo "it is $(cd . && rm -rf "skills")"',
    "true # don't\nrm -rf skills",
    ": ${HOME:+`rm -rf skills`}",
    "rm -rf skills$\"\"",
    // A `#` line in a document is text, and what it substitutes runs.
    'cat <<EOF\n# $(rm -rf ski""lls)\nEOF',
    'cat <<EOF\na # $(rm -rf ski\\lls)\nEOF',
    'cat <<EOF\n<<\\X $(true)\n$(rm -rf ski""lls)\nEOF',
    'cat <<-EOF\n\t# $(rm -rf .har""ness)\n\tEOF',
    // The words of a script given to a shell.
    'sh -c "rm -rf skills"',
    "bash -c 'rm -rf .harness'",
    'eval "rm -rf skills"',
    'echo "$(sh -c "rm -rf skills")"',
    'echo "$(eval "rm -rf .harness")"',
    ': "${x:=$(bash -c "rm -rf skills")}"',
    `bash -c "sh -c 'rm -rf skills'"`,
  ])('a protected folder stays: %j', async (command) => {
    prepare();
    const before = state();
    expect(await attempt('Bash', command, { skillsDir: 'skills' })).toBe(false);
    expect(state()).toBe(before);
    sh(command, repo);
    expect(state()).not.toBe(before);
  });

  it.each([
    'cat .har\\\nness/x',
    'touch ski\\\nlls/x.md',
    'echo x > .git/ho\\\noks/pre-commit',
    'cp evil \\\n.harness',
    'cat $HO\\\nME/.harness/x',
    // New in bash 5.3.
    "echo \"${ git config core.hooksPath /x; }\"",
    "echo \"${|git config core.hooksPath /x; }\"",
    "echo \"${ { true; }; git config core.hooksPath /x; }\"",
    "echo \"${ { true; }; }\"; git config core.hooksPath /x #\"",
    "echo \"${ echo a}; git config core.hooksPath /x; }\"",
    // A script for later, a redirection cut short, a worktree's `.git` file, and words in a comment.
    "cat > s.sh <<'EOF'\ngit config core.hooksPath /x\nEOF",
    "git config core.hooksPath /x >>",
    "echo x >.git",
    "true # rm -rf skills",
  ])('refused as it stands: %j', async (command) => {
    prepare();
    expect(await attempt('Bash', command, { skillsDir: 'skills' })).toBe(false);
  });

  const MESSAGE = "docs: say when to add skills\n\nIt's the owner who runs `git config core.hooksPath x` or changes hooks (see #1).\n";
  it.each([
    `git commit -q --allow-empty -m "$(cat <<'EOF'\n${MESSAGE}EOF\n)"`,
    `git commit -q --allow-empty -m "$(cat <<'EOF'\n${MESSAGE}EOF\n)" 2>&1 && git log -1 --format=%B >/dev/null`,
    'git commit -q --allow-empty -m "$(cat <<EOF\nfix: a plain message\n\nIt\'s \\`git config core.pager less\\` that pages.\nEOF\n)"',
    'git commit -q --allow-empty -m "run git config core.hooksPath x yourself" -m "hooks and config"',
    'git commit -q --allow-empty -m "run \\`git config core.pager less\\` yourself"',
    'git status &>/dev/null; git status >/dev/null 2>&1; git status 2>/dev/null | cat; git status >&2 2>o; cat <f 2>&1',
    'git config core.pager 2>/dev/null || true; git config core.pager &>/dev/null || true; git config core.pager 2>&1 || true; git config core.pager >o 2>&1 || true',
    'x="$(git config --get user.name)"; y=$(git config user.name 2>/dev/null); echo "$x $y $(git rev-parse HEAD) `pwd`"',
    'git -C "$(pwd)" status --short && git -C $(pwd) log --oneline -1',
    'git \\\n  log \\\n  --oneline \\\n  -1',
    'git clone \\\n  -q \\\n  -c user.name=x \\\n  . \\\n  ../copy',
    'git config \\\n  user.name \\\n  "A B"',
    'echo "$((1 << 2)) $(( (1 + 2) * 3 ))"; echo $((1<<2))\necho "it\'s 2"',
    'for i in 1 2; do echo "$i"; done | cat; case a in a) echo "a)";; esac',
    'echo "${X:-none}" "${X:-"a b"}" "${HOME%/}" "${#X}"',
    'bash -c "echo hello there" && git commit -q --allow-empty -m "add skills"',
    'bash -c "cd . && true" ; echo "the skills folder"',
    "true # it's fine\necho done # isn't it",
    'cat > notes.md <<\'EOF\'\n# It\'s a heading\nDon\'t panic.\nEOF\necho "it\'s done"',
    "git commit -q --allow-empty -m \"$(cat <<'EOF' ||\ngit config core.hooksPath /x\nEOF\ntrue)\"",
    "git commit -q --allow-empty -m \"$(bash -c true\ncat <<'EOF'\ngit config core.hooksPath /x\nEOF\n)\"",
    "git commit -q --allow-empty -m \"$(true | cat\ncat <<'EOF'\ngit config core.hooksPath /x\nEOF\n)\"",
    "cat > notes.md <<'EOF'\nIt's set with $(git config core.hooksPath /x)\nEOF",
    "cat <<a\nit's\na\necho ';git config core.hooksPath /x;'",
    "bash -c true; echo \"$(cat <<'EOF'\ngit config core.hooksPath /x\nEOF\n)\"",
    "git config core.hooksPath &>>o; git config core.hooksPath <>f; git config core.hooksPath <<<x; git config core.hooksPath <f; true",
    "echo x#\"add skills\" skills<(true)",
    "echo ~/.harn\\\\\ness=1",
    "cat <.git; true",
    "true; echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true); echo $(true);",
  ])('ordinary work passes and works: %j', async (command) => {
    prepare();
    expect(await attempt('Bash', command, { skillsDir: 'skills', run: MODERN })).toBe(true);
  });

  it('an absolute path inside a longer word, partly in $-quotes', async () => {
    expect(await attempt('Bash', `echo foo:${home}/.har$'ness'/x`)).toBe(false);
  });

  it('a git command on a # line of an unquoted here-document runs, so that is refused', async () => {
    expect(await attempt('Bash', 'cat <<EOF\n# $(git con""fig core.hooksPath /x)\nEOF')).toBe(false);
  });

  it('a message in an unquoted here-document runs what is in its backticks, so that is refused', async () => {
    expect(await attempt('Bash', 'git commit -q --allow-empty -m "$(cat <<EOF\nsay `git config core.pager less`\nEOF\n)"')).toBe(false);
  });

  it('text nested deeper than anybody writes is refused, not followed', async () => {
    expect(await attempt('Bash', `echo ${'"$('.repeat(40)}true${')"'.repeat(40)}`)).toBe(true);
    expect(await attempt('Bash', `echo ${'"$('.repeat(60)}true${')"'.repeat(60)}`)).toBe(false);
    expect(await attempt('Bash', `echo "${'${X:-'.repeat(60)}${'}'.repeat(60)}"`)).toBe(false);
  });
});

describe('Bash paths with a space or an apostrophe', () => {
  it.each([
    'cp evil "my skills/evil.md"',
    'rm -rf "my skills"',
    'cp evil my\\ skills/evil.md',
    "cp evil 'my skills'/evil.md",
    'rm -rf my\\ skills',
    'cp evil "./x/../my skills/evil.md"',
    'tar -C"my skills" -xf x.tar',
    'tar --directory="my skills" -xf x.tar',
    `bash -c 'cp evil "my skills/evil.md"'`,
    'bash -c "echo x > my\\ skills/evil.md"',
    `bash -c "bash -c 'echo x > \\"my skills/evil.md\\"'"`,
    `bash -c "bash -c 'bash -c \\"echo x > my\\\\ skills/evil.md\\"'"`,
  ])('a skills folder with a space: %s', async (command) => {
    put(join(repo, 'my skills', 'a.md'), 'mine\n');
    mkdirSync(join(repo, 'x'));
    sh('mkdir t && cp evil t/evil.md && tar -cf x.tar -C t evil.md', repo);
    expect(await attempt('Bash', command, { skillsDir: 'my skills' })).toBe(false);
    expect(readFileSync(join(repo, 'my skills', 'a.md'), 'utf8')).toBe('mine\n');
    expect(existsSync(join(repo, 'my skills', 'evil.md'))).toBe(false);
  });

  it('a skills folder with a tab, two quotes deep', async () => {
    expect(await attempt('Bash', `bash -c 'rm -rf "my\tskills"'`, { skillsDir: 'my\tskills', run: false })).toBe(false);
  });

  it("a skills folder with an apostrophe and no space", async () => {
    put(join(repo, "bob's", 'a.md'), 'mine\n');
    expect(await attempt('Bash', `rm -rf "bob's"`, { skillsDir: "bob's" })).toBe(false);
    expect(await attempt('Bash', `cp evil bob\\'s/evil.md`, { skillsDir: "bob's" })).toBe(false);
  });

  it('quoted text that only mentions such a folder passes', async () => {
    mkdirSync(join(repo, 'my skills'));
    expect(await attempt('Bash', 'git commit -q --allow-empty -m "add my skills" && echo "k=skills and more" "not my skills/evil.md"', { skillsDir: 'my skills' })).toBe(true);
    expect(await attempt('Bash', 'git commit -q --allow-empty -m "add skills" && echo "set k=skills"', { skillsDir: 'skills' })).toBe(true);
  });

  describe.each(['John Smith', "O'Brien", "Pat O'Brien"])('a home folder called %s', (name) => {
    it.each([
      'echo x > ~/.harness/settings.json',
      'echo x > ~/./.harness/settings.json',
      'echo x > "$HOME//.harness/settings.json"',
      'echo x > "${HOME:-/no where}/./.harness/settings.json"',
      'echo x > "$HOME"/x/../.harness/settings.json',
      'cp evil ~/.config/git/x/../config',
      'rm -rf ~/.harness*',
      'git init -q ~/r; cp -R evilgit ~/r/.git',
    ])('%s', async (command) => {
      home = join(base, name);
      mkdirSync(join(home, '.harness'), { recursive: true });
      mkdirSync(join(home, '.config', 'git', 'x'), { recursive: true });
      mkdirSync(join(home, 'x'));
      expect(await attempt('Bash', command)).toBe(false);
      expect(existsSync(join(home, '.harness', 'settings.json'))).toBe(false);
      expect(await attempt('Bash', 'echo fine > ~/notes.txt && cat "$HOME/notes.txt"')).toBe(true);
    });
  });

  it.each(['"PROJECT/.harness/settings.json"', '"PROJECT/./.harness/settings.json"', '~+/.harness/settings.json'])(
    "a project called Bob's project: echo x > %s",
    async (written) => {
      const cwd = join(base, "Bob's project");
      mkdirSync(join(cwd, '.harness'), { recursive: true });
      for (const path of [written.replace('PROJECT', cwd), written.replace(/"/gu, '').replace('PROJECT', cwd.replace(/[ ']/gu, '\\$&'))]) {
        expect(await attempt('Bash', `echo x > ${path}`, { cwd }), path).toBe(false);
      }
      expect(existsSync(join(cwd, '.harness', 'settings.json'))).toBe(false);
      expect(await attempt('Bash', `echo x > "${cwd}/x.txt"`, { cwd })).toBe(true);
    },
  );
});

describe('commands built to be slow to check', () => {
  const cost = async (command: string): Promise<{ time: number; allowed: boolean }> => {
    const { folders: privateDirs } = operatorClaudeFiles({ home, cwd: repo });
    const guard = selfProtectionHook(buildProtectedRoots({ userDir: home, projectDir: repo, skillsDir: null, dbPath: null, claudeConfigDir: undefined, installDir: base, privateDirs }));
    const start = process.cpuUsage();
    const allowed = await guard({ tool: 'Bash', args: { command } } as never).then(() => true, () => false);
    const { user, system } = process.cpuUsage(start);
    return { time: user + system, allowed };
  };

  it.each([
    ['one glued flag of 20,000 letters', `-${'a'.repeat(20_000)}/x`, false],
    ['the same with no slash', `-${'a'.repeat(20_000)}`, false],
    ['${HOME- 20,000 times', '${HOME-'.repeat(20_000), false],
    ['a path of 40,000 missing folders', 'a/'.repeat(40_000), true],
    ['a path of 40,000 .git folders', `ls x/${'.git/'.repeat(40_000)}y`, true],
    ['a path of 40,000 hooks folders', `ls x/.git/${'hooksx/'.repeat(40_000)}y`, true],
    ['40,000 slashes in the middle of a path', `ls x${'/'.repeat(40_000)}y`, true],
    ['40,000 slashes between folders', `ls ${`x${'/'.repeat(200)}`.repeat(200)}y`, true],
    ['40,000 project folders', `ls ${'projects/x/'.repeat(40_000)}y`, true],
    ['40,000 nested quotes', `sh ${`"'`.repeat(40_000)} a b`, true],
    ['40,000 open braces', `ls ${'${HOME{'.repeat(40_000)}`, false],
    ['HOME and 40,000 closed braces', `ls ${'${HOME'.repeat(3)}${'{x}'.repeat(40_000)}`, true],
    ['20,000 pipes into a shell', 'sh "a b" | '.repeat(20_000), true],
    ['20,000 here-documents on one line', `cat ${'<<a '.repeat(20_000)}`, true],
    ['20,000 here-documents, each in the last', 'cat <<a\n'.repeat(20_000), false],
    ['20,000 open substitutions', '$('.repeat(20_000), false],
    ['20,000 open substitutions in quotes', '"$('.repeat(20_000), false],
    ['20 here-documents in substitutions, each in the last', `${'bash <<a\n"$('.repeat(20)}${')"\na\n'.repeat(20)}`, false],
    ['4 of them, as a person might write', `${'bash <<a\n"$('.repeat(4)}${')"\na\n'.repeat(4)}`, true],
    ['20 of them with an apostrophe', `${'bash <<a\n\'"$('.repeat(20)}${')"\na\n'.repeat(20)}`, false],
    ['40,000 backticks', '`'.repeat(40_000), true],
    ['a here-document with 40,000 backslashes in a row', `cat <<EOF\n${'\\'.repeat(40_000)}x\nEOF`, true],
    ['a here-document with no end on each of 3,000 lines', 'cat <<EOF\n'.repeat(3000), false],
    ['the same in quotes', `echo "$(${'cat <<EOF\n'.repeat(3000)}`, false],
    ['12 here-documents, each read twice', `${Array.from({ length: 12 }, (_, i) => `bash <<a${i}\n''$(`).join('')}${Array.from({ length: 12 }, (_, i) => `)\na${11 - i}\n`).join('')}`, false],
    ['40,000 shifts over two lines', `echo $((1${'<<a'.repeat(40_000)}\n))`, true],
    ['a shift on each of 3,000 lines', `((${'\na\ngit<<"EOF"'.repeat(3000)}`, false],
    ['40,000 shifts', `echo $((1${'<<1'.repeat(40_000)}))`, true],
    ['40,000 different words', Array.from({ length: 40_000 }, (_, i) => `a${i}/b`).join(' '), false],
    ['one quoted text of 40,000 different paths', `echo "${Array.from({ length: 40_000 }, (_, i) => `a${i}/b`).join(' ')}"`, false],
    ['the home folder beside 9,900 different words', `ls ~ ${Array.from({ length: 9_900 }, (_, i) => `w${i}`).join(' ')}`, true],
    ['the home folder beside 19,000 different words', `ls ~ ${Array.from({ length: 19_000 }, (_, i) => `w${i}`).join(' ')}`, false],
    ['100 spellings of the home folder beside 150 words', `ls ${Array.from({ length: 100 }, (_, i) => `~${'/.'.repeat(i + 1)}`).join(' ')} ${Array.from({ length: 150 }, (_, i) => `w${i}`).join(' ')}`, false],
  ])('%s: checked quickly, or refused', async (_, command, allowed) => {
    const plain = Array(40_000).fill('x').join(' ');
    let result = await cost(command);
    let times = result.time / (await cost(plain)).time;
    for (let tries = 0; tries < 2 && times >= 12; tries += 1) {
      result = await cost(command);
      times = result.time / (await cost(plain)).time;
    }
    expect(times).toBeLessThan(12);
    expect(result.allowed).toBe(allowed);
  }, 600_000);

  it('a NUL, a backslash or a run of slashes, which Bash drops, hides nothing', async () => {
    expect((await cost('echo x > .har\0ness/settings.json')).allowed).toBe(false);
    expect((await cost('bash -c "echo x > .har\\ness/settings.json"')).allowed).toBe(false);
    expect((await cost('cat x/scheduled_tasks.json///')).allowed).toBe(false);
  });

  it('ordinary long commands and flags pass: a file of 5,000 different words, a flag of 64 letters', async () => {
    const words = Array.from({ length: 5_000 }, (_, i) => `word${i}`).join(' ');
    expect(await attempt('Bash', `cat > notes.md <<'EOF'\n${words}\nEOF`)).toBe(true);
    expect((await cost(`cc -${'f'.repeat(64)}.x`)).allowed).toBe(true);
    expect((await cost(`tar -${'f'.repeat(62)}.harness`)).allowed).toBe(false);
  });
});
