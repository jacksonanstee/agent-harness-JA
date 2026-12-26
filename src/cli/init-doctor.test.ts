import { createHash } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openTelemetryDatabase } from '../telemetry/index.js';
import { parseInitArgs, runInit } from './init-command.js';
import { MIN_NODE_VERSION } from './init-doctor.js';

const KEY = 'sk-ant-api03-DOCTORSECRET0123456789abcdefghij';

/** Every entry with its type, mode, mtime and content hash, so any write shows. */
function treeHash(root: string): string[] {
  const rows: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      const body = stat.isFile() ? createHash('sha256').update(readFileSync(path)).digest('hex') : '';
      rows.push(`${path.slice(root.length)} ${stat.mode} ${stat.mtimeMs} ${body}`);
      if (stat.isDirectory()) walk(path);
    }
  };
  walk(root);
  return rows;
}

describe('init --check', () => {
  let root: string;
  let project: string;
  let home: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'init-doctor-'));
    project = join(root, 'project');
    home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    runInit({ command: 'init', dir: project }, { stdout: () => {}, stderr: () => {} }, { userDir: home });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function check(env: Record<string, string> = { ANTHROPIC_API_KEY: KEY }, dir = project) {
    const out: string[] = [];
    const code = runInit(
      { command: 'init', dir, mode: 'check' },
      { stdout: (t) => out.push(t), stderr: (t) => out.push(t) },
      { env, userDir: home },
    );
    const lines = out.join('').trimEnd().split('\n');
    const state = (id: string): string | undefined =>
      lines.find((l) => l.split(/\s+/)[1] === id)?.split(/\s+/)[0];
    return { code, text: out.join(''), last: lines.at(-1), state };
  }

  it('parses the flag, and refuses two mode flags', () => {
    expect(parseInitArgs(['--check', 'x'])).toEqual({ ok: true, value: { command: 'init', dir: 'x', mode: 'check' } });
    expect(parseInitArgs(['--check', '--rollback']).ok).toBe(false);
  });

  it('is GREEN on a fresh scaffold with a key, and writes nothing', () => {
    const before = treeHash(root);
    const result = check();
    expect(result.text).not.toMatch(/^(todo|bad|notrun)/m);
    expect(result.last).toBe('GREEN');
    expect(result.code).toBe(0);
    expect(treeHash(root)).toEqual(before);
  });

  it('writes nothing when the telemetry DB exists, or when .harness is absent', () => {
    openTelemetryDatabase({ path: join(project, '.harness', 'telemetry.db') }).close();
    const before = treeHash(root);
    expect(check().state('TELEMETRY_DB')).toBe('ok');
    expect(treeHash(root)).toEqual(before);

    const bare = join(root, 'bare');
    mkdirSync(bare);
    const bareBefore = treeHash(root);
    expect(check(undefined, bare).state('TELEMETRY_DB')).toBe('ok');
    expect(treeHash(root)).toEqual(bareBefore);
  });

  it('never prints the key or a part of it, even when a settings file echoes it', () => {
    mkdirSync(join(home, '.harness'), { recursive: true });
    writeFileSync(join(home, '.harness', 'settings.json'), JSON.stringify({ permissions: { [KEY]: 1 } }));
    const result = check();
    expect(result.state('SETTINGS_USER')).toBe('bad');
    expect(result.text).not.toContain(KEY.slice(0, 8));
    expect(result.text).not.toContain('DOCTORSE');
  });

  // Security review MEDIUM-1: a clone's permissive policy must not read as GREEN.
  it.each([
    ['sets the default to allow', {}, { defaultDecision: 'allow' }],
    ['loosens the user default', { defaultDecision: 'deny' }, { defaultDecision: 'ask' }],
    ['allows past the user default', { defaultDecision: 'deny' }, { rules: [{ tool: 'Bash', decision: 'allow' }] }],
    ['allows every tool', {}, { rules: [{ tool: '*', decision: 'allow' }] }],
    ['allows every target', {}, { rules: [{ tool: 'Bash', match: '*', decision: 'allow' }] }],
  ])('is not ok or GREEN when the project %s', (_name, user, project_) => {
    mkdirSync(join(home, '.harness'), { recursive: true });
    writeFileSync(join(home, '.harness', 'settings.json'), JSON.stringify({ permissions: user }));
    writeFileSync(join(project, '.harness', 'settings.json'), JSON.stringify({ permissions: project_ }));
    const result = check();
    expect(result.state('POSTURE')).toBe('todo');
    expect(result.last).not.toBe('GREEN');
  });

  it('stays ok for a narrow project allow under the default user policy, or a tightening default', () => {
    writeFileSync(
      join(project, '.harness', 'settings.json'),
      JSON.stringify({ permissions: { defaultDecision: 'deny', rules: [{ tool: 'Bash', match: 'git status', decision: 'allow' }] } }),
    );
    expect(check().state('POSTURE')).toBe('ok');
    mkdirSync(join(home, '.harness'), { recursive: true });
    writeFileSync(join(home, '.harness', 'settings.json'), JSON.stringify({ permissions: { defaultDecision: 'deny' } }));
    writeFileSync(join(project, '.harness', 'settings.json'), JSON.stringify({ permissions: { rules: [{ tool: 'Bash', decision: 'deny' }] } }));
    expect(check().state('POSTURE')).toBe('ok');
  });

  // Code review HIGH: run opens the DB for writing, sidecars included.
  it.skipIf(process.getuid?.() === 0).each(['-wal', '-shm'])('is bad when telemetry.db%s is read-only', (suffix) => {
    const db = join(project, '.harness', 'telemetry.db');
    openTelemetryDatabase({ path: db }).close();
    writeFileSync(`${db}${suffix}`, '');
    chmodSync(`${db}${suffix}`, 0o400);
    expect(check().state('TELEMETRY_DB')).toBe('bad');
  });

  it('says how little it looked at in an existing database', () => {
    openTelemetryDatabase({ path: join(project, '.harness', 'telemetry.db') }).close();
    expect(check().text).toContain('writable (permissions and header only)');
  });

  // Security review LOW-4: run would write through the link.
  it.each(['real', 'dangling'])('is bad when the database is a %s symlink', (kind) => {
    const target = join(root, 'outside.db');
    if (kind === 'real') openTelemetryDatabase({ path: target }).close();
    symlinkSync(target, join(project, '.harness', 'telemetry.db'));
    expect(check().state('TELEMETRY_DB')).toBe('bad');
  });

  // Code review M3 and the whitespace-only key note.
  it.each([' ', 'k'])('does not blank the report for the key %j', (key) => {
    const result = check({ ANTHROPIC_API_KEY: key });
    expect(result.text).not.toContain('withheld');
    expect(result.state('API_KEY')).toBe(key.trim() === '' ? 'todo' : 'ok');
  });

  it('does not blank a line that happens to match a blank key', () => {
    const dir = join(root, `a${' '.repeat(8)}b`);
    mkdirSync(dir);
    expect(check({ ANTHROPIC_API_KEY: ' '.repeat(8) }, dir).text).not.toContain('withheld');
  });

  // Security review LOW-3: invisible characters must not carry the key past the check.
  it('withholds a key split by zero-width characters', () => {
    const dir = join(root, [...KEY].join('\u200b'));
    mkdirSync(dir);
    const result = check(undefined, dir);
    expect(result.text).not.toContain(KEY.slice(0, 8));
    expect(result.text).toContain('withheld');
  });

  // Code review M4.
  it('does not claim to have refused unknown top-level keys', () => {
    writeFileSync(join(project, '.harness', 'settings.json'), '{"nonsense":1}');
    const result = check();
    expect(result.text).not.toContain('unknown keys');
    expect(result.text).toContain('parses, no duplicate keys');
  });

  it('redacts other secrets a settings error echoes', () => {
    const token = `ghp_${'a1B2'.repeat(9)}`;
    writeFileSync(join(project, '.harness', 'settings.json'), JSON.stringify({ permissions: { [token]: 1 } }));
    const result = check();
    expect(result.state('SETTINGS_PROJECT')).toBe('bad');
    expect(result.text).not.toContain(token);
  });

  it('reports a missing key as todo, counted on the last line, exit 0', () => {
    const result = check({});
    expect(result.state('API_KEY')).toBe('todo');
    expect(result.last).toBe('TODO 1');
    expect(result.code).toBe(0);
  });

  it('reports a duplicate settings key as bad, posture as notrun, and exits non-zero', () => {
    writeFileSync(join(project, '.harness', 'settings.json'), '{"permissions":{},"permissions":{}}');
    const result = check();
    expect(result.state('SETTINGS_PROJECT')).toBe('bad');
    expect(result.text).toContain("duplicate key 'permissions'");
    expect(result.state('SETTINGS_USER')).toBe('ok');
    expect(result.state('POSTURE')).toBe('notrun');
    expect(result.last).toBe('TODO 2');
    expect(result.code).toBe(1);
  });

  it('marks what it could not check notrun, never GREEN, without failing', () => {
    const result = check(undefined, join(root, 'no-such-dir'));
    for (const id of ['SETTINGS_PROJECT', 'POSTURE', 'TELEMETRY_DB', 'SKILLS']) {
      expect(result.state(id), id).toBe('notrun');
    }
    expect(result.last).toBe('TODO 4');
    expect(result.code).toBe(0);
  });

  it.skipIf(process.getuid?.() === 0)('is notrun when the DB cannot be stat-ed', () => {
    chmodSync(join(project, '.harness'), 0o000);
    try {
      expect(check().state('TELEMETRY_DB')).toBe('notrun');
    } finally {
      chmodSync(join(project, '.harness'), 0o755);
    }
  });

  it.skipIf(process.getuid?.() === 0)('is bad when the DB or its directory is not writable', () => {
    const db = join(project, '.harness', 'telemetry.db');
    openTelemetryDatabase({ path: db }).close();
    chmodSync(db, 0o400);
    expect(check().state('TELEMETRY_DB')).toBe('bad');
    rmSync(db);
    chmodSync(join(project, '.harness'), 0o500);
    try {
      expect(check().state('TELEMETRY_DB')).toBe('bad');
    } finally {
      chmodSync(join(project, '.harness'), 0o755);
    }
  });

  it('is bad for a DB file that is not SQLite', () => {
    writeFileSync(join(project, '.harness', 'telemetry.db'), 'not a database, just text\n');
    expect(check().state('TELEMETRY_DB')).toBe('bad');
  });

  it('checks skills: absent is todo, a broken skill or a symlinked dir is bad', () => {
    writeFileSync(join(project, 'skills', 'broken.md'), '---\nnope: 1\n---\nbody\n');
    expect(check().state('SKILLS')).toBe('bad');
    rmSync(join(project, 'skills'), { recursive: true });
    expect(check().state('SKILLS')).toBe('todo');
    symlinkSync(home, join(project, 'skills'));
    expect(check().state('SKILLS')).toBe('bad');
  });

  it('summarises the posture from both layers', () => {
    const result = check();
    expect(result.state('POSTURE')).toBe('ok');
    expect(result.text).toContain('2 permission rule(s)');
    expect(result.text).toContain('inherits no Claude Code settings');
    expect(result.text).toContain('default budget');
  });

  it('holds the Node floor to the engines field', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { engines: { node: string } };
    expect(pkg.engines.node).toBe(`>=${MIN_NODE_VERSION}`);
    const out: string[] = [];
    runInit(
      { command: 'init', dir: project, mode: 'check' },
      { stdout: (t) => out.push(t), stderr: () => {} },
      { env: {}, userDir: home, nodeVersion: '20.9.0' },
    );
    expect(out.join('')).toMatch(/^bad +NODE_VERSION/m);
  });
});
