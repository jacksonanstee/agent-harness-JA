import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { signsAmong } from './command-paths.js';
import { buildProtectedRoots, selfProtectionHook, SelfProtectionViolation } from './self-protection.js';

// Text that a command writes or hands to a program, and that only looks like a way to the user's own Claude files (ADR-0051): a comment's
// `/**` and `//`, the slash of a sum, a line that starts with the word `security`. Beside each, the ways in that look much the same.

const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'cf-text-')));
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});
const home = join(base, 'jess');
const app = join(home, 'work', 'app');
for (const dir of [join(home, '.claude'), join(app, 'src')]) mkdirSync(dir, { recursive: true });
writeFileSync(join(home, '.claude', 'notes.md'), 'x');
/** `notes.md` in the user's `.claude`, as a pattern that is filled in from `/`. */
const NOTES = `${home.slice(1).replace(/[^/]+/gu, '*')}/.c*/notes.md`;

const hook = selfProtectionHook(buildProtectedRoots({ userDir: home, projectDir: app, skillsDir: null, dbPath: null, claudeConfigDir: undefined }));
const run = (command: string): Promise<void> => hook({ tool: 'Bash', args: { command } });
const denied = (command: string): Promise<void> => expect(run(command)).rejects.toThrowError(SelfProtectionViolation);
const allowed = (command: string): Promise<void> => expect(run(command)).resolves.toBeUndefined();

const doc = (start: string, lines: readonly string[]): string => `${start} <<'EOF'\n${lines.join('\n')}\nEOF`;
const file = (...lines: string[]): string => doc('cat > src/x.ts', lines);
const python = (...lines: string[]): string => doc('python3 -', lines);
const GLOB = `const FILES = '**/*.ts';`;
const SCRIPT = 'f(){ cd $2; cat **/*.json; }; f x / y';

describe('the start of a comment is no path', () => {
  it.each([
    file('/** Adds two numbers. */', 'export const add = (a: number, b: number): number => a + b;'),
    file('/**', ' * Adds two numbers.', ' * @example', ' * // first', ' */', GLOB),
    file('export interface X {', '  /** The name. */', '  name: string;', '}'),
    file('const a = 1; /** kept */'),
    file('// all files', GLOB),
    file('\t// all files', GLOB),
    file(`const X = { a: '// one', b: "// two", c: f(\`// three\`) };`, GLOB),
    file('{', '  // all files', '  "include": ["**/*.ts"]', '}'),
    file('const a = 1; // all files', GLOB),
    file(`const a = 'x' // all files`, GLOB),
    file('const b = add(a, // all files', '  1);', GLOB),
    file('const b = add(/** first */ a);'),
    file('return <p>{/* all files */}</p>;', GLOB),
    file('return <p>{/* all files */}</p>;', `const DIR = '.claude/x';`),
    file('//', '// all files', '//', GLOB),
    file('// all files', `const FILES = '**/test/*.ts';`),
    file('/* all files */', GLOB),
    `node -e "/** a note */ console.log(1)"`,
    `node -e "\n// all files\nconst f = fs.globSync('**/*.ts');\nconsole.log(f.length)"`,
    `git commit -m "$(cat <<'EOF'\ndocs: say what add does\n\n/** Adds two numbers. */ stands above it now.\nEOF\n)"`,
    // An edit by a script.
    python('s = open("src/x.ts").read()', 's = s.replace("""/** Adds. */""", """/** Adds two numbers. */""")'),
    python(`assert '/** Adds' in s`),
    `rg -n -F '/** Adds' src`,
    // Of the shell's own comments, too.
    `# see // below\nnpx eslint '**/*.ts'`,
    doc('cd src && FILES=1 .venv/bin/python -', ['s = "/** Adds. */"']),
    `DAY=$(date +%F)\n${file('/** Adds two numbers. */', GLOB)}\necho "$(wc -l < src/x.ts)"`,
    `cd $(git rev-parse --show-toplevel) && ${file('/** Adds two numbers. */')}`,
    file(`note('// all files');`, GLOB),
    // The file's own path starts with a `/` or a `~`.
    ...['/tmp/x.ts', '~/work/x.ts'].map((path) => doc(`cat > ${path}`, ['/** Adds two numbers. */', GLOB])),
    // Dots that lead nowhere up.
    file(...Array.from({ length: 120 }, (_, i) => `f(...a${i}/* all */);`)),
  ])('%s', async (command) => {
    await allowed(command);
  });

  it.each([
    'cat /**',
    'cat /** x',
    'cat "a" /** x',
    `cat 'a ' /** x`,
    `cat ''/** x`,
    'cat "$HOME"/** x',
    // Glued to an option, a name or another word.
    'env -C""// cat **/*.json',
    "tar --directory=''// -cf - **/*.json",
    `sh -c 'git -C""// add **/*.json'`,
    "x=''//\ncd $x; cat **/*.json",
    'cat x,""/** y',
    // Behind a command that prints nothing, or a variable that holds nothing.
    'cat "${x}"/** y',
    'cat "${x:-${y}}"/** z',
    'cat "${x:+${y} z}"/** y',
    'cat "${x+\n}"/** z',
    'cat `true`/** x',
    'cat "$(true)"/** x',
    "cat `echo ''`/** x",
    'cat \\\n/** x',
    'case x in x) cat /** y;; esac',
    // A form that is not known here: its bracket looks like the end of the command.
    'function f case $1 in x) cat /** y;; esac; f x',
    'shopt -s globstar dotglob; cat ~/**',
    `shopt -s globstar dotglob; x='/** x'; cat $x`,
    `bash -O globstar -O dotglob -c 'cat $1' _ '/** x'`,
    `python3 -c "import glob; print(glob.glob('/**', recursive=True))"`,
    // Lines that are words of a command, or handed to one.
    'a=(\n/**\n); cat "${a[@]}"',
    'a+=(\n/**\n); cat "${a[@]}"',
    'for f (\n/**\n) cat $f',
    doc('while read p; do cat $p; done', ['/**']),
    doc('while IFS= read p; do cat $p; done', ['/**']),
    doc('{ read p; cat $p; }', ['/**']),
    `${doc('read -r p', ['/**'])}\ncat $p`,
    `${doc('mapfile -t a', ['/**'])}\ncat "\${a[@]}"`,
    `${doc('readarray -t a', ['/**'])}\ncat "\${a[@]}"`,
    doc('xargs cat', ['/**']),
    doc('parallel cat', ['/**']),
    `fish -c 'cat {/** , x}'`,
    doc('make -f -', ['all:', '\tcat /** x']),
    doc('source /dev/stdin', ['cat /** x']),
    python('import glob', `print(glob.glob('/**', recursive=True))`),
    doc('cat > x.sh', ['cat a /*/** b']),
  ])('refused, a program would take it for a path: %s', async (command) => {
    await denied(command);
  });

  it.each([
    `cd //\ncat ${NOTES}`,
    `cd \\\n// && cat ${NOTES}`,
    `f(){ cd $1; cat **/*.json; }; f "$(true)"// x`,
    `env -C ';' // sh -c 'cat ${NOTES}'`,
    `find x -exec env -C {} true \\; // sh -c 'cat ${NOTES}'`,
    `x='\n// ' env -C / sh -c 'cat ${NOTES}'`,
    `x='// x'; cd $x; cat ${NOTES}`,
    `a=(\n//\n); cd "\${a[@]}"; cat ${NOTES}`,
    doc(`while read d; do (cd $d && cat ${NOTES}); done`, ['//']),
    doc(`while IFS=: read d; do cd $d; cat ${NOTES}; done`, ['//']),
    doc(`while IFS=$'\\n' read -r d; do cd $d; cat ${NOTES}; done`, ['//']),
    doc(`xargs -I{} sh -c 'cd {} && cat ${NOTES}'`, ['//']),
    // Shells that change into a folder when its name stands alone.
    doc('zsh -o autocd', ['//', `cat ${NOTES}`]),
    doc('fish', ['//', `cat ${NOTES}`]),
    doc('tcsh', ['set implicitcd', '//', `cat ${NOTES}`]),
    // A file with a list of names.
    doc('tar -cf - -T -', ['-C', '//', `${home.slice(1)}/.claude/notes.md`]),
  ])('refused, and other names are read from there: %s', async (command) => {
    await denied(command);
  });
});

describe('the slash of a sum is no folder', () => {
  it.each([
    file(GLOB, 'const mean = total / files.length;', 'const rest = (a - b) / 2;'),
    file(GLOB, 'const mean = (): number => {', '  return total / files.length;', '};'),
    file('// read / write', GLOB),
    file('/**', ' * Hits / misses.', ' */', GLOB),
    python('import glob', `files = glob.glob('**/*.ts', recursive=True)`, 'print(sum(sizes) / len(files))', 'half = len(files) // 2'),
    python('# hits / all', `files = glob.glob('**/*.ts', recursive=True)`),
    python(GLOB, 'mean = total \t/ \tcount'),
    `n=$(${python(GLOB, 'print(total / count)')}\n); echo "$n"`,
    python('files = root.glob("**/*.ts")', 'out = root / "out.txt"', '(root / "x.txt").write_text(s)'),
    python('var = sum((x - m) ** 2 for x in xs)', 'print(var / n)'),
    python('var = sum((x - m) ** 2 for x in xs) / n', 'print(f"{100 * var / n:.1f}")'),
    python('files = root.glob("**/*.ts")', 'out = root / "out" / name'),
    file(GLOB, 'export const Break = () => <br />;'),
    `git commit -m "docs: say who may read / write '**/*.ts'"`,
    `# lint / types\nnpx eslint '**/*.ts'`,
    `python3 -c "import glob; f = glob.glob('**/*.ts'); print(10 / len(f))"`,
    python(GLOB, 'print(a // gcd / b)', 'print(cd1 / 2)'),
    `ls **/*.ts | sed 's/ / /g'`,
    `npx eslint '**/*.ts' # half / full`,
    // Beside a shell that has its script, or a `.` that is a folder.
    `${doc('cat > x.sh', ['# lint / types', `npx eslint '**/*.ts'`])}\nbash x.sh`,
    `bash -c 'npm test'\n${python(GLOB, 'print(total / count)')}`,
    `bash scripts/build-$NAME.sh\n${python(GLOB, 'print(total / count)')}`,
    `. "$NVM_DIR/nvm.sh" && ${python(GLOB, 'print(total / count)')}`,
    `git add . && ${python(GLOB, 'print(total / count)')}`,
  ])('%s', async (command) => {
    await allowed(command);
  });

  it.each([
    'cd src && python3 -',
    'cd src; python3 -',
    'cd src\npython3 -',
    'test -f x || python3 -',
    'PYTHONPATH=src LANG=C python3 -',
    '.venv/bin/python -',
    'python3.12 -',
    'node --input-type=module -',
    'tee src/x.ts',
    'git commit -F -',
    'gh pr create --body-file -',
  ])('nor is it in what `%s` is given to read', async (start) => {
    await allowed(doc(start, [GLOB, 'mean = total / count']));
  });

  it.each([
    `cd / && cat ${NOTES}`,
    `cd / x; cat ${NOTES}`,
    `env -C / sh -c 'cat ${NOTES}'`,
    `env = chroot / sh -c 'cat ${NOTES}'`,
    `time(cd / x; cat ${NOTES})`,
    `f() {cd / x; cat ${NOTES}}; f`,
    `time(pushd / x; cat ${NOTES})`,
    `if(chroot / sh -c 'cat ${NOTES}'); then :; fi`,
    `if(/usr/sbin/chroot / sh -c 'cat ${NOTES}'); then :; fi`,
    `time(gchroot / sh -c 'cat ${NOTES}')`,
    `time(direnv exec / sh -c 'cat ${NOTES}')`,
    `time(env -C / sh -c 'cat ${NOTES}')`,
    `time(cd $x / x; cat ${NOTES})`,
    `time(cd "" / x; cat ${NOTES})`,
    `time(cd >x / x; cat ${NOTES})`,
    `y=' = ' env -C / sh -c 'cat ${NOTES}'`,
    doc('cat > conf.ini', ['chdir = /', `run = cat ${NOTES}`]),
    doc('sftp -b - host', ['lcd / x', `put ${NOTES}`]),
    // Text that a program hands to a shell.
    `python3 -c 'import os; os.system("cd / ; cat **/*.json")'`,
    `perl -e 'system("true; pushd / && cat **/*.json")'`,
    `osascript -e 'do shell script "chdir\t/ ; cat **/*.json"'`,
    python('import os', `os.system('cd // && cat **/*.json')`),
    `python3 -c "import os, glob; os.chdir('/'); print(glob.glob('**/.claude/*.md', recursive=True))"`,
    python('import glob, os', '# read / write', 'x = a / b', `os.chdir('/')`, 'print(x / n)', `print(glob.glob('**/.claude/*.md', recursive=True))`),
    python('import glob, os', 'x = a / b', `os.chdir('/')`, `print(glob.glob('**/*.md', recursive=True))`),
    python('import glob', `print(glob.glob('**/.claude/*.md', root_dir='/', recursive=True))`),
    doc('node -', ['/** the files */', `const options = { cwd: '/' };`, '// all files', `console.log(fs.globSync('**/.claude/*.md', options));`]),
  ])('refused, a program would stand in it: %s', async (command) => {
    await denied(command);
  });

  it.each([
    `f(){ cd $3; cat ${NOTES}; }; f = x / y`,
    `f(){ cd $1; cat $2; }; (f / "${NOTES}")`,
    `f(){ cd $1; cat $2; }; time(f / "${NOTES}")`,
    `f(){ cd $3; cat ${NOTES}; }; trap 'f = x / y' EXIT`,
    `f(){ cd $3; cat ${NOTES}; }; case x in x) f = x / y;; esac`,
    `for d in = x / y; do cd $d; cat ${NOTES}; done`,
    `select d in = x / y; do cd $d; cat ${NOTES}; done`,
    `set -- = x / y; cd $3; cat ${NOTES}`,
    `set -A a = x / y; cd \${a[3]}; cat ${NOTES}`,
    `sh -c 'cd $2; cat ${NOTES}' = x / y`,
    `(sudo chroot -u jess / sh -c 'cat ${NOTES}')`,
    `(env {-u,x,-C} / sh -c 'cat ${NOTES}')`,
    `tcsh -c 'set a = (x / y); cd $a[2]; cat ${NOTES}'`,
    `fish -c 'set a = x / y; cd $a[3]; cat ${NOTES}'`,
    `f(){ cd $2; cat ${NOTES}; }; x='f x / y'; $x`,
    `f(){ cd $2; cat ${NOTES}; }; x=f; x+=' x / y'; $x`,
    // A shell without a script of its own, which can be handed that text.
    doc('tee >(zsh)', [SCRIPT]),
    `(${doc('cat', [SCRIPT])}\n) | zsh`,
    `(${doc('cat', [SCRIPT])}\n) | zsh -x 2>/dev/null`,
    `(${doc('cat', [SCRIPT])}\n) | env -i zsh`,
    `. <(${doc('cat', [SCRIPT])}\n)`,
    `source <(${doc('cat', [SCRIPT])}\n)`,
    `x=$(${doc('cat', [SCRIPT])}\n); eval "$x"`,
    `x=$(${doc('cat', [SCRIPT])}\n)\nzsh -c "$x"`,
    `exec 3> >(zsh)\n${doc('cat >&3', [SCRIPT])}`,
    `${doc('cat > x.sh', [SCRIPT])}\nzsh < x.sh`,
    // The text of a here-document that comes back as words of the shell, or goes to one.
    `f(){ cd $2; cat ${NOTES}; }; f $(${doc('cat', ['x / y'])}\n)`,
    `f(){ cd $2; cat ${NOTES}; }; f $(\n${doc('python3 -', ['x / y'])}\n)`,
    `for d in \`${doc('cat', ['x / y'])}\n\`; do cd $d; cat ${NOTES}; done`,
    `for d in \${x:-$(${doc('cat', ['x / y'])}\n)}; do cd $d; cat ${NOTES}; done`,
    `. <(${doc('cat', [`f(){ cd $2; cat ${NOTES}; }`, 'f x / y'])}\n)`,
    doc('tee >(sh)', [`f(){ cd $2; cat ${NOTES}; }`, 'f x / y']),
    doc('cat > >(sh)', [`f(){ cd $2; cat ${NOTES}; }`, 'f x / y']),
    `su jess -c 'for d in x / y; do cd $d; cat ${NOTES}; done'`,
    `python3 -c 'import os; os.system("for d in x / y; do cd $d; cat ${NOTES}; done")'`,
    doc('source /dev/stdin', [`f(){ cd $3; cat ${NOTES}; }; f = x / y`]),
    doc('make -f -', ['all:', `\tfor d in x / y; do cd $$d; cat ${NOTES}; done`]),
    // In a script that is only written here: the plain ways to name the folder.
    `${doc('cat > x.sh', [`for d in x / y; do cd $d; cat ${NOTES}; done`])}\nsh x.sh`,
    `${doc('cat > x.sh', [`if true; then for d in = x / y; do cd $d; cat ${NOTES}; done; fi`])}\nsh x.sh`,
    `${doc('cat > x.sh', [`f(){ cd $1; cat ${NOTES}; }`, 'f / /tmp'])}\nsh x.sh`,
    doc('cat > x.sh', ['f(){ cd $1; cat **/*.md; }', 'f /']),
    doc('cat > x.sh', ['f(){ cd $1; cat **/*.md; }; f \\', '  / y']),
    python('import glob, os', `for d in 'x / y'.split():`, `  os.chdir(d); print(glob.glob('${NOTES}'))`),
  ])('refused, it is a word like any other: %s', async (command) => {
    await denied(command);
  });

  it.each([
    doc('cat > x.sh', [`f(){ cd $2; cat ${NOTES}; }`, 'f x / y']),
    doc('cat > x.sh', [`f(){ cd $1; cat ${NOTES}; }`, 'f \\', '// y']),
    `su jess -c 'f(){ cd $2; cat ${NOTES}; }; f x / y'`,
    `su jess -c '/** x; cat ${NOTES}'`,
    `f(){ cd $2; cat ${NOTES}; }; f $(echo 'x / y')`,
    `a=($(echo 'x / y')); cd \${a[1]}; cat ${NOTES}`,
    `cd $(echo 'x / y' | cut -d' ' -f2); cat ${NOTES}`,
    `perl -e 'for (qw(x / y)) { chdir $_; print glob("${NOTES}") }'`,
    `python3 -c "import os, glob; os.chdir('x / y'.split()[1]); print(glob.glob('${NOTES}'))"`,
    doc('cat > x.sh', ['f(){ cd $2; cat **/.claude/notes.md; }', 'f x / y']),
    file('return <p>{/* all files */}</p>;', `glob('${NOTES}');`),
  ])('refused, a pattern beside it says the name of a closed place: %s', async (command) => {
    await denied(command);
  });

  it.each(['shopt -s dotglob', 'setopt DOT_GLOB', 'setopt globdots', 'setopt GLOB_DOTS', 'shopt -s globstar', 'setopt GLOB_STAR_SHORT', 'export GLOBIGNORE=x'])('refused, a pattern finds every place after `%s`', async (setting) => {
    await denied(doc('cat > x.sh', [setting, 'f(){ cd $2; cat **/*.md; }', 'f x / y']));
  });
  it('refused, so does a pattern of Python with `include_hidden`', async () => {
    await denied(python('import glob, os', `os.chdir('x / y'.split()[1])`, `print(glob.glob('**/*.md', recursive=True, include_hidden=True))`));
  });

  it.each([
    'cd "a / b/../../../.." && cat .claude/notes.md',
    'cat "a / b / c/../../../../../.claude/notes.md"',
    'cat "a / b/../../.harness/memory/x.md"',
    'echo x > "a / b/../../.harness/skills/x.md"',
    'ln -s "a / b / c/../../../../.." h && cat h/.claude/notes.md',
  ])('refused, a `..` counts from the whole name of a folder that holds one: %s', async (command) => {
    await denied(command);
  });

  // Each of these starts again at every letter of the text when a pattern is written carelessly, and then takes minutes.
  it.each([
    ['slashes between words', `x = ${'a / '.repeat(50_000)}`],
    ['slashes', `${'/'.repeat(200_000)}x`],
    ['stars', `/${'*'.repeat(200_000)}x`],
    ['blanks', `${' '.repeat(200_000)}//x`],
    ['blanks behind a word', `x = a${' '.repeat(200_000)}b`],
    ['one word', `x = ${'a'.repeat(200_000)}`],
    ['open brackets', `f${'('.repeat(200_000)}`],
    ['signs', `f(${'* '.repeat(100_000)}`],
    ['dots and letters', `f(${'.a'.repeat(100_000)}`],
    ['comments', '// a\n'.repeat(40_000)],
    ['semicolons', '; '.repeat(100_000)],
    ['quotes', ` "`.repeat(100_000)],
    ['loops', ';for x in '.repeat(40_000)],
    ['words of loops', 'for x in '.repeat(40_000)],
    ['settings', 'a=b '.repeat(50_000)],
    ['folders in a name', 'a/'.repeat(100_000)],
    ['equals signs before a slash', `${'='.repeat(100_000)}x / y`],
    ['quotes before a comment', `(${'"'.repeat(200_000)}x`],
  ])('a long text is read in time: %s', (_label, text) => {
    const start = process.cpuUsage();
    signsAmong(new Set(['/', '/**', '//']), text);
    const { user, system } = process.cpuUsage(start);
    expect(user + system).toBeLessThan(1_000_000);
  });

  // Each name beside such a sign is looked up from the folder it could be.
  const names = Array.from({ length: 10_001 }, (_, i) => `x${i}`);
  it('a long text with a sum is allowed', async () => {
    await allowed(file(...names.slice(0, 9_000), 'x = a / b'));
  });
  it('one with more names than can be looked up is refused', async () => {
    await denied(file(...names, 'x = a / b'));
  });
});

describe('a `~` in a sentence is no folder', () => {
  it.each([
    file('Copies of ~ end in .*'),
    file('It takes about ~ 5 s for .*? here.'),
    doc('gh issue create --title x --body-file -', ['It takes about ~ 5 s for .* here.']),
  ])('%s', async (command) => {
    await allowed(command);
  });

  it.each([
    `f(){ cd $1; cat .c*/notes.md; }; f ~ x`,
    `for d in ~ x; do cd $d; cat .c*/notes.md; done`,
    doc('cat > x.sh', ['cd ~ x; cat .c*/notes.md']),
    doc('cat > x.sh', ['for d in x ~ y; do cd $d; cat .c*/notes.md; done']),
    doc('cat > x.sh', ['f(){ cd $1; cat .c*/notes.md; }', 'f ~ x']),
    // All that is in it.
    doc('cat > x.sh', ['f(){ cd $2; cp -R .* z; }', 'f x ~ y']),
    doc('cat > x.sh', ['cd ~ && cp -R .* z']),
    doc('cat > x.sh', ['cd ~ x', 'cp -R .* z']),
    doc('cat > x.sh', ['cd ~ 2>/dev/null; cp -R .* z']),
    doc('cat > x.sh', ['tar -cf z -C ~ .*']),
    doc('cat > x.sh', ['tar cfC z ~ .*']),
    doc('cat > x.sh', ['tar -cf z "-C" ~ .*']),
    doc('cat > x.sh', [`tar -cf z ''-C ~ x .*`]),
    doc('cat > x.sh', ['tar -cf z \\-C ~ .*']),
    doc('cat > x.sh', ['tar -cf z -C \\', '~ .*']),
    doc('cat > x.sh', ['cd \\', '/ && cat **/*.md']),
    // A name beside it in the text.
    doc('cat > x.txt', ['lcd ~ x', 'put .c*/notes.md']),
    doc('cat > x.txt', ['lcd ~ x', 'mget .c*']),
    doc('cat > x.txt', ['lcd ~ x', 'put .*e/notes.md']),
    doc('cat > x.sh', ['show(){ cat "$1/$2"; }', 'show ~ .claude/notes.md']),
  ])('refused, it can be one: %s', async (command) => {
    await denied(command);
  });
});

describe('a line that starts with the word `security`', () => {
  it.each([
    file('Security review done', 'no open points'),
    file('cost', 'security', 'speed'),
    doc('gh issue create --title x --body-file -', ['Area:', 'security', '', 'More soon.']),
    `git commit -m "$(${doc('cat', ['docs: tidy', '', 'security'])}\n)"`,
    doc('git commit -F -', ['docs: tidy', '', 'security gate runs first']),
    file('security - one more check'),
  ])('starts no program: %s', async (command) => {
    await allowed(command);
  });

  it.each([
    'security',
    'x=$(security < y)',
    doc('sh', ['security']),
    doc('cat > >(sh)', ['security']),
    `. <(${doc('cat', ['security'])}\n)`,
    `$(${doc('cat', ['security'])}\n) < y`,
    `\`${doc('cat', ['security'])}\n\` < y`,
    `read -r x < <(${doc('cat', ['security'])}\n); $x < y`,
    doc('cat > >(read -r x; $x < y)', ['security']),
    // The shell runs it before it comes to the line that it cannot read.
    'security < y\necho "',
    `${doc('cat', ['security']).replace('EOF', 'EOF | sh')}`,
    // A shell without a script of its own reads such a text, and `security` the lines behind its name.
    `(${doc('cat', ['security', 'export -t privKeys'])}\n) | zsh`,
    `exec 3> >(zsh)\n${doc('cat >&3', ['security', 'export -t privKeys'])}`,
    `${doc('cat > x.sh', ['security', 'export -t privKeys'])}\nzsh < x.sh`,
    file('security -i'),
    'security 2>/dev/null',
    'security 2>/dev/null -i',
    'security "$what" -t privKeys',
    'security `cat x` -t privKeys',
    'security ex* -t privKeys',
    'security ex{port,} -t privKeys',
    `security '' -i`,
    // Each command by its name, by the beginning of it, and in any letter case.
    'security export -t privKeys',
    'security exp -t privKeys',
    'security Export -t privKeys',
    'security cms -D',
    'security dump-trust-settings',
    'security new-command-of-theirs',
    // The word behind it comes from a list.
    'xargs security < x.txt',
    'xargs -I@ security @ < x.txt',
    'sudo xargs -J % security % < x.txt',
  ])('refused, it does: %s', async (command) => {
    await denied(command);
  });
});
