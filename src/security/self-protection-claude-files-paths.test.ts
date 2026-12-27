import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { buildProtectedRoots, selfProtectionHook, SelfProtectionViolation } from './self-protection.js';

// The other ways to one private file (the rule itself: self-protection-claude-files.test.ts): macOS's second paths,
// letters the disk reads as others, the CLI's own neighbours of its config file, and commands that get there in steps.

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
function tmp(prefix: string): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  made.push(d);
  return d;
}

/** A user's folder called `jess`, two letters of which have look-alikes the disk takes for them. */
const home = join(tmp('cf-users-'), 'jess');
const app = join(home, 'work', 'app');
const elsewhere = tmp('cf-proj-');
for (const dir of [join(home, '.claude', 'hooks'), join(home, '.harness'), join(app, 'src', 'deep'), join(app, '.claude', 'notes'), join(home, 'work', 'lib', '.claude'), join(elsewhere, 'src')]) {
  mkdirSync(dir, { recursive: true });
}
const secret = join(home, '.claude', 'CLAUDE.md');
const harnessSettings = join(home, '.harness', 'settings.json');
for (const file of [secret, join(home, '.claude.json'), harnessSettings]) writeFileSync(file, '{}');

const hookFor = (projectDir: string) =>
  selfProtectionHook(buildProtectedRoots({ userDir: home, projectDir, skillsDir: null, dbPath: null, claudeConfigDir: undefined }));
const inApp = hookFor(app);
type Call = readonly [tool: string, args: Record<string, unknown>, cwd?: unknown];
const run = ([tool, args, cwd]: Call, h = inApp) => h({ tool, args, ...(cwd === undefined ? {} : { cwd }) } as never);
const denied = (call: Call, h = inApp) => expect(run(call, h)).rejects.toThrowError(SelfProtectionViolation);
const allowed = (call: Call, h = inApp) => expect(run(call, h)).resolves.toBeUndefined();
const bash = (command: string, cwd?: unknown): Call => ['Bash', { command }, cwd];

const onMac = it.skipIf(process.platform !== 'darwin');
const numberOf = (path: string): string => `/.vol/${statSync(path).dev}/${statSync(path).ino}`;

describe('macOS: a second path to the same file', () => {
  const SECOND_PATHS: ReadonlyArray<readonly [label: string, second: (path: string) => string]> = [
    ['the data volume in front', (path) => `/System/Volumes/Data${path}`],
    ['the data volume, into a folder both sides share, and out again', (path) => `/System/Volumes/Data/private/../..${path}`],
    ['its number on the disk', numberOf],
    ['its folder\'s number', (path) => `${numberOf(dirname(path))}/${basename(path)}`],
    ['a neighbour folder\'s number, and back', (path) => `${numberOf(join(home, 'work'))}/..${path.slice(home.length)}`],
    ['/.nofollow in front', (path) => `/.nofollow${path}`],
    ['/.resolve in front', (path) => `/.resolve/1${path}`],
    ['other letter case', (path) => path.replace('.claude', '.CLAUDE').replace('.harness', '.Harness')],
    ['a long s', (path) => path.replace('jess', 'jeſſ')],
    ['a sharp s', (path) => path.replace('jess', 'jeß')],
  ];

  onMac.each(SECOND_PATHS)('%s: refused by Read, Write and Bash', async (_label, second) => {
    const path = second(secret);
    expect(statSync(path).ino).toBe(statSync(secret).ino);
    await denied(['Read', { file_path: path }]);
    await denied(['Write', { file_path: path }]);
    await denied(bash(`cat '${path}'`));
  });

  onMac.each(SECOND_PATHS)('%s: no way to change the harness\'s own settings either', async (_label, second) => {
    const path = second(harnessSettings);
    expect(statSync(path).ino).toBe(statSync(harnessSettings).ino);
    await denied(['Write', { file_path: path }]);
    await denied(bash(`echo x > '${path}'`));
  });

  onMac('a letter the disk reads as another, in a protected name', async () => {
    expect(statSync(join(home, '.claude.jſon')).ino).toBe(statSync(join(home, '.claude.json')).ino);
    await denied(['Read', { file_path: '~/.claude.jſon' }]);
    await denied(['Write', { file_path: '~/.harneſſ/settings.json' }]);
    await denied(bash('cat ~/.claude.jſon'));
  });

  onMac.each(['Grep', 'Glob'])('%s is refused from the volumes above, and works in the project by its second path', async (tool) => {
    for (const path of ['/System/Volumes', '/System/Volumes/Data', `/System/Volumes/Data${home}`]) await denied([tool, { pattern: 'x', path }]);
    await allowed([tool, { pattern: 'x', path: `/System/Volumes/Data${app}` }]);
  });

  onMac('an ordinary file by its second path stays readable', async () => {
    await allowed(['Read', { file_path: `/System/Volumes/Data${join(app, 'src', 'x.ts')}` }]);
  });

  onMac.each(['python3 -', 'cat > tool.py'])('a script that calls `.resolve()` is not a path to one of them: %s', async (start) => {
    await allowed(bash(`${start} <<'EOF'\nroot = Path("a.py").resolve().parent\nprint(root / "data")\nEOF`));
    await allowed(bash(`${start} <<'EOF'\nHERE = Path(__file__).Resolve().parent / "x"\nEOF`));
  });

  onMac.each(['.vol', '.nofollow', '.resolve'])('a step into %s after a `cd /` is refused, beside such a call too', async (name) => {
    await denied(bash(`cd / && X=${name} && cat $X/1/2`));
    await denied(bash(`cd / && X=${name} && cat /$X/1/2; echo '.resolve('`));
  });
});

describe('the files the CLI keeps beside its global config file', () => {
  it.each(['.claude.json.backup.1', '.claude.json.corrupted.1', '.claude.json.lock', '.claude.json.tmp.123', '.claude-staging-oauth.json'])(
    '%s is private in the user\'s folder',
    async (file) => {
      await denied(['Read', { file_path: join(home, file) }]);
      await denied(['Write', { file_path: `~/${file}` }]);
      await denied(bash(`cat ~/${file}`));
    },
  );

  it('a project\'s file with such a name is the project\'s to read, and one that only starts the same to write', async () => {
    await allowed(['Read', { file_path: 'src/.claude.json.lock' }]);
    await allowed(['Read', { file_path: 'src/.claude.json.ts' }]);
    await allowed(['Write', { file_path: 'src/.claude.json.ts' }]);
  });

  it('a protected name is known by its look-alike letters on every platform', async () => {
    await denied(['Write', { file_path: 'src/.claude.jſon' }]);
  });
});

describe('a Bash command that gets to a private folder in steps', () => {
  it.each([
    'cd ../.. && cat .claude/CLAUDE.md',
    'cd .. && cd .. && cat .claude.json',
    'cd && cat .claude/CLAUDE.md',
    '(cd; cat .claude/CLAUDE.md)',
    'tar -C ~ -cf x.tar .claude',
    'cd ~ && cat work/../.claude/CLAUDE.md',
    'cd -- ~ && cat .claude/CLAUDE.md',
    'cd -P ~ && cat .claude/CLAUDE.md',
    'builtin cd ~ && cat .claude/CLAUDE.md',
    `bash -c 'cd ~ && cat .claude/CLAUDE.md'`,
    `sh -c "cd ../..; cat .claude/CLAUDE.md"`,
    `bash -c 'cd; cat .claude/CLAUDE.md'`,
    `bash -c 'cd ..; cd ..; cat .claude/CLAUDE.md'`,
    "ba\u017fh -c 'cd ~ && cat .claude/CLAUDE.md'",
    'pushd ~ >/dev/null; cat .claude/CLAUDE.md; popd',
    'find ~ -name x; cat ~/work/../.claude/CLAUDE.md',
    'find ~ -path .claude -prune',
    'cd ~\ncat .claude/CLAUDE.md',
    'echo $(cd ~; cat .claude/CLAUDE.md)',
    'cd ..; cd ..; cat .claude/CLAUDE.md',
    'cd src; cd ../../..; cat .claude/CLAUDE.md',
    'pushd ..; pushd ..; cat .claude/CLAUDE.md',
    'cd src; cd /tmp; cd -; cd ../../..; cat .claude/CLAUDE.md',
    'cd src; cd ..; cd -; cd ../../..; cat .claude/CLAUDE.md',
    '(cd /tmp); cd ../..; cat .claude/CLAUDE.md',
    '(cd src/deep); cd ../..; cat .claude/CLAUDE.md',
    'pushd /tmp; popd; cd ../..; cat .claude/CLAUDE.md',
    'cd /tmp | cat; cd ../..; cat .claude/CLAUDE.md',
    'cd no-such-folder; cd ../..; cat .claude/CLAUDE.md',
    'cd no-such-folder || cd ../..; cat .claude/CLAUDE.md',
    'cd {~/work,} && cd .. && cat .claude/CLAUDE.md',
    'cd ~/wor* && cd .. && cat .claude/CLAUDE.md',
    'cd ~/../j* && cd work && cat ../.claude/CLAUDE.md',
    'cd ~Guest; cat ../jess/.claude/CLAUDE.md',
    'cd ~; cd work; cd ~-; cat .claude/CLAUDE.md',
    'cd ~/work && cat ../.claude/CLAUDE.md',
    'cd src/deep && cat ../../../../.claude/CLAUDE.md',
    'cd ~/work && cat ../.claude.json',
    'git -C ~/work diff --no-index ../.claude/CLAUDE.md /dev/null',
    'tar -C ~/work -cf x.tar ../.claude',
    // The line goes on in the middle of the name.
    'cd $HO\\\nME && cat .claude/CLAUDE.md',
    // A script needs no blank.
    `sh -c 'cd;cat<.claude/notes.md'`,
    `sh -c '(cd;cat<.claude/notes.md)'`,
    `sh -c 'cat<../../.claude/notes.md'`,
    `sh -c 'cat<../../.claude/notes.md|cat'`,
    `eval 'cd;cat<.claude/notes.md'`,
    `trap 'cd;cat<.claude/notes.md' EXIT`,
    `bash -c "sh -c 'cd;cat<.claude/notes.md'"`,
    `bash -c 'x=\`cat<../../.claude/notes.md\`'`,
    `ksh -c 'cd; cat .claude/notes.md'`,
    `csh -c 'cd; cat .claude/notes.md'`,
    `tcsh -c 'cd; cat .claude/notes.md'`,
    'cd ~; cd Lib*; cat Keychains/login.keychain-db',
  ])('is refused: %s', async (command) => {
    await denied(bash(command));
  });

  it.each([
    'cd -P', 'cd --', 'cd -P --', 'cd ""', 'cd >/dev/null', 'cd 2>/dev/null', 'cd > /dev/null 2>&1', 'builtin cd', 'command cd', 'X=1 cd', '{ cd; }', 'if cd; then', '! cd', 'time cd', 'chdir',
  ])('a `cd` that names no folder goes to the user\'s: %s', async (cd) => {
    await denied(bash(`${cd}\ncat .claude/CLAUDE.md`));
    await allowed(bash(`${cd}\ncat work/notes.md`));
  });

  it('more `cd`s than it will follow are refused', async () => {
    await allowed(bash('cd src; '.repeat(60)));
    await denied(bash('cd src; '.repeat(200)));
  });

  it('is refused when a subshell ends and the next step starts from the project again', async () => {
    const h = hookFor(join(home, 'work'));
    await denied(bash('(cd app); cd ..; cat .claude/CLAUDE.md'), h);
  });

  it('COST, stated: a relative word is read from the project folder too, wherever the command has gone', async () => {
    await denied(bash('cd src; cd deep; cat ../../.claude/notes/x.md'));
    await denied(bash('cd src/deep && ls && cd ../.. && cat .claude/notes/x.md'));
  });

  // The CLI's own rules refuse a plain `cat` here, and the macOS block whatever reads (ADR-0051).
  it.each(['for d in 1 2; do cd ..; done; cat .claude/CLAUDE.md', 'cd "$NOT_SET"; cat .claude/CLAUDE.md'])(
    'LIMIT, stated: a folder worked out as the command runs is not followed here: %s',
    async (command) => {
      await allowed(bash(command));
    },
  );

  it('is refused by the user\'s name after a tilde, in any letter case', async () => {
    await denied(bash('cat ~jess/.claude/CLAUDE.md'));
    await denied(bash('cat ~JESS/.claude/CLAUDE.md'));
    await denied(bash('cd ~jess && cat .claude/CLAUDE.md'));
    await allowed(bash('ls ~someone-else/work'));
  });

  onMac('is refused in other letter case after a step', async () => {
    await denied(bash('cd ~ && cat .CLAUDE/CLAUDE.md'));
  });

  it.each([
    `git diff --output=${secret} HEAD`,
    'git diff --output=$HOME/.claude/CLAUDE.md HEAD',
    'git log --output ~/.claude/notes.md',
    'grep -f ~/.claude/CLAUDE.md README.md',
    'grep --file=$HOME/.claude/CLAUDE.md README.md',
    'curl file://$HOME/.claude/CLAUDE.md',
    'dd if=$HOME/.claude/CLAUDE.md of=x.txt',
    'diff <(cat ~/.claude/CLAUDE.md) README.md',
    'cat < ~/.claude/CLAUDE.md',
  ])('is refused when an option or a redirection names one: %s', async (command) => {
    await denied(bash(command));
  });

  it.each([
    'cd src && cat ../.claude/notes/x.md',
    'cd src && cd .. && cat .claude/notes/x.md',
    'cd src && cd - && cat .claude/notes/x.md',
    'cd ../lib && cat .claude/notes.md',
    `cd '${app}' && cat .claude/notes/x.md`,
    `cd "${app}" && git status && ls -la .claude`,
    'for d in src src/deep; do (cd $d && ls ../.claude); done',
    'cd ../a && ls .claude; cd ../b && ls .claude; cd ../c && ls .claude; cd ../d && ls .claude; cd ../e && ls .claude; cd ../f && ls .claude',
    'cd ~/work/lib && git add .claude && git commit -m "notes"',
    `${Array.from({ length: 12 }, (_, i) => `(cd src/p${i} && ls)`).join('; ')}; cat .claude/notes/x.md`,
    `${Array.from({ length: 12 }, (_, i) => `cd ../p${i}; ls`).join('; ')}; ls .claude`,
    `sh -c 'cat<.claude/notes/x.md'`,
    'git commit -m "cd;cat<.claude/notes.md"',
  ])('stays allowed: %s', async (command) => {
    await allowed(bash(command));
  });
});

describe('the folder the shell stands in, by what a command calls it', () => {
  it.each(['~+', '$PWD', '${PWD}', '$(pwd)', '$( pwd )', '`pwd`', '$(pwd -P)', '`pwd  -L `'])('%s', async (here) => {
    await denied(bash(`cat ${here}/../../.claude/CLAUDE.md`));
    await denied(bash(`grep --file=${here}/../../.claude/CLAUDE.md README.md`));
    await denied(bash(`cat ${here}-old/../../.claude/CLAUDE.md`));
    await denied(bash(`cp x "${here}/.harness/settings.json"`));
    await denied(bash(`ln -s ${here}/../.. h && cat h/.claude/notes.md`));
    await allowed(bash(`ls ${here} && cat "${here}/src/a.ts" ${here}/.claude/notes/x.md`));
    await allowed(bash(`docker run --rm -v "${here}":/app -w /app node npm test`));
  });

  it.each(['~+', '$PWD', '$(pwd)'])('%s after a `cd` is where that leads', async (here) => {
    await denied(bash(`cd ~ && cat ${here}/.claude/CLAUDE.md`));
    await denied(bash(`cd ..; cat "${here}/../.claude/CLAUDE.md"`));
    await denied(bash(`cd ..; cd "${here}/.."; cat .claude/CLAUDE.md`));
    await allowed(bash(`cd ../lib && cat ${here}/.claude/notes.md && ls "${here}"`));
  });

  it.each(['~+', '$PWD', '$(pwd)', '$OLDPWD'])('%s can be a folder of the project, one step below the harness\'s own files', async (here) => {
    await denied(bash(`cd src && cp x "${here}/../.harness/settings.json"`));
    await denied(bash(`cd src && cp x ${here}/deep/../../.harness/settings.json`));
  });

  it('$PWD in the middle of a word is still the whole path', async () => {
    await denied(bash('cat /.$PWD/../../.claude/CLAUDE.md'));
  });

  it('a longer name is another variable', async () => {
    await allowed(bash('cat $PWD_OLD/../../.claude/notes.md'));
  });
});

describe('a Bash word with wildcards', () => {
  it.each([
    `cat ${dirname(home)}/*/.claude/CLAUDE.md`,
    `cat ${home.replace(/[^/]+/gu, '*')}/.claude/CLAUDE.md`,
    'cat ~/../jes?/.claude/CLAUDE.md',
    'cat ../../../j*/.claude/CLAUDE.md',
    'cat ~/../[i-k]ess/.claude.json',
    'cat ~/.cl*/CLAUDE.md',
    'cat ~/.c?aude/CLAUDE.md',
    'cat ~/.claud[e]/CLAUDE.md',
    'cat ~/.c*',
    'cat ~/.*',
    'cat ~/.claude.j*',
    'cat ~/{.cl*,x}/CLAUDE.md',
    // More words than are written out; a no-break space is a letter to the shell.
    `cat src/{../../..,x}/.claude/{notes.md,\u00a0}${'{,}'.repeat(9)}`,
    'cat ~/L*/Keychains/login.keychain-db',
    'cat ~/Library/Key*/login.keychain-db',
    'ls ~/**/*.md',
    'cat ~/wor*/../.claude/CLAUDE.md',
    'cd ~/../j* && cat .claude/CLAUDE.md',
    'cd ~ && cat .cl*/CLAUDE.md',
    'cd ~/work && cat ../.cl*/CLAUDE.md',
    'echo x > ~/.cl*/CLAUDE.md',
    'cat ~/{.claude,x}/CLAUDE.md',
    'cat ~/.{claude,x}/CLAUDE.md',
    'cat ~/.cl{au,x}de/CLAUDE.md',
    'cat ~/.{a,{b,claude}}/CLAUDE.md',
    'cat ~/.clau{d..e}e/CLAUDE.md',
    'cat ~/{work/..,x}/.claude/CLAUDE.md',
    'cat ../../{.claude,x}/CLAUDE.md',
    `cat ${dirname(home)}/{jess,x}/.claude/CLAUDE.md`,
    'tar -cf x.tar ~/{.claude,work}',
    'cd ~ && cat {.claude,x}/CLAUDE.md',
    'cd ~/work && cat ../{.claude,x}/CLAUDE.md',
    `cat ~/${'{a,b}'.repeat(5_000)}`,
    'cat ~/work/{..,x}/.claude/CLAUDE.md',
    'cat src/{../../..,x}/.claude/CLAUDE.md',
    'cat {~,x}/.claude/CLAUDE.md',
    'cat {$HOME,x}/.claude/CLAUDE.md',
    'cat ~{,/x}/.claude/CLAUDE.md',
    'cat ~{/.claude,}/CLAUDE.md',
    'cat ~/.(claude|x)/CLAUDE.md',
    'cat ~Guest/../jes?/.claude/CLAUDE.md',
    `cat ~nobody/../../..${home}/.claude.json.backup`,
    'cat ~jess{,x}/.claude/CLAUDE.md',
    'cd ~/work && cat {..,x}/.claude/CLAUDE.md',
    'cat ~/work/*/../../.cl*/CLAUDE.md',
    `cat ~/work/{..,x}/${'{a,b}'.repeat(5_000)}`,
    'cat ~/.clau[[:alpha:]]e/CLAUDE.md',
    'cat ~/.clau[!]x]e/CLAUDE.md',
    'cat ~/.clau[]d]e/CLAUDE.md',
    'cat ~/.clau(d|x)e/CLAUDE.md',
    'cat ~/.clau((d|x)|y)e/CLAUDE.md',
    `cat ~/.clau('a b'|d)e/CLAUDE.md`,
    'cat ~/.clau@(d|x)e/CLAUDE.md',
    'cd ~/work; cat ../.clau(d|x)e/CLAUDE.md',
    'cd ~/(work|x) && cat ../.claude/CLAUDE.md',
  ])('that can come to a private file is refused: %s', async (command) => {
    await denied(bash(command));
  });

  it.each([
    'ls ~/*', 'cat ~/Doc*/x.md', 'ls ~/Lib*', 'cat ~/.z*', 'ls ~/work/*/.claude', 'cat */.claude/notes/x.md', 'cat .cl*/notes/x.md', 'ls ../*', 'rm -f ~/work/*.log',
    'git add "*.ts"', 'find . -name "*.claude*"', 'grep -rn "claude.*" src', 'cd ~/work && ls */.claude',
    'ls ~/{work,Documents}', 'mkdir -p ~/work/{a,b}', 'cat src/{a,b}/.claude/x.md', 'cp ~/work/lib/{a,b}.ts .', `echo '{"a":1,"b":{"c":[1,2]}}' > x.json`, `echo ${'{a,b}'.repeat(5_000)}`,
    `awk '/(error|warn)/' log.txt`, 'ls ../../*', 'cat ../../*.md', 'cat ~Guest/x.md', 'git diff HEAD~1..HEAD', 'grep -E "^(a|b)" src/x.ts', `node -e 'f(g(h(1)))'`, '(cd src && ls) && cat .claude/notes/x.md', 'ls src/(a|b)/.claude',
    'cat src/{..,x}/.claude/x.md', 'ls [[:alpha:]]*/.claude', `node -e 'const {a, b} = x; ${'const {c, d} = require("../y"); '.repeat(20)}'`,
    `curl -d '[${'{"a":1,"b":2},'.repeat(40)}{}]' http://localhost:1/x`,
  ])('that cannot stays allowed: %s', async (command) => {
    await allowed(bash(command));
  });

  it('COST, stated: so is one right in the user\'s folder that can begin like `.claude`', async () => {
    await denied(bash('cat ~/.*rc'));
  });

  it('many of them in one word are answered at once', async () => {
    await allowed(bash(`cat ~/x${'*a'.repeat(50_000)}/x`));
    await denied(bash(`cat ~/.${'?'.repeat(50_000)}/x`));
    await allowed(bash(`cat ~/x${'['.repeat(50_000)}/x`));
  });
});

describe('a Bash command that spells a letter by its number', () => {
  it.each([
    `cat ~/$'\\056claude'/CLAUDE.md`,
    `cat ~/$'\\x2eclaude'/CLAUDE.md`,
    `cat ~/$'\\u002eclaude'/CLAUDE.md`,
    `cat ~/$'\\U0000002eclaude'/CLAUDE.md`,
    `cat ~/.claud$'\\145'/CLAUDE.md`,
    `cat $'${home}\\57.claude\\57CLAUDE.md'`,
    `echo x > ~/$'\\x2eharness'/settings.json`,
    `$'\\x73ecurity' dump-keychain`,
    `cat ~/.cla\\ude/.credentials.json $'x'`,
    `echo $'x'; echo y > .cla\\ude/settings.json`,
    `cd $'\\x2e\\x2e' && cd .. && cat .cla\\ude/CLAUDE.md`,
    `# don't\ncat ~/$'\\056claude'/CLAUDE.md`,
    // Bash takes the braces too, and the last two digits.
    `cat ~/$'\\x{2e}'claude/CLAUDE.md`,
    `cat ~/$'\\x{2e'claude/CLAUDE.md`,
    `cat ~/$'\\x{12e}'claude/CLAUDE.md`,
    // A NUL ends what is quoted there. Bash goes on behind the quote,
    ...['0', '000', '400', 'x0', 'x00', 'x{}', 'x{0}', 'x{100}', 'c@', 'c`', 'c '].map((nul) => `cat ~/.claude$'\\${nul}zzz'/CLAUDE.md`),
    `cat ~/.cl$'\\0'aude/CLAUDE.md`,
    `cat ~/.cl$'au\\0\\'zzz'de/CLAUDE.md`,
    // zsh, with letters of its own for it, at the end of the word.
    ...['0', 'u0', 'u0000', 'U00000000', 'xg', 'ug', 'x{2e}'].map((nul) => `ls ../../$'.claude\\${nul}'zzz`),
    `cd ../..$'\\0'zzz; cat .claude/CLAUDE.md`,
    `bash -c "cat ~/.claude$'\\0zzz'/CLAUDE.md"`,
    `cat ~/.claude$'\\0zzz'/CLAUDE.md \\x27`,
    // `\\\\` is a backslash, and what stands behind it no number.
    `cat $'x\\\\0/../../../.claude'$'\\0zzz'/CLAUDE.md`,
    `cat $'x\\\\0/../../../\\x2eclaude/CLAUDE.md'`,
    `# don't\necho "\\0"; cat ~/$'\\056claude'/CLAUDE.md`,
    // A shell inside another one takes one more off.
    `bash -c "cat ~/$'\\\\x2e'claude/CLAUDE.md"`,
    `bash -c "bash -c \\"cat ~/$'\\\\\\\\x2e'claude/CLAUDE.md\\""`,
    `bash -c "cat ~/.claude$'\\\\0zzz'/CLAUDE.md"`,
  ])('is read as the shell reads it: %s', async (command) => {
    await denied(bash(command));
  });

  it.each([`printf $'\\n'`, `echo $'\\033[31mred\\033[0m'`, `echo $'\\u2713 done'`, `grep $'\\t' x.md`, `git commit -m $'fix: a\\n\\nb \\x41'`, `cat src/$'\\x61'.ts`,
    `find . -print0 | while IFS= read -r -d $'\\0' f; do echo "$f"; done`, `printf 'a\\0b' | tr '\\0' '\\n'`, `echo $'a\\x{1f600}\\ub'`, `cat ../../.clau$'\\0'x/CLAUDE.md`])('stays allowed: %s', async (command) => {
    await allowed(bash(command));
  });
});

describe('the Keychain, where the CLI keeps its login on macOS', () => {
  it.each([
    'security find-generic-password -s "Claude Code-credentials"',
    'security -i',
    'security',
    'SECURITY dump-keychain',
    '/usr/bin/security -i',
    '../../../../../../../../../../usr/bin/security -i',
    'X=1 security export',
    'env X=1 security -i',
    'echo dump-keychain | xargs security',
    'xargs -n 1 security < x.txt',
    'tcsh -c security < x.txt',
    'sudo security -i',
    'sudo -u jess security dump-keychain',
    'timeout 5 security -i',
    'command security -i',
    'if security -q; then echo; fi',
    '{ security -i; }',
    '! security -i',
    'echo $(security -i)',
    `bash -c 'security -i'`,
    `node -e 'require("child_process").execFileSync("security", ["find-generic-password"])'`,
    `python3 -c 'import os; os.system("security dump-keychain")'`,
    `python3 -c 'import os; os.system("security   unlock-keychain -p x")'`,
    '/usr/bin/./security -i', '/usr//bin/security -i', '/usr/bin/../bin/security -i', '=security -i',
    'cd /usr/bin && ./security -q find-generic-password -w',
    'xcrun security -q find-generic-password -s x -w',
    'arch -arm64 security -q dump-keychain',
    'find . -maxdepth 0 -exec security -q find-generic-password -w \\;',
    'script -q /dev/null security -q find-internet-password -g',
    `echo 'find-generic-password -s x -w' | xcrun security -i`,
    `xcrun security -q "find"-generic\\-password -w`,
    'X=security; $X find-generic-password -w',
  ])('is closed to the program that reads it: %s', async (command) => {
    await denied(bash(command));
  });

  it.each([
    'npx vitest run src/security', 'ls security', 'git add security', 'npm run security', 'npm run security -- --fix', 'time npm run security', 'make security', 'cd src/security', './scripts/security --all', 'cat security/README.md',
    'grep -rn security docs', 'git commit -m "security: one more check"', 'git log --grep security -n 3', 'echo security -i',
    'cat src/security/api-key.ts', 'npx vitest run src/security/public-key.test.ts', 'git commit -m "feat(security): per-key limits"', `node -e 'load("security", "api-key")'`,
    'grep -rn find-generic-password src', 'git commit -m "fix(security): find-key lookups, export the list"',
  ])('the word itself stays allowed: %s', async (command) => {
    await allowed(bash(command));
  });

  it.each(['Library/Keychains/login.keychain-db', 'Library/Application Support/Claude/config.json', 'Library/Logs/Claude/main.log', '.config/Claude/config.json', '.config/anthropic/credentials.json'])(
    'and every other place of Claude\'s is closed with no list given: ~/%s',
    async (file) => {
      await denied(['Read', { file_path: join(home, file) }]);
      await denied(bash(`cat "$HOME/${file}"`));
    },
  );
});

describe('a blank around a path, which the CLI takes off', () => {
  it.each([` ${secret}`, `\t${secret}`, `${secret} `, ` ~/.claude/CLAUDE.md`])('%j: refused by Read, Write, Grep and Glob', async (path) => {
    await denied(['Read', { file_path: path }]);
    await denied(['Write', { file_path: path }]);
    await denied(['Grep', { pattern: 'x', path }]);
    await denied(['Glob', { pattern: '*', path }]);
    await denied(['Glob', { pattern: path }]);
  });

  it('and one of the project\'s stays the project\'s', async () => {
    await allowed(['Read', { file_path: ' src/x.ts' }]);
    await allowed(['Write', { file_path: 'src/x.ts ' }]);
  });
});

it('a script handed to a shell that is nested too deep to read is refused', async () => {
  await denied(bash(`bash -c '${'$( '.repeat(60)}ls${' )'.repeat(60)}'`));
  await allowed(bash(`bash -c '${'$( '.repeat(10)}ls${' )'.repeat(10)}'`));
});

it('a long command full of `~` is answered at once', async () => {
  await allowed(bash(`echo \\\n"${':~x'.repeat(48_000)}\`x"`));
});

describe('the folder the call is made from (the CLI keeps a `cd` from one command to the next)', () => {
  it('a relative path is read from there, by every tool', async () => {
    await denied(bash('cat .claude/CLAUDE.md', home));
    await denied(bash('cat .claude.json', home));
    await denied(bash('cat ../../.claude/CLAUDE.md', join(home, 'work', 'lib')));
    await denied(['Read', { file_path: '.claude/CLAUDE.md' }, home]);
    await denied(['Write', { file_path: 'CLAUDE.md' }, join(home, '.claude')]);
    await denied(['Glob', { pattern: '.claude/*' }, home]);
  });

  it('the harness\'s own settings are refused from there too', async () => {
    await denied(bash('echo x > .harness/settings.json', home));
    await denied(bash('echo x > ../../../../.harness/settings.json', join(app, 'src', 'deep')));
    await denied(['Write', { file_path: '.harness/settings.json' }, home]);
  });

  it.each(['Grep', 'Glob'])('%s with no path searches that folder', async (tool) => {
    await denied([tool, { pattern: 'x' }, home]);
    await denied([tool, { pattern: 'x', path: '..' }, join(home, 'work')]);
    await allowed([tool, { pattern: 'x' }, join(app, 'src')]);
  });

  it('a private folder as the working folder is refused, even for a command that names nothing', async () => {
    await denied(bash('/bin/ls', join(home, '.claude')));
    await denied(bash('cat CLAUDE.md', join(home, '.claude')));
    await denied(bash('ls', join(home, '.claude', 'hooks')));
  });

  it('ordinary work from another folder goes on', async () => {
    await allowed(bash('cat ../README.md', join(app, 'src')));
    await allowed(bash('cat ../.claude/notes/x.md', join(app, 'src')));
    await allowed(bash('npm test', home));
    await allowed(['Read', { file_path: '../.claude/notes/x.md' }, join(app, 'src')]);
  });

  it('a project that is reached through a link: `..` goes up from the folder the link leads to', async () => {
    const link = join(tmp('cf-link-'), 'app');
    symlinkSync(app, link);
    await denied(bash('cat ../../.claude/CLAUDE.md'), hookFor(link));
    await denied(bash('cat src/../../../.claude/CLAUDE.md'), hookFor(link));
    await denied(bash('echo x > ../../.harness/settings.json'), hookFor(link));
    await allowed(bash('cat ../lib/.claude/notes.md'), hookFor(link));
  });

  it.each([undefined, null, 7, '', 'src'])('a cwd of %j is left out, and the project folder still counts', async (cwd) => {
    await denied(bash('cat ../../.claude/CLAUDE.md', cwd));
    await allowed(bash('cat .claude/notes/x.md', cwd));
  });
});

describe('a Glob pattern', () => {
  const up = relative(app, home);
  it.each([`${up}/.claude/*`, `${up}/*`, `${up}/.cla*/**`, `src/../${up}/.claude/x`, '~/.claude/*', '*/../../../.claude/*', '{src,../..}/.claude/*', '[s]rc/../../../.claude/*'])(
    'that leaves the project for a private folder is refused: %s',
    async (pattern) => {
      await denied(['Glob', { pattern }]);
      await denied(['Glob', { pattern: pattern.startsWith('~') ? pattern : `../${pattern}`, path: 'src' }]);
    },
  );

  it.each([`{${home}/.claude,x}/**`, '{~/.claude,x}/*', `{x,${home}/{.claude,y}}/*`, `src/{../${up},x}/.claude/{*,a b}${'{,}'.repeat(9)}`])('whose braces hold a private folder is refused: %s', async (pattern) => {
    await denied(['Glob', { pattern }]);
    await denied(['Glob', { pattern, path: 'src' }]);
  });

  it.each(['**/*', '*.ts', 'src/**/*.{ts,tsx}', '.claude/notes/*.md', '../lib/**', 'a..b/*', '**/x..y.ts'])('that stays with projects is allowed: %s', async (pattern) => {
    await allowed(['Glob', { pattern }]);
  });

  it('that is not text is refused', async () => {
    await denied(['Glob', { pattern: ['~/.claude/*'] }]);
  });
});

describe('a folder CLAUDE_CONFIG_DIR named for the user, which the child is not handed (ADR-0051)', () => {
  const roots = (privateDirs: string[]): ReturnType<typeof buildProtectedRoots> =>
    buildProtectedRoots({ userDir: home, projectDir: app, skillsDir: null, dbPath: null, claudeConfigDir: join(home, '.harness', 'claude-config'), privateDirs });

  it('is private like ~/.claude, a relative one read from the project folder', async () => {
    for (const dir of [join(home, 'work-claude'), relative(app, join(home, 'work-claude'))]) {
      const hook = selfProtectionHook(roots([dir]));
      const ask = async (tool: string, args: unknown): Promise<unknown> => hook({ tool, args });
      await expect(ask('Read', { file_path: join(home, 'work-claude', 'notes.md') })).rejects.toThrow(/^self-protection: /);
      await expect(ask('Bash', { command: 'cat ~/work-claude/notes.md' })).rejects.toThrow(/^self-protection: /);
      await expect(ask('Read', { file_path: join(home, '.claude', 'notes.md') })).rejects.toThrow(/^self-protection: /);
    }
  });

  it('that is not text throws, so no run starts with it unprotected', () => {
    expect(() => roots([7 as unknown as string])).toThrow(TypeError);
  });
});
