import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type ClaudeFiles, claudeFilesDenyRules, linkedPlaces, operatorClaudeFiles, pathNames, realPath } from './claude-files.js';
import { buildProtectedRoots, selfProtectionHook, SelfProtectionViolation } from './self-protection.js';

let base: string;
beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'cf-list-')));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

describe('realPath', () => {
  it('follows links, and keeps what does not exist yet as written', () => {
    mkdirSync(join(base, 'real'));
    symlinkSync(join(base, 'real'), join(base, 'link'));
    expect(realPath(join(base, 'link', 'not', 'there'))).toBe(join(base, 'real', 'not', 'there'));
  });

  it('follows a link to a place that does not exist', () => {
    symlinkSync(join(base, 'gone'), join(base, 'link'));
    expect(realPath(join(base, 'link', 'x'))).toBe(join(base, 'gone', 'x'));
  });

  it.skipIf(process.platform !== 'darwin')('spells what exists as it is on disk: macOS compares a sandbox path letter by letter', () => {
    mkdirSync(join(base, 'Home', '.claude'), { recursive: true });
    expect(realPath(join(base, 'HOME', '.CLAUDE', 'New'))).toBe(join(base, 'Home', '.claude', 'New'));
    expect(realPath(`/System/Volumes/Data${join(base, 'HOME')}`)).toBe(join(base, 'Home'));
  });

  it('throws where the links never end, so no caller goes on with half an answer', () => {
    symlinkSync(join(base, 'b'), join(base, 'a'));
    symlinkSync(join(base, 'a'), join(base, 'b'));
    expect(() => realPath(join(base, 'a'))).toThrow(/could not be followed/);
  });
});

/** What Claude keeps outside its config folder: logins, the desktop app's data and logs, and the CLI's logs. */
const elsewhere = (home: string): string[] =>
  [
    'Library/Keychains', 'Library/Application Support/Claude', 'Library/Logs/Claude', 'Library/Caches/claude-cli-nodejs',
    '.cache/claude-cli-nodejs', '.config/Claude', '.config/anthropic',
  ].map((dir) => join(home, dir));

describe('operatorClaudeFiles', () => {
  it('lists ~/.claude first, and the CLI\'s own default is the same folder', () => {
    expect(operatorClaudeFiles({ home: '/h', cwd: '/p' })).toEqual({ home: '/h', folders: ['/h/.claude', ...elsewhere('/h')], own: '/h/.claude' });
  });

  it('lists the folder CLAUDE_CONFIG_DIR named for the user, once, and the one the child is handed', () => {
    expect(operatorClaudeFiles({ home: '/h', cwd: '/p', named: 'work', own: '/h/.harness/claude-config' })).toEqual({
      home: '/h',
      folders: ['/h/.claude', ...elsewhere('/h'), '/p/work'],
      own: '/h/.harness/claude-config',
    });
    expect(operatorClaudeFiles({ home: '/h', cwd: '/p', named: '/h/.claude/' }).folders).toEqual(['/h/.claude', ...elsewhere('/h')]);
    expect(operatorClaudeFiles({ home: '/h', cwd: '/p', named: '', own: '' })).toEqual({ home: '/h', folders: ['/h/.claude', ...elsewhere('/h')], own: '/h/.claude' });
  });

  it('does not list the child\'s own folder among the user\'s', () => {
    expect(operatorClaudeFiles({ home: '/h', cwd: '/p', named: '/h/.harness/c', own: '/h/.harness/c' }).folders).toEqual(['/h/.claude', ...elsewhere('/h')]);
  });

  it.each(['', 'home', './x'])('refuses a home of %j: a relative one would protect nothing', (home) => {
    expect(() => operatorClaudeFiles({ home, cwd: '/p' })).toThrow(/absolute/);
  });
});

/** Makes these links in a made-up home (where each lies, and what it says) and lists its Claude files. */
function filesWith(links: Readonly<Record<string, string>>): ClaudeFiles {
  const home = join(base, 'home');
  for (const [at, to] of Object.entries(links)) {
    mkdirSync(dirname(join(home, at)), { recursive: true });
    symlinkSync(to, join(home, at));
  }
  return operatorClaudeFiles({ home, cwd: join(home, 'work', 'app'), named: join(home, 'named'), own: join(home, '.harness', 'c') });
}

/** What the list holds for those links, as seen from the home. */
function placesFor(links: Readonly<Record<string, string>>): string[] {
  const { home, folders } = filesWith(links);
  const fixed = [join(home, '.claude'), ...elsewhere(home), join(home, 'named')];
  expect(folders.slice(0, fixed.length)).toEqual(fixed);
  return folders.slice(fixed.length).map((dir) => relative(home, dir)).sort();
}

describe('operatorClaudeFiles, for the links in those folders', () => {
  it('lists where each leads by its real name: a folder, a file, and what is not there yet', () => {
    mkdirSync(join(base, 'home', 'dots', 'skills'), { recursive: true });
    writeFileSync(join(base, 'home', 'dots', 'settings.json'), '{}');
    const links = { '.claude/skills': '../dots/skills', '.claude/settings.json': join(base, 'home', 'dots', 'settings.json'), '.claude/a/b/c': '../../../gone' };
    expect(placesFor(links)).toEqual(['dots/settings.json', 'dots/skills', 'gone']);
  });

  it('looks into every closed folder, and into each place it finds', () => {
    const links = { 'Library/Application Support/Claude/a': '../../../one', 'named/b': '../two', '.claude/skills': '../dots', 'dots/mine': '../three' };
    expect(placesFor(links)).toEqual(['dots', 'one', 'three', 'two']);
  });

  it('lists the name a link gives as well, where another link lies on the way: that one must stay in place', () => {
    mkdirSync(join(base, 'home', 'Documents', 'dots', 'skills'), { recursive: true });
    expect(placesFor({ dots: 'Documents/dots', '.claude/skills': '../dots/skills' })).toEqual(['Documents/dots/skills', 'dots/skills']);
  });

  it('lists each such name, also where the place itself is closed already', () => {
    mkdirSync(join(base, 'home', 'dots', 'skills'), { recursive: true });
    expect(placesFor({ alias: 'dots', '.claude/a': '../dots/skills', '.claude/b': '../alias/skills' })).toEqual(['alias/skills', 'dots/skills']);
  });

  it('lists each such name, also for a closed folder that lies in the project', () => {
    mkdirSync(join(base, 'home', 'work', 'app', 'config', 'skills'), { recursive: true });
    expect(placesFor({ named: 'work/app/config', alias: 'work/app', '.claude/a': '../alias/config/skills' })).toEqual(['alias/config/skills']);
  });

  it.each([
    ['in the project', '../work/app/link/skills'],
    ['in the project, however that is reached', '../alias/link/skills'],
    ['in the project after another one', '../first/skills'],
  ])('leaves out a name that leads through a link %s: like the project, that link stays open', (_name, to) => {
    mkdirSync(join(base, 'home', 'dots', 'skills'), { recursive: true });
    expect(placesFor({ 'work/app/link': '../../dots', alias: 'work/app', first: 'work/app/link', '.claude/a': to })).toEqual(['dots/skills']);
  });

  it.skipIf(process.platform !== 'darwin')('leaves out such a name in any letter case, as macOS finds it', () => {
    mkdirSync(join(base, 'home', 'dots', 'skills'), { recursive: true });
    expect(placesFor({ 'work/app/link': '../../dots', '.claude/a': '../WORK/App/link/skills' })).toEqual(['dots/skills']);
  });

  it.each(['work/app', 'alias'])('lets the agent search a whole project, given as %s, that a link in ~/.claude leads through', async (project) => {
    const home = join(base, 'home');
    mkdirSync(join(home, 'dots', 'skills'), { recursive: true });
    filesWith({ 'work/app/link': '../../dots', alias: 'work/app', '.claude/a': '../work/app/link/skills' });
    const cwd = join(home, project);
    const files = operatorClaudeFiles({ home, cwd, own: join(home, '.harness', 'c') });
    const hook = selfProtectionHook(buildProtectedRoots({ projectDir: cwd, userDir: home, claudeConfigDir: files.own, skillsDir: null, dbPath: null, privateDirs: files.folders }));
    for (const [tool, args] of [['Grep', { pattern: 'x' }], ['Glob', { pattern: '**/*.md' }], ['Bash', { command: 'cat **/*.md' }]] as const) await expect(hook({ tool, args, cwd }), tool).resolves.toBeUndefined();
    await expect(hook({ tool: 'Bash', args: { command: 'cat link/skills/x' }, cwd })).rejects.toThrow(SelfProtectionViolation);
  });

  it('does not list the name a link gives where that names another place', () => {
    mkdirSync(join(base, 'home', 'Documents', 'dots'), { recursive: true });
    // To the kernel `dots/..` is `Documents`; written out it is the home.
    expect(placesFor({ dots: 'Documents/dots', '.claude/skills': '../dots/../skills' })).toEqual(['Documents/skills']);
  });

  it('adds nothing for a link that stays in a closed folder', () => {
    expect(placesFor({ '.claude/a': 'b', '.claude/c': '../Library/Keychains/x', '.claude/d': join(base, 'home', '.claude', 'e') })).toEqual([]);
  });

  it.each([
    ['the home folder', '..'],
    ['a folder above it', '../..'],
    ['the project', '../work/app'],
    ['a folder in the project', '../work/app/skills'],
    ['a folder above the project', '../work'],
    ["the child's own folder", '../.harness/c'],
    ["a folder in the child's own", '../.harness/c/skills'],
    ["a folder above the child's own", '../.harness'],
    ['the temporary folder', '../tmp'],
    ['/tmp', '/tmp'],
    ['a program of the system', '/usr/bin/env'],
    ['/dev/null', '/dev/null'],
    ["the harness's own code", resolve('dist')],
    ['the folder the harness lies in', resolve('.')],
    ['a file of the harness', resolve('dist', 'cli.js')],
  ])('leaves open: %s', (_name, to) => {
    vi.stubEnv('TMPDIR', join(base, 'home', 'tmp'));
    expect(placesFor({ '.claude/link': to, '.claude/other': '../dots' })).toEqual(['dots']);
  });

  // The real folders lie elsewhere; the run still goes there by the name it was given.
  it.each([
    ['the project', '../work', { 'work/app': '../elsewhere/app' }],
    ['a link further on the way to the project', '../disk', { work: 'disk/work', 'disk/work/app': '../../elsewhere/app' }],
    ["the child's own folder", '../.harness', { '.harness/c': '../elsewhere/c' }],
  ])('leaves open a folder above the name of %s', (_name, to, links) => {
    expect(placesFor({ ...links, '.claude/link': to, '.claude/other': '../dots' })).toEqual(['dots']);
  });

  it('leaves open the home folder and the project, wherever that lies and however it is given', () => {
    const home = join(base, 'home');
    mkdirSync(join(home, '.claude'), { recursive: true });
    symlinkSync('..', join(home, '.claude', 'home'));
    symlinkSync('../../app/skills', join(home, '.claude', 'skills'));
    const files = operatorClaudeFiles({ home, cwd: relative(process.cwd(), join(base, 'app')), own: join(base, 'own') });
    expect(files.folders).toEqual([join(home, '.claude'), ...elsewhere(home)]);
  });

  it("leaves open what lies in the computer's own folders, there or not", () => {
    const dirs = ['/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/opt', '/dev', '/proc', '/sys', '/run'];
    expect(placesFor(Object.fromEntries(dirs.map((dir, index) => [`.claude/${index}`, `${dir}/made-up`])))).toEqual([]);
  });

  it("follows no link in the child's own folder: the CLI uses what it leads to", () => {
    expect(placesFor({ '.harness/c/skills': '../../dots' })).toEqual([]);
  });

  it('does not look into a Python environment: its links lead to a program the whole computer uses', () => {
    mkdirSync(join(base, 'home', '.claude', 'venv'), { recursive: true });
    writeFileSync(join(base, 'home', '.claude', 'venv', 'pyvenv.cfg'), '');
    expect(placesFor({ '.claude/venv/bin/python': '../../../python3', '.claude/skills': '../dots' })).toEqual(['dots']);
  });

  it('finds a deeper link in ~/.claude also where another closed folder is full of links, as a program could leave it', () => {
    const full = Object.fromEntries(Array.from({ length: 200 }, (_none, n) => [`.cache/claude-cli-nodejs/${n}`, `../../many/${n}`]));
    expect(placesFor({ ...full, '.claude/skills/deep': '../../dots' })).toContain('dots');
  });

  it('finds a link also far down, and in a ~/.claude with as many folders as a busy user has', () => {
    for (let n = 0; n < 8_500; n += 1) mkdirSync(join(base, 'home', '.claude', 'projects', String(n)), { recursive: true });
    expect(placesFor({ [`.claude/${'a/'.repeat(30)}deep`]: join(base, 'home', 'dots') })).toEqual(['dots']);
  }, 30_000);

  it('goes on past a link that never ends, the project among them, a folder that cannot be listed, and a file in one', () => {
    const locked = [join(base, 'home', '.claude', 'locked'), join(base, 'home', 'locked')];
    for (const dir of locked) {
      mkdirSync(dir, { recursive: true });
      chmodSync(dir, 0o000);
    }
    vi.stubEnv('TMPDIR', join(base, 'home', '.claude', 'a'));
    try {
      const files = filesWith({ '.claude/a': 'b', '.claude/b': 'a', '.claude/x': '../locked/file', '.claude/z': '../dots', 'Library/Logs/Claude': 'Claude', 'work/app': 'app' });
      expect(files.folders.slice(-2)).toEqual([join(base, 'home', 'locked', 'file'), join(base, 'home', 'dots')]);
      rmSync(join(base, 'home', 'Library', 'Logs', 'Claude')); // every layer refuses a fixed folder whose links never end
      expect(claudeFilesDenyRules(files)).toContain(`Read(/${base}/home/locked/file/**)`);
    } finally {
      for (const dir of locked) chmodSync(dir, 0o700); // so that they can be removed
    }
  });

  it('keeps such a place from the file tools and from a shell command', async () => {
    const home = join(base, 'home');
    mkdirSync(join(home, 'dots', 'skills'), { recursive: true });
    writeFileSync(join(home, 'dots', 'settings.json'), '{}');
    const files = filesWith({ '.claude/skills': '../dots/skills', '.claude/settings.json': '../dots/settings.json' });
    const rules = claudeFilesDenyRules(files);
    // `/**` names what lies in a folder, so a file has a rule of its own.
    for (const rule of [`Read(/${home}/dots/skills/**)`, `Edit(/${home}/dots/skills/**)`, `Read(/${home}/dots/settings.json)`, `Edit(/${home}/dots/settings.json)`]) expect(rules).toContain(rule);
    expect(rules).not.toContain(`Read(/${home}/dots/skills)`);

    const cwd = join(home, 'work', 'app');
    const hook = selfProtectionHook(buildProtectedRoots({ projectDir: cwd, userDir: home, claudeConfigDir: files.own, skillsDir: null, dbPath: null, privateDirs: files.folders }));
    const refused = [{ command: 'cat ../../dots/skills/x' }, { command: `cat ${home}/dots/settings.json` }, { command: `echo x > ${home}/dots/skills/new` }];
    for (const args of refused) await expect(hook({ tool: 'Bash', args, cwd }), args.command).rejects.toThrow(SelfProtectionViolation);
    await expect(hook({ tool: 'Read', args: { file_path: join(home, 'dots', 'settings.json') }, cwd })).rejects.toThrow(SelfProtectionViolation);
    await expect(hook({ tool: 'Bash', args: { command: `cat ${home}/dots/notes` }, cwd })).resolves.toBeUndefined();
  });
});

describe('linkedPlaces', () => {
  const bounds = { cost: 1_000_000, places: 9 };

  it('takes the nearest links first, and stops at each of its bounds', () => {
    const links = { 'root/1': 'near', 'root/2': 'near-too', 'root/a/1': 'far', 'root/a/b/1': 'farther', 'other/sub/1': 'last' };
    for (const [at, to] of Object.entries(links)) {
      mkdirSync(dirname(join(base, at)), { recursive: true });
      symlinkSync(join(base, to), join(base, at));
    }
    mkdirSync(join(base, 'empty'));
    const places = (limits: Partial<typeof bounds>, folders = ['root']): string[] =>
      linkedPlaces(folders.map((dir) => join(base, dir)), () => false, { ...bounds, ...limits }).places.map((place) => relative(base, place));
    expect(places({})).toEqual(['near', 'near-too', 'far', 'farther']);
    expect(places({ places: 3 })).toEqual(['near', 'near-too', 'far']);
    expect(places({ cost: 1 })).toEqual(['near']);
    expect(places({ cost: 1 }, ['other'])).toEqual([]);
    // Each folder has bounds of its own, and no place comes twice.
    expect(places({ cost: 1 }, ['other', 'root'])).toEqual(['near']);
    expect(places({ places: 1 }, ['root', 'other', 'root/a'])).toEqual(['near', 'last', 'far']);
    // Each bound is told, whichever folder came to it.
    const cut = (limits: Partial<typeof bounds>, ...folders: string[]): boolean => linkedPlaces(folders.map((dir) => join(base, dir)), () => false, { ...bounds, ...limits }).cut;
    expect([cut({}, 'root', 'other'), cut({ places: 3 }, 'root'), cut({ cost: 60 }, 'empty'), cut({ cost: 60 }, 'other', 'empty'), cut({ cost: 1 }, 'other')]).toEqual([false, true, false, true, true]);
  });

  it('looks into a place for each folder that leads there: the search of an earlier one may have stopped before it', () => {
    for (const [at, to] of [['first/1', 'dots'], ['first/2', 'more'], ['second/1', 'dots'], ['dots/in/1', 'far']] as const) {
      mkdirSync(dirname(join(base, at)), { recursive: true });
      symlinkSync(join(base, to), join(base, at));
    }
    const { places } = linkedPlaces([join(base, 'first'), join(base, 'second')], () => false, { ...bounds, places: 2 });
    expect(places.map((place) => relative(base, place))).toEqual(['dots', 'more', 'far']);
  });

  it('counts a link that leads to a place left open too', () => {
    mkdirSync(join(base, 'root'));
    for (let n = 0; n < 50; n += 1) symlinkSync('/usr/bin', join(base, 'root', String(n)));
    let asked = 0;
    const { cut } = linkedPlaces([join(base, 'root')], () => (asked += 1) > 0, { ...bounds, cost: 1_000 });
    expect([asked < 20, cut]).toEqual([true, true]);
  });

  it('takes each place once, also where links lead in a circle', () => {
    for (const dir of ['root', 'one', 'two']) mkdirSync(join(base, dir));
    for (const [at, to] of [['root/a', 'one'], ['root/b', 'one'], ['one/c', 'two'], ['two/d', 'one']] as const) symlinkSync(join(base, to), join(base, at));
    expect(linkedPlaces([join(base, 'root')], () => false, bounds)).toEqual({ places: [join(base, 'one'), join(base, 'two')], cut: false });
  });
});

describe('claudeFilesDenyRules', () => {
  const rulesFor = (home: string, own?: string): string[] => claudeFilesDenyRules(operatorClaudeFiles({ home, cwd: '/p', own }));

  it('refuses reading and changing each folder, and the global config file with its neighbours', () => {
    expect(rulesFor('/h', '/h/.harness/c')).toEqual([
      'Read(//h/.claude/**)',
      'Edit(//h/.claude/**)',
      ...elsewhere('/h').flatMap((dir) => [`Read(/${dir}/**)`, `Edit(/${dir}/**)`]),
      'Read(//h/.harness/c/**)',
      'Edit(//h/.harness/c/**)',
      'Read(//h/.claude.json*)',
      'Edit(//h/.claude.json*)',
      'Read(//h/.claude-*.json*)',
      'Edit(//h/.claude-*.json*)',
    ]);
  });

  it('writes a character that means something in a pattern as `?`', () => {
    expect(rulesFor('/h[1]*?\\x')[0]).toBe('Read(//h?1]???x/.claude/**)');
  });

  it('writes a space at the end of a pattern as `?`: the CLI would trim it', () => {
    mkdirSync(join(base, 'home'));
    writeFileSync(join(base, 'global '), '{}');
    symlinkSync(join(base, 'global '), join(base, 'home', '.claude.json'));
    expect(rulesFor(join(base, 'home'))).toContain(`Read(/${base}/global?)`);
  });

  it('names a folder reached through a link both ways, and the file a linked .claude.json lives in', () => {
    mkdirSync(join(base, 'dots', 'claude'), { recursive: true });
    mkdirSync(join(base, 'home'));
    writeFileSync(join(base, 'dots', 'global.json'), '{}');
    symlinkSync(join(base, 'dots', 'claude'), join(base, 'home', '.claude'));
    symlinkSync(join(base, 'dots', 'global.json'), join(base, 'home', '.claude.json'));
    const rules = rulesFor(join(base, 'home'));
    expect(rules).toContain(`Read(/${base}/home/.claude/**)`);
    expect(rules).toContain(`Read(/${base}/dots/claude/**)`);
    expect(rules).toContain(`Edit(/${base}/dots/global.json)`);
  });
});

describe('pathNames', () => {
  it('gives one name for a path that is no link', () => {
    expect(pathNames(join(base, 'x'))).toEqual([join(base, 'x')]);
  });
});
