import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  GuardedReadError,
  readFileGuarded,
  refuseAncestorSymlinks,
  refuseSymlink,
} from './guarded-read.js';

const dirs: string[] = [];

function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'guarded-read-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Runs `fn`, returns the GuardedReadError it threw, and fails on anything else. */
function refusalOf(fn: () => unknown): GuardedReadError {
  try {
    fn();
  } catch (error: unknown) {
    if (error instanceof GuardedReadError) return error;
    throw error;
  }
  throw new Error('expected a GuardedReadError, nothing was thrown');
}

const CAP = 64;

describe('readFileGuarded', () => {
  it('returns the body of a regular file', () => {
    const path = join(freshDir(), 'f.json');
    writeFileSync(path, '{"ok":true}');
    expect(readFileGuarded(path, CAP)).toBe('{"ok":true}');
  });

  it('returns a body exactly at the cap and refuses one byte over, naming both numbers', () => {
    const dir = freshDir();
    const atCap = join(dir, 'at.json');
    const over = join(dir, 'over.json');
    writeFileSync(atCap, 'x'.repeat(CAP));
    writeFileSync(over, 'x'.repeat(CAP + 1));
    expect(readFileGuarded(atCap, CAP)).toHaveLength(CAP);
    const refusal = refusalOf(() => readFileGuarded(over, CAP));
    expect(refusal.refusal).toBe('oversize');
    expect(refusal.message).toMatch(/exceeds 64 bytes \(65\)/);
    expect(refusal.path).toBe(over);
  });

  it('refuses a leaf symlink, even one pointing at a readable regular file', () => {
    const dir = freshDir();
    const real = join(dir, 'real.json');
    writeFileSync(real, '{}');
    const link = join(dir, 'link.json');
    symlinkSync(real, link);
    const refusal = refusalOf(() => readFileGuarded(link, CAP));
    expect(refusal.refusal).toBe('symlink');
    expect(refusal.message).toMatch(/symlink/);
    expect(refusal.path).toBe(link);
  });

  it('refuses when the parent directory of an absolute path is a symlink', () => {
    const dir = freshDir();
    const realDir = join(dir, 'real-dir');
    mkdirSync(realDir);
    writeFileSync(join(realDir, 'f.json'), '{}');
    const linkedDir = join(dir, 'linked-dir');
    symlinkSync(realDir, linkedDir);
    const refusal = refusalOf(() => readFileGuarded(join(linkedDir, 'f.json'), CAP));
    expect(refusal.refusal).toBe('ancestor-symlink');
    expect(refusal.message).toMatch(/symlink/);
  });

  it('refuses a directory', () => {
    const dir = freshDir();
    const refusal = refusalOf(() => readFileGuarded(dir, CAP));
    expect(refusal.refusal).toBe('directory');
    expect(refusal.message).toMatch(/directory/);
  });

  it('rethrows ENOENT with its code (not a GuardedReadError) so ENOENT-is-empty consumers keep working', () => {
    const missing = join(freshDir(), 'nope.json');
    let caught: unknown;
    try {
      readFileGuarded(missing, CAP);
    } catch (error: unknown) {
      caught = error;
    }
    expect(caught).not.toBeInstanceOf(GuardedReadError);
    expect((caught as NodeJS.ErrnoException).code).toBe('ENOENT');
  });

  it('reports a stat failure other than ENOENT as unreadable, carrying the code', () => {
    // A path THROUGH a regular file: lstat fails with ENOTDIR.
    const file = join(freshDir(), 'f.json');
    writeFileSync(file, '{}');
    const refusal = refusalOf(() => readFileGuarded(join(file, 'child.json'), CAP));
    expect(refusal.refusal).toBe('unreadable');
    expect(refusal.code).toBe('ENOTDIR');
  });
});

describe('refuseSymlink', () => {
  it('is silent on a missing path and on a regular file', () => {
    const dir = freshDir();
    const file = join(dir, 'f');
    writeFileSync(file, '');
    expect(() => refuseSymlink(join(dir, 'missing'), 'file')).not.toThrow();
    expect(() => refuseSymlink(file, 'file')).not.toThrow();
  });

  it('throws a symlink refusal whose message carries the label and the path', () => {
    const dir = freshDir();
    const link = join(dir, 'link');
    symlinkSync(dir, link);
    const refusal = refusalOf(() => refuseSymlink(link, 'directory'));
    expect(refusal.refusal).toBe('symlink');
    expect(refusal.message).toContain('directory');
    expect(refusal.message).toContain(link);
  });
});

describe('refuseAncestorSymlinks', () => {
  it('ABSOLUTE path: checks the parent only; a symlinked grandparent is allowed (operator territory)', () => {
    const dir = freshDir();
    const realGrand = join(dir, 'real-grand');
    mkdirSync(join(realGrand, 'parent'), { recursive: true });
    const linkedGrand = join(dir, 'linked-grand');
    symlinkSync(realGrand, linkedGrand);
    expect(() => refuseAncestorSymlinks(join(linkedGrand, 'parent', 'f.json'))).not.toThrow();
    const linkedParent = join(dir, 'linked-parent');
    symlinkSync(join(realGrand, 'parent'), linkedParent);
    expect(refusalOf(() => refuseAncestorSymlinks(join(linkedParent, 'f.json'))).refusal).toBe(
      'ancestor-symlink',
    );
  });

  it('RELATIVE path: every accumulating raw component is checked, including a `..` after the link', () => {
    // Repo-relative layout under gitignored .harness/ because vitest's threads
    // pool forbids chdir (same construction as the baseline tests this hoist
    // replaces). Built by raw concatenation, not join(): join would cancel
    // `symlinkdir/..` lexically, which is exactly what the walk must not do.
    mkdirSync('.harness', { recursive: true });
    const base = mkdtempSync('.harness/guarded-read-rel-');
    dirs.push(base);
    mkdirSync(join(base, 'eval', 'real'), { recursive: true });
    symlinkSync('real', join(base, 'eval', 'symlinkdir'));
    const viaGrandparentLink = join(base, 'eval', 'symlinkdir', 'sub', 'f.json');
    expect(refusalOf(() => refuseAncestorSymlinks(viaGrandparentLink)).refusal).toBe(
      'ancestor-symlink',
    );
    const viaDotDot =
      join(base, 'eval', 'symlinkdir') + sep + '..' + sep + 'real' + sep + 'f.json';
    expect(refusalOf(() => refuseAncestorSymlinks(viaDotDot)).refusal).toBe('ancestor-symlink');
    expect(() => refuseAncestorSymlinks(join(base, 'eval', 'real', 'f.json'))).not.toThrow();
  });
});

describe('refuseAncestorSymlinks with cwd (issue #114)', () => {
  // <base>/project is the cwd; <base>/outside is what a committed link escapes to.
  const layout = (): { base: string; project: string; outside: string } => {
    const base = freshDir();
    const project = join(base, 'project');
    const outside = join(base, 'outside');
    mkdirSync(join(project, 'real', 'skills'), { recursive: true });
    mkdirSync(join(outside, 'skills'), { recursive: true });
    symlinkSync(outside, join(project, 'sub'));
    return { base, project, outside };
  };
  const refused = (path: string, cwd: string): void => {
    expect(refusalOf(() => refuseAncestorSymlinks(path, cwd)).refusal).toBe('ancestor-symlink');
  };
  const allowed = (path: string, cwd: string): void => {
    expect(() => refuseAncestorSymlinks(path, cwd)).not.toThrow();
  };

  it('refuses an intermediate symlink below cwd, relative or absolute, at any depth', () => {
    const { project } = layout();
    refused('sub/skills', project);
    refused(join(project, 'sub', 'skills'), project);
    refused(join(project, 'sub', 'skills', 'deeper', 'still'), project);
    allowed('real/skills', project);
    allowed(join(project, 'real', 'skills'), project);
    // The leaf is refuseSymlink's job; this walk covers ancestors only.
    allowed('sub', project);
  });

  it('leaves symlinks at or above cwd alone, and paths outside cwd', () => {
    const { base, project, outside } = layout();
    const viaLink = join(base, 'project-link');
    symlinkSync(project, viaLink);
    allowed(join(viaLink, 'real', 'skills'), viaLink);
    allowed(join(outside, 'skills'), project);
    symlinkSync(outside, join(base, 'outside-link'));
    allowed(join(base, 'outside-link', 'skills'), project);
  });

  it.skipIf(process.platform !== 'darwin')('allows /tmp/... although /tmp is itself a symlink', () => {
    allowed('/tmp/skills', layout().project);
    allowed('/tmp/skills/nested', layout().project);
  });

  it('refuses when cwd and the path reach the project by different spellings', () => {
    const { base, project } = layout();
    const viaLink = join(base, 'project-link');
    symlinkSync(project, viaLink);
    refused(join(viaLink, 'sub', 'skills'), project);
    refused(join(project, 'sub', 'skills'), viaLink);
    refused('sub/skills', viaLink);
  });

  it('refuses a link inside a cwd subdirectory reached through an outside link to that subdirectory', () => {
    const { project, outside } = layout();
    symlinkSync(outside, join(project, 'real', 'inner'));
    symlinkSync(join(project, 'real'), join(outside, 'back'));
    refused(join(outside, 'back', 'inner', 'skills'), project);
  });

  it.skipIf(process.platform !== 'darwin')('refuses the firmlink spelling of a path below cwd', () => {
    const { project } = layout();
    refused(join('/System/Volumes/Data', realpathSync(project), 'sub', 'skills'), project);
  });

  it.skipIf(process.platform !== 'darwin')('refuses a differently-cased spelling of cwd', () => {
    const { project } = layout();
    refused(join(dirname(project), 'PROJECT', 'sub', 'skills'), project);
    refused(join(project, 'sub', 'skills'), join(dirname(project), 'PROJECT'));
  });

  it('follows the lexical `..` resolution the loader applies', () => {
    const { project } = layout();
    refused(`real${sep}..${sep}sub${sep}skills`, project);
    // load() resolve()s first, so the link is never traversed here.
    allowed(`sub${sep}..${sep}real${sep}skills`, project);
  });

  it('does not treat a sibling sharing the name prefix as inside cwd', () => {
    const { base, project, outside } = layout();
    mkdirSync(join(base, 'project-2'));
    symlinkSync(outside, join(base, 'project-2', 'sub'));
    allowed(join(base, 'project-2', 'sub', 'skills'), project);
  });

  it('allows a missing directory (the loader reports it)', () => {
    const { project } = layout();
    allowed('nope/deeper/skills', project);
  });
});

describe('readFileGuarded refuses what is not a regular file (ADR-0034 decision 3)', () => {
  it.skipIf(process.platform === 'win32')('a character device (/dev/null) is refused rather than read', () => {
    // A device's size is 0 or unbounded, so the byte cap bounds nothing; the
    // fstat type check refuses it before any read.
    const refusal = refusalOf(() => readFileGuarded('/dev/null', CAP));
    expect(refusal.refusal).toBe('not-a-file');
    expect(refusal.message).toMatch(/not a regular file/);
  });

  it.skipIf(process.platform === 'win32')('a FIFO is refused at once, without waiting for a writer', () => {
    // A blocking open of a FIFO with no writer hangs forever (found by
    // execution in review); O_NONBLOCK makes the open return at once and the
    // fstat refuses the type. Two properties, pinned separately: the TYPE
    // refusal is the `not-a-file` assertion; the NON-BLOCKING open is the
    // elapsed-time bound. A writer connects in the background only after a
    // delay, so a regression of the non-blocking open waits for that writer
    // (seconds, then still refused on type) and FAILS the time bound instead
    // of hanging the worker, and the test never depends on dist/ or a child
    // process running the module. Under the fix the writer never connects
    // and is killed in the finally.
    const fifo = join(freshDir(), 'settings.json');
    execFileSync('mkfifo', [fifo]);
    const writer = spawn('sh', ['-c', `sleep 3; cat /dev/null > "${fifo}"`], { stdio: 'ignore' });
    try {
      const started = Date.now();
      const refusal = refusalOf(() => readFileGuarded(fifo, CAP));
      const elapsedMs = Date.now() - started;
      expect(refusal.refusal).toBe('not-a-file');
      expect(elapsedMs).toBeLessThan(1500);
    } finally {
      writer.kill('SIGKILL');
    }
  });
});
