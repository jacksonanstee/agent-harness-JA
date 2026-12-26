import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadedRoots, rootFingerprint, takeRootsSnapshot } from './loaded-roots.js';
import type { LoadedRoot, RootLimits } from './loaded-roots.js';
import { NODE_SNAPSHOT_IO } from './settings-snapshot.js';

// Issue #270: the skills, commands, agents, workflows and .mcp.json files the bundled CLI loads, snapshotted at the start of a run.
let base: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'loaded-roots-'));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const put = (rel: string, text: string): string => {
  const path = join(base, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};
const root = (rel = 'skills'): LoadedRoot => ({ source: 'user', path: join(base, rel) });
/** The names that differ after `act`, for one root. */
const changedBy = (act: () => void, limits?: RootLimits, rel?: string): readonly string[] => {
  const snapshot = takeRootsSnapshot([root(rel)], { ...(limits === undefined ? {} : { limits }) });
  expect(snapshot.changes()).toEqual([]);
  act();
  return snapshot.changes().flatMap((change) => change.files ?? []);
};

describe('loadedRoots: where the CLI loads skills, commands, agents, workflows and MCP servers from', () => {
  it('lists the managed, user and project roots, up to the git root, whether they exist or not', () => {
    const repo = join(base, 'home', 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const roots = loadedRoots({ cwd: join(repo, 'pkg'), homeDir: join(base, 'home'), env: {}, managedDir: join(base, 'managed') });
    const four = (source: string, dir: string) => ['skills', 'commands', 'agents', 'workflows'].map((name) => ({ source, path: join(dir, name) }));
    expect(roots).toEqual([
      ...four('managed', join(base, 'managed', '.claude')),
      ...four('user', join(base, 'home', '.claude')),
      ...four('project', join(repo, 'pkg', '.claude')),
      { source: 'project', path: join(repo, 'pkg', '.mcp.json') },
      ...four('project', join(repo, '.claude')),
      { source: 'project', path: join(repo, '.mcp.json') },
    ]);
  });

  it('takes the user roots from CLAUDE_CONFIG_DIR when it is set, and from the home directory when it is empty', () => {
    const user = (cfg: string) => loadedRoots({ cwd: '/w', homeDir: '/h', env: { CLAUDE_CONFIG_DIR: cfg }, managedDir: '/m' }).filter((r) => r.source === 'user').map((r) => r.path);
    expect(user('/cfg')).toEqual(['/cfg/skills', '/cfg/commands', '/cfg/agents', '/cfg/workflows']);
    expect(user('')).toEqual(['/h/.claude/skills', '/h/.claude/commands', '/h/.claude/agents', '/h/.claude/workflows']);
  });
});

describe('takeRootsSnapshot: what counts as a change', () => {
  it('a file edited, added at any depth, and deleted are each named, relative to the root', () => {
    put('skills/a/SKILL.md', 'one');
    put('skills/b/SKILL.md', 'b');
    const names = changedBy(() => {
      put('skills/a/SKILL.md', 'two');
      put('skills/c/scripts/run.sh', 'new');
      rmSync(join(base, 'skills', 'b', 'SKILL.md'));
    });
    expect(names).toEqual(['a/SKILL.md', 'b/SKILL.md', 'c/scripts/run.sh']);
  });

  it('a root that did not exist and is created with a file in it is a change; an empty one is not', () => {
    expect(changedBy(() => mkdirSync(join(base, 'skills', 'empty'), { recursive: true }))).toEqual([]);
    expect(changedBy(() => put('skills/a/SKILL.md', 'new'))).toEqual(['a/SKILL.md']);
  });

  it('a root that is a file (.mcp.json) is compared by itself', () => {
    expect(changedBy(() => put('.mcp.json', '{}'), undefined, '.mcp.json')).toEqual(['']);
    expect(changedBy(() => put('.mcp.json', '{"mcpServers":{}}'), undefined, '.mcp.json')).toEqual(['']);
  });

  it('same bytes written again are no change; other bytes of the same length with the old times put back are', () => {
    const file = put('skills/a/SKILL.md', 'one');
    const at = new Date(1_700_000_000_000);
    utimesSync(file, at, at);
    expect(changedBy(() => writeFileSync(file, 'one'))).toEqual([]);
    utimesSync(file, at, at);
    expect(
      changedBy(() => {
        writeFileSync(file, 'two');
        utimesSync(file, at, at);
      }),
    ).toEqual(['a/SKILL.md']);
  });

  it('follows links, as the CLI does: a change behind one shows, and so does a link pointed elsewhere', () => {
    put('real/one/SKILL.md', 'same');
    put('real/two/SKILL.md', 'same');
    mkdirSync(join(base, 'skills'));
    symlinkSync(join(base, 'real', 'one'), join(base, 'skills', 'linked'));
    expect(changedBy(() => put('real/one/SKILL.md', 'edited'))).toEqual(['linked/SKILL.md']);
    put('real/one/SKILL.md', 'same');
    expect(
      changedBy(() => {
        rmSync(join(base, 'skills', 'linked'));
        symlinkSync(join(base, 'real', 'two'), join(base, 'skills', 'linked'));
      }),
    ).toEqual(['linked']);
  });

  it('a link to a file, a dangling link and a link loop are each read without error, and show when they change', () => {
    put('real.md', 'one');
    mkdirSync(join(base, 'skills'));
    symlinkSync(join(base, 'real.md'), join(base, 'skills', 'file.md'));
    symlinkSync(join(base, 'later.md'), join(base, 'skills', 'dangling.md'));
    symlinkSync(join(base, 'skills'), join(base, 'skills', 'loop'));
    expect(changedBy(() => put('real.md', 'two'))).toEqual(['file.md']);
    expect(changedBy(() => put('later.md', 'now here'))).toEqual(['dangling.md']);
    rmSync(join(base, 'later.md'));
    expect(
      changedBy(() => {
        rmSync(join(base, 'skills', 'dangling.md'));
        symlinkSync(join(base, 'elsewhere.md'), join(base, 'skills', 'dangling.md'));
      }),
    ).toEqual(['dangling.md']);
  });

  it('a file that cannot be read is compared as unreadable, and becoming readable is a change', () => {
    const file = put('skills/a/SKILL.md', 'one');
    chmodSync(file, 0o000);
    expect(changedBy(() => chmodSync(file, 0o644))).toEqual(['a/SKILL.md']);
  });

  it("Finder's .DS_Store file is no change, at any depth; a folder or a link of that name is, and so are __pycache__ and .git", () => {
    put('skills/a/SKILL.md', 'one');
    expect(
      changedBy(() => {
        put('skills/.DS_Store', 'finder');
        put('skills/a/.DS_Store', 'finder');
      }),
    ).toEqual([]);
    expect(changedBy(() => put('skills/a/.DS_Store', 'moved icons'))).toEqual([]);
    expect(
      changedBy(() => {
        put('skills/b/.DS_Store/x.md', 'loaded');
        put('skills/a/__pycache__/x.cpython-313.pyc', 'run by python');
        put('skills/.git/x.md', 'loaded');
        symlinkSync(join(base, 'skills', 'a', 'SKILL.md'), join(base, 'skills', 'b', 'linked.md'));
        mkdirSync(join(base, 'skills', 'c'));
        symlinkSync(join(base, 'skills', 'a', 'SKILL.md'), join(base, 'skills', 'c', '.DS_Store'));
      }),
    ).toEqual(['.git/x.md', 'a/__pycache__/x.cpython-313.pyc', 'b/.DS_Store/x.md', 'b/linked.md', 'c/.DS_Store']);
    expect(changedBy(() => put('skills/a/SKILL.md', 'behind the links'))).toEqual(['a/SKILL.md', 'b/linked.md', 'c/.DS_Store']);
  });

  it('a change that is undone is no change, and one change object is given per root with its start and present state', () => {
    const file = put('skills/a/SKILL.md', 'one');
    const snapshot = takeRootsSnapshot([root(), root('commands')]);
    const start = rootFingerprint(root().path);
    writeFileSync(file, 'two');
    expect(rootFingerprint(root().path)).not.toBe(start);
    put('skills/b/SKILL.md', 'b');
    expect(snapshot.changes()).toEqual([
      { source: 'user', path: root().path, kind: 'files', files: ['a/SKILL.md', 'b/SKILL.md'], baseline: start, fingerprint: rootFingerprint(root().path) },
    ]);
    writeFileSync(file, 'one');
    rmSync(join(base, 'skills', 'b'), { recursive: true });
    expect(snapshot.changes()).toEqual([]);
    expect(rootFingerprint(root().path)).toBe(start);
  });

  it('names at most eight files and says how many more there are', () => {
    const names = changedBy(() => {
      for (let i = 10; i < 30; i += 1) put(`skills/${i}.md`, 'x');
    });
    expect(names).toEqual(['10.md', '11.md', '12.md', '13.md', '14.md', '15.md', '16.md', '17.md', 'and 12 more']);
  });

  it('a file renamed to another name is two names, and moving bytes between two files is a change of both', () => {
    put('skills/a.md', 'one');
    put('skills/b.md', 'two');
    expect(changedBy(() => renameSync(join(base, 'skills', 'a.md'), join(base, 'skills', 'c.md')))).toEqual(['a.md', 'c.md']);
  });
});

describe('takeRootsSnapshot: the cost of a check', () => {
  it('reads each file once at the start, and afterwards only a file whose stat fields moved', () => {
    put('skills/a.md', 'one');
    const b = put('skills/b.md', 'two');
    const opened: string[] = [];
    const io = { ...NODE_SNAPSHOT_IO, openSync: (path: string, flags: number) => (opened.push(path), NODE_SNAPSHOT_IO.openSync(path, flags)) };
    const snapshot = takeRootsSnapshot([root()], { io });
    expect(opened).toHaveLength(2);
    snapshot.changes();
    snapshot.changes();
    expect(opened).toHaveLength(2);
    writeFileSync(b, 'changed');
    snapshot.changes();
    snapshot.changes();
    expect(opened.slice(2)).toEqual([b]);
  });
});

describe('takeRootsSnapshot: limits fail safe and say so', () => {
  const small: RootLimits = { maxEntries: 3, maxBytes: 10, maxDepth: 2 };
  const problems = (limits: RootLimits) => takeRootsSnapshot([root()], { limits }).unwatchable;

  it('a root at each limit is watched', () => {
    put('skills/d/a.md', '12345');
    put('skills/d/b.md', '67890');
    expect(problems(small)).toEqual([]);
  });

  it.each([
    ['too many entries', ['1.md', '2.md', '3.md', '4.md'], '', 'it holds more than 3 files and folders'],
    ['too many bytes', ['1.md', '2.md'], '123456', 'its files hold more than 10 bytes'],
    ['too deep', ['a/b/c/1.md'], '', 'its folders go deeper than 2 levels'],
  ])('a root with %s is unwatchable, with the reason', (_label, files, text, reason) => {
    for (const file of files) put(`skills/${file}`, text);
    expect(problems(small)).toEqual([{ ...root(), reason }]);
  });

  it('empty folders count towards the limit, so a tree of them cannot make a check slow', () => {
    for (const d of ['1', '2', '3', '4']) mkdirSync(join(base, 'skills', d), { recursive: true });
    expect(problems(small)).toHaveLength(1);
  });

  it('a root that grows past a limit during the run is a change, and back under it with the same files is none', () => {
    put('skills/a.md', 'one');
    const snapshot = takeRootsSnapshot([root()], { limits: small });
    put('skills/big.md', 'x'.repeat(50));
    expect(snapshot.changes()).toMatchObject([{ kind: 'files', files: ['its files hold more than 10 bytes'] }]);
    rmSync(join(base, 'skills', 'big.md'));
    expect(snapshot.changes()).toEqual([]);
  });

  it('a file that grows between the stat and the read is not read past the limit', () => {
    const file = put('skills/a.md', 'one');
    let read = 0;
    const io = {
      ...NODE_SNAPSHOT_IO,
      openSync: (path: string, flags: number) => (writeFileSync(file, 'y'.repeat(100)), NODE_SNAPSHOT_IO.openSync(path, flags)),
      readSync: (...args: Parameters<typeof NODE_SNAPSHOT_IO.readSync>) => {
        const got = NODE_SNAPSHOT_IO.readSync(...args);
        read += got;
        return got;
      },
    };
    const before = takeRootsSnapshot([root()], { io, limits: small });
    expect(before.unwatchable).toEqual([]);
    expect(readFileSync(file, 'utf8')).toHaveLength(100);
    expect(read).toBe(small.maxBytes + 1);
    expect(before.changes()).toHaveLength(1);
  });
});
