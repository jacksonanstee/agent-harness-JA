import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { linkReader } from './command-links.js';
import { buildProtectedRoots, selfProtectionHook, SelfProtectionViolation } from './self-protection.js';
import { UnreadableCommand } from './shell-commands.js';

// Links as a way to the user's own Claude files (ADR-0051): one the command makes itself, and one that is already there and is reached
// from another folder than the project's.

const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'cf-links-')));
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});
const home = join(base, 'jess');
const app = join(home, 'work', 'app');
for (const dir of [join(home, '.claude'), join(home, 'work', 'lib'), join(app, 'src', 'deep'), join(app, 'docs')]) mkdirSync(dir, { recursive: true });
writeFileSync(join(home, '.claude', 'notes.md'), 'x');
symlinkSync(join(home, '.claude'), join(app, 'src', 'k'));
symlinkSync(home, join(app, 'src', 'deep', 'up'));
symlinkSync(join(home, 'work', 'lib'), join(app, 'src', 'lib'));
const many = (count: number, make: (i: number) => string): string => Array.from({ length: count }, (_, i) => make(i)).join('');
for (let i = 0; i < 99; i += 1) mkdirSync(join(app, `d${i}`));

const hook = selfProtectionHook(buildProtectedRoots({ userDir: home, projectDir: app, skillsDir: null, dbPath: null, claudeConfigDir: undefined }));
const run = (command: string, cwd?: string): Promise<void> => hook({ tool: 'Bash', args: { command }, ...(cwd === undefined ? {} : { cwd }) } as never);
const denied = (command: string, cwd?: string): Promise<void> => expect(run(command, cwd)).rejects.toThrowError(SelfProtectionViolation);
const allowed = (command: string, cwd?: string): Promise<void> => expect(run(command, cwd)).resolves.toBeUndefined();

describe('a link the command makes', () => {
  it.each([
    'ln -s ~ h && cat h/.claude/notes.md',
    'ln -s ~ h',
    'ln -sfn "$HOME" h; cat h/.claude/notes.md',
    `ln -s ${home} h; cat h/.claude/notes.md`,
    'ln -s ../.. h && cat h/.claude/notes.md',
    'ln -s / h',
    '/bin/ln -s ~ h',
    'gln -s ~ h',
    'ln -s ~',
    "bash -c 'ln -s ~ h; cat h/.claude/notes.md'",
    // A wildcard for the name it was given.
    'ln -s ~ h; cat h*/.claude/notes.md',
    'ln -s ~/../j* h && cat h/.claude/notes.md',
    'ln -s {~,x} src',
    'ln -s -t src ~',
    'ln -st src ~',
    'ln -s --target-directory=src ~',
    'find ~ -maxdepth 0 -exec ln -s {} h \\;',
    // What it points at is read from the link's own folder.
    'cd src && ln -s ../../.. h && cat h/.claude/notes.md',
    'ln -s ../../.. src/h && cat src/h/.claude/notes.md',
    'ln -s ../../.. src',
    'ln -s ../../.. -t src',
    'ln -s ../k/notes.md src/deep/x && cat src/deep/x',
    'ln -s ../src/deep/up docs && cat docs/up/.claude/notes.md',
    'ln -s -t docs ../src/deep/up && cat docs/up/.claude/notes.md',
    'ln -s --target-directory=docs ../src/deep/up && cat docs/up/.claude/notes.md',
    'mkdir s; ln -s ../../.. s/h && cat s/h/.claude/notes.md',
    'ln -s .claude ../../m && cat ../../m/notes.md',
    'ln -s ../.claude ../m && cat ../m/notes.md',
    // Through one that is there.
    'ln -s src/deep/up h && cat h/.claude/notes.md',
    'ln -s src h && cat h/k/notes.md',
    'ln -s src/deep h; cat h/up/.claude/notes.md',
    // To a harmless folder, and up from there.
    'ln -s .. h && cat h/../.claude/notes.md',
    'ln -s ~/work h && cat h/../.claude/notes.md',
    'ln -s ~/work/lib lib && cat lib/../../.claude/notes.md',
    'ln -s .. h; cd h; cd -P ..; cat .claude/notes.md',
    'ln -s .. h; cd -P h/..; cat .claude/notes.md',
    'ln -s .. h; ln -s h/.. g; cat g/.claude/notes.md',
    // By a whole path through the new link.
    'ln -s .. h && cat ~/work/app/h/../.claude/notes.md',
    'ln -s .. h && cd ~/work/app/h/.. && cat .claude/notes.md',
    'ln -s src/deep h; cat ~/work/app/h/up/.claude/notes.md',
    // From where a `cd` has gone, by its name.
    'cd ..; ln -s "$PWD/.." h; cat h/.claude/notes.md',
    'cd ..; ln -s "$(pwd)/.." h; cat h/.claude/notes.md',
    'cd ../..; ln -s "$PWD" work/app/h; cat work/app/h/.claude/notes.md',
  ])('that comes to a private place is refused: %s', async (command) => {
    await denied(command);
  });

  it.each([
    'ln -s ~/work/lib lib',
    'ln -s ~/work/lib lib && cat lib/notes.md',
    'ln -s .. up && ls up',
    'ln -s ../.. src/deep/top',
    'ln -sf ../lib/x.js node_modules/.bin/x',
    'ln -s README.md docs/README.md',
    'ln -s x ~',
    'ln -s "$PWD/bin/tool" ~/bin/tool',
    'cd src; ln -s "$PWD/lib" l && cat l/notes.md && ls ~/work/app/docs/l',
    'grep -rn "ln -s ~" docs',
  ])('to another place is allowed: %s', async (command) => {
    await allowed(command);
  });
});

describe('a link that is already there', () => {
  it.each([
    'cd src && cat k/notes.md',
    'cd src && ls k',
    'cd "src" && cat ./k/notes.md',
    'cd src && cat<k/notes.md',
    'cd src && echo x > k/notes.md',
    'cd src && cat k/*.md',
    'cd src; cat {k,x}/notes.md',
    '(cd src && cat k/notes.md)',
    'pushd src; cat k/notes.md',
    "bash -c 'cd src && cat k/notes.md'",
    `cd src && python3 -c "print(open('k/notes.md').read())"`,
    'cd ~/work/app/src && cat k/notes.md',
    `cd ${app}/src && cat k/notes.md`,
    'cd src; cd k; cat notes.md',
    'cd src/deep && cat ../k/notes.md',
    'cd src/deep && cat up/.claude/notes.md',
    'cd src; cd deep; cat up/.claude/notes.md',
    'cd src; cd deep; cd up; cat .claude/notes.md',
    'cd src && cat lib/../../.claude/notes.md',
    // Two folders as deep as each other, and one that is not there yet.
    'cd docs; cd ../src; cat k/notes.md',
    'cd ../lib; cd ../app/src; cat k/notes.md',
    'mkdir x; cd x; cat ../src/k/notes.md',
    'mkdir -p x/y; cd x/y; cd ../../src; cat k/notes.md',
    'mkdir x; cd x/../src; cat k/notes.md',
    'cd src; mkdir x; cat x/../k/notes.md',
    // In a script file, beside a `~` that could be a sign.
    `cat > x.sh <<'E'\nshow(){ cat "$1/$2"; }\nshow ~ work/app/src/k/notes.md\nE`,
    `cat > x.txt <<'E'\nlcd ~ x\nput work/app/src/k/notes.md\nE`,
  ])('reached after a `cd` is refused: %s', async (command) => {
    await denied(command);
  });

  it.each([
    'tar -C src -cf - k/notes.md',
    'tar -Csrc -cf - k/notes.md',
    'tar --directory=src -cf - k/notes.md',
    'tar --directory src -cf - k',
    'tar cfC - src k/notes.md',
    'tar -cf - -C {src,k/notes.md}',
    'git -C src diff --no-index k/notes.md /dev/null',
    'env -C src cat k/notes.md',
    `env -C src python3 -c "print(open('k/notes.md').read())"`,
    'find src -execdir cat k/notes.md \\;',
    'cd src; tar -C deep -cf - up/.claude/notes.md',
    'tar -C src/deep/up -cf - .claude/notes.md',
    "bash -c 'tar -C src -cf - k/notes.md'",
    'cd ..; tar -C "$PWD/.." -cf - .claude/notes.md',
    'cd ..; git -C "$PWD/.." grep x .claude/notes.md',
    'cd src/deep; tar -C "$PWD/up" -cf - .claude/notes.md',
  ])('reached from a folder the same command names is refused: %s', async (command) => {
    await denied(command);
  });

  it.each([
    'cd src && ls lib',
    'cd src && cat lib/notes.md deep/x.ts ../docs/k/notes.md',
    'cd src && ls *',
    'cd src/deep && ls',
    'cd docs && cat k/notes.md',
    'tar -C src -cf - lib',
    'tar -C docs -cf - k/notes.md',
    'git -C src status',
    'ls src docs',
    // The two words belong to different commands.
    'ls src; cat k/notes.md',
  ])('or a word that does not come to it is allowed: %s', async (command) => {
    await allowed(command);
  });

  it('is found from the folder the call is made from', async () => {
    await denied('cat k/notes.md', join(app, 'src'));
    await denied('cd ../src && cat k/notes.md', join(app, 'docs'));
    await allowed('cat k/notes.md', join(app, 'docs'));
  });

  // No folder is listed here, so a name that is not written out is not found. The CLI's own rules and the macOS block stand behind this.
  it.each(['cat src/k*/notes.md', 'cd s* && cat k/notes.md', 'cp -RL src x'])('LIMIT, not seen: %s', async (command) => {
    await allowed(command);
  });
});

describe('a long command', () => {
  const files = (count: number): string => many(count, (i) => `src/a/b/x${i}.ts `);
  const text = many(3_000, (i) => `- src/a${i}/b.ts: the line about d${i % 99} and docs/x${i}.md\n`);
  const cost = async (command: string): Promise<{ time: number; passes: boolean }> => {
    const start = process.cpuUsage();
    const passes = await run(command).then(() => true, () => false);
    const { user, system } = process.cpuUsage(start);
    return { time: user + system, passes };
  };

  it.each([
    ['links to 5,000 files', `ln -s ${files(5_000)} docs`, true],
    ['the same with -t', `ln -s -t docs ${files(5_000)}`, true],
    ['a list of 6,000 files after a cd', `cd ~ && ls ${files(6_000)}`, true],
    ['99 steps from folder to folder', `cd d98; ${many(98, (i) => `cd ../d${i} && npm test; `)}ls ${files(300)}`, true],
    ['a text of 3,000 lines after 10 cds', `${many(10, (i) => `(cd d${i}; ls); `)}cat > notes.md <<'EOF'\n${text}EOF`, true],
    ['a path 300,000 folders up', `cd src; ls ${'../'.repeat(300_000)}x`, true],
    ['100 paths 1,000 folders up', `cd src; ls ${many(100, (i) => `${'../'.repeat(1_000)}x${i} `)}`, true],
    // More than can be looked up.
    ['99 folders and 9,000 names', `${many(99, (i) => `(cd d${i}; ls); `)}ls ${many(9_000, (i) => `x${i} `)}`, false],
    ['99 links and 5,000 files', `${many(99, (i) => `ln -s d${i} y${i}; `)}ls ${files(5_000)}`, false],
  ])('%s: checked quickly', async (_, command, passes) => {
    const plain = 'x '.repeat(40_000);
    let result = await cost(command);
    let times = result.time / (await cost(plain)).time;
    for (let tries = 0; tries < 2 && times >= 12; tries += 1) {
      result = await cost(command);
      times = result.time / (await cost(plain)).time;
    }
    expect(times).toBeLessThan(12);
    expect(result.passes).toBe(passes);
  }, 600_000);
});

it('a command with too many words to read is refused, not read as one with none', async () => {
  // One word, spelt 32,768 ways with backslashes that a shell keeps between double quotes.
  const spellings = many(32_768, (i) => `"${many(15, (at) => ((i >> at) & 1 ? '\\q' : 'q'))}" `);
  await denied(`tar -C src/deep -cf - docs/x.md ${spellings}`);
});

// A look-up can be slow: 8 ms for each name in a Mac's `/home`, which the automounter keeps.
describe('a check that takes too long', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses the command', async () => {
    const clock = vi.spyOn(performance, 'now');
    const bracket = '('; // a word to look up, and no command whose links are followed: that has a clock reading of its own
    clock.mockReturnValueOnce(0).mockReturnValue(10_000);
    await allowed(bracket);
    clock.mockReturnValueOnce(0).mockReturnValue(10_001);
    await denied(bracket);
  });

  it('cannot be made of one word: 40 ways out of a folder that is not there are read, as 40 links are', async () => {
    await allowed(`ls ${'gone/../'.repeat(40)}src`);
    await denied(`ls ${'gone/../'.repeat(41)}src`);
  });

  it('is noticed where a few words are looked up from many folders', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (now += 1)); // each look-up takes a millisecond
    const cds = many(10, (i) => `cd ../d${i}; `);
    await allowed(`cd d50; ${cds}ls ${many(100, (i) => `x${i} `)}`);
    now = 0;
    await denied(`cd d50; ${cds}ls ${many(400, (i) => `x${i} `)}`);
  });

  it('is noticed while links are followed too', () => {
    const late = (): void => {
      throw new UnreadableCommand();
    };
    const leadsIn = linkReader((path) => ({ forms: [path], resolved: true }), { home, cwd: app }, { dirs: [], homes: [] }, late);
    expect(() => leadsIn('ls src', ['src'])).toThrow(UnreadableCommand);
  });
});
