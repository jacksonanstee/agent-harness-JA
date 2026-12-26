import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ALL_SETTING_SOURCES, managedDropInDir, REFUSED_SETTINGS_KEYS, scanSettingsEnv, SETTINGS_ENV_REFUSED_REASON, SETTINGS_KEY_REFUSED_REASON, settingsEnvFiles, SettingsEnvRefused } from './settings-env.js';
import type { SettingsEnvFile } from './settings-env.js';
import { CHILD_ENV_NAME_POLICY } from '../internal/child-env.js';

const KEY = 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS';
const FORCED = [KEY];
const tmp = (): string => mkdtempSync(join(tmpdir(), 'senv-'));
const file = (dir: string, name: string, text: string): SettingsEnvFile => {
  const path = join(dir, name);
  writeFileSync(path, text);
  return { source: 'user', path };
};
const scanText = (text: string) => scanSettingsEnv([file(tmp(), 'settings.json', text)], FORCED);

describe('settingsEnvFiles (#250): every settings file whose env block the bundled CLI applies, for the chosen sources', () => {
  const base = { cwd: '/work/repo', homeDir: '/home/u', env: {}, managedDir: '/managed' };
  const paths = (files: readonly SettingsEnvFile[], source: string) => files.filter((f) => f.source === source).map((f) => f.path);

  it('with no sources: the managed file and the global config files, nothing else', () => {
    const files = settingsEnvFiles({ ...base, settingSources: [] });
    expect([...new Set(files.map((f) => f.source))].sort()).toEqual(['global', 'managed']);
    expect(paths(files, 'managed')).toEqual(['/managed/managed-settings.json']);
    expect(paths(files, 'global')).toEqual([
      '/home/u/.claude/.config.json',
      '/home/u/.claude.json',
      '/home/u/.claude-custom-oauth.json',
      '/home/u/.claude-local-oauth.json',
      '/home/u/.claude-staging-oauth.json',
    ]);
  });

  it('CLAUDE_CONFIG_DIR moves the global and the user files; an empty value is unset', () => {
    const moved = settingsEnvFiles({ ...base, env: { CLAUDE_CONFIG_DIR: '/cfg' }, settingSources: ['user'] });
    expect(paths(moved, 'global').slice(0, 2)).toEqual(['/cfg/.config.json', '/cfg/.claude.json']);
    expect(paths(moved, 'user')).toEqual(['/cfg/settings.json', '/cfg/cowork_settings.json']);
    const unset = settingsEnvFiles({ ...base, env: { CLAUDE_CONFIG_DIR: '' }, settingSources: ['user'] });
    expect(paths(unset, 'user')).toEqual(['/home/u/.claude/settings.json', '/home/u/.claude/cowork_settings.json']);
  });

  it('each source adds only its own files', () => {
    expect(paths(settingsEnvFiles({ ...base, settingSources: ['project'] }), 'project')).toContain('/work/repo/.claude/settings.json');
    expect(paths(settingsEnvFiles({ ...base, settingSources: ['project'] }), 'local')).toEqual([]);
    expect(paths(settingsEnvFiles({ ...base, settingSources: ['local'] }), 'local')).toContain('/work/repo/.claude/settings.local.json');
    expect(paths(settingsEnvFiles({ ...base, settingSources: ['local'] }), 'project')).toEqual([]);
    expect(paths(settingsEnvFiles({ ...base, settingSources: ['local'] }), 'user')).toEqual([]);
  });

  it('project and local files are listed from cwd up to the git root, and for a worktree its main checkout', () => {
    const root = tmp();
    mkdirSync(join(root, '.git'));
    mkdirSync(join(root, 'a', 'b'), { recursive: true });
    const files = settingsEnvFiles({ ...base, cwd: join(root, 'a', 'b'), settingSources: ['project', 'local'] });
    expect(paths(files, 'project')).toEqual([join(root, 'a', 'b', '.claude', 'settings.json'), join(root, 'a', '.claude', 'settings.json'), join(root, '.claude', 'settings.json')]);
    expect(paths(files, 'local')).toEqual([join(root, 'a', 'b', '.claude', 'settings.local.json'), join(root, 'a', '.claude', 'settings.local.json'), join(root, '.claude', 'settings.local.json')]);
  });

  it('lists every entry of the managed drop-in directory, sorted', () => {
    const managed = tmp();
    mkdirSync(join(managed, 'managed-settings.d'));
    writeFileSync(join(managed, 'managed-settings.d', 'b.json'), '{}');
    writeFileSync(join(managed, 'managed-settings.d', 'a.json'), '{}');
    const files = settingsEnvFiles({ ...base, managedDir: managed, settingSources: [] });
    expect(paths(files, 'managed')).toEqual([
      join(managed, 'managed-settings.json'),
      join(managed, 'managed-settings.d', 'a.json'),
      join(managed, 'managed-settings.d', 'b.json'),
    ]);
  });
});

describe('settingsEnvFiles is one list for the scan and for self-protection (#251)', () => {
  it('with CLAUDE_CONFIG_DIR set, the global config file is listed under the config directory AND under home, each name suffix', () => {
    const files = settingsEnvFiles({ settingSources: [], cwd: '/work', homeDir: '/home/u', env: { CLAUDE_CONFIG_DIR: '/cfg' }, managedDir: '/managed' });
    const global = files.filter((f) => f.source === 'global').map((f) => f.path);
    for (const dir of ['/cfg', '/home/u']) {
      for (const name of ['.claude.json', '.claude-custom-oauth.json', '.claude-local-oauth.json', '.claude-staging-oauth.json']) expect(global).toContain(join(dir, name));
    }
    expect(global).toContain(join('/cfg', '.config.json'));
  });

  it('ALL_SETTING_SOURCES is every source, and with it the list holds the user, project and local files', () => {
    expect([...ALL_SETTING_SOURCES].sort()).toEqual(['local', 'project', 'user']);
    expect(Object.isFrozen(ALL_SETTING_SOURCES)).toBe(true);
    const paths = settingsEnvFiles({ settingSources: ALL_SETTING_SOURCES, cwd: '/work', homeDir: '/home/u', env: {}, managedDir: '/managed' }).map((f) => f.path);
    for (const path of ['/home/u/.claude/settings.json', '/home/u/.claude/cowork_settings.json', '/work/.claude/settings.json', '/work/.claude/settings.local.json', '/home/u/.claude.json', '/managed/managed-settings.json']) {
      expect(paths).toContain(path);
    }
    expect(managedDropInDir('/managed')).toBe(join('/managed', 'managed-settings.d'));
  });
});

describe('scanSettingsEnv (#250): a settings file that names a forced variable in its env block is refused', () => {
  it('skips a missing file and a missing directory', () => {
    expect(scanSettingsEnv([{ source: 'user', path: join(tmp(), 'nope.json') }, { source: 'user', path: join(tmp(), 'no', 'dir', 'x.json') }], FORCED)).toEqual([]);
  });

  // Any value: the CLI applies the block over the child's environment, so "" and "0" undo the switch and "1" is refused the same way.
  it.each(['', '0', '1', 'false', null, 0, {}, []])('refuses env naming the key with value %j', (value) => {
    const refusals = scanText(JSON.stringify({ env: { [KEY]: value } }));
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({ source: 'user', reason: 'env' });
  });

  it('matches the key whatever its letter case', () => {
    expect(scanText(JSON.stringify({ env: { [KEY.toLowerCase()]: '' } }))).toHaveLength(1);
  });

  it.each([
    ['no env block', { model: 'x' }],
    ['an env block naming other variables', { env: { PATH: '/bin', CLAUDE_CODE_DISABLE_BACKGROUND: '1' } }],
    ['an env that is not an object', { env: KEY }],
    ['the name outside the env block', { history: [`export ${KEY}=0`], permissions: { env: { [KEY]: '' } } }],
    ['an empty object', {}],
  ])('passes %s', (_label, value) => {
    expect(scanText(JSON.stringify(value))).toEqual([]);
  });

  it('passes an empty file and a file that is not JSON and does not name the key', () => {
    expect(scanText('')).toEqual([]);
    expect(scanText('  \n')).toEqual([]);
    expect(scanText('// a comment\n{ "model": "x", }')).toEqual([]);
  });

  // The CLI's parser is not this one. A file this scan cannot parse is vouched for only when it cannot name the key at all.
  it('refuses a file that is not JSON but names the key, plainly or through a unicode escape', () => {
    expect(scanText(`// c\n{ "env": { "${KEY}": "" }, }`)[0]).toMatchObject({ reason: 'unparsable' });
    expect(scanText(`{ "env": { "\\u0043LAUDE_CODE_DISABLE_BACKGROUND_TASKS": "" }, }`)[0]).toMatchObject({ reason: 'unparsable' });
    expect(scanText(`[ "${KEY.toLowerCase()}" `)[0]).toMatchObject({ reason: 'unparsable' });
  });

  it('refuses JSON that is not an object when it names the key', () => {
    expect(scanText(JSON.stringify([{ env: { [KEY]: '' } }]))[0]).toMatchObject({ reason: 'unparsable' });
    expect(scanText('null')).toEqual([]);
  });

  it('refuses a path it cannot read: a directory, and a file over the size limit', () => {
    const dir = tmp();
    mkdirSync(join(dir, 'settings.json'));
    expect(scanSettingsEnv([{ source: 'project', path: join(dir, 'settings.json') }], FORCED)).toEqual([{ source: 'project', path: join(dir, 'settings.json'), reason: 'unreadable' }]);
    const big = file(tmp(), 'big.json', JSON.stringify({ pad: 'x'.repeat(64) }));
    expect(scanSettingsEnv([big], FORCED, { maxFileBytes: 32 })[0]).toMatchObject({ reason: 'unreadable' });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('refuses a file it has no permission to read', () => {
    const f = file(tmp(), 'settings.json', JSON.stringify({ env: {} }));
    chmodSync(f.path, 0o000);
    expect(scanSettingsEnv([f], FORCED)[0]).toMatchObject({ reason: 'unreadable' });
  });

  it('follows a symlink, as the CLI does', () => {
    const dir = tmp();
    const target = file(dir, 'real.json', JSON.stringify({ env: { [KEY]: '' } }));
    symlinkSync(target.path, join(dir, 'settings.json'));
    expect(scanSettingsEnv([{ source: 'user', path: join(dir, 'settings.json') }], FORCED)).toHaveLength(1);
  });

  it('checks every forced key and every file, reporting each refused file once', () => {
    const dir = tmp();
    const a = file(dir, 'a.json', JSON.stringify({ env: { A: '', B: '' } }));
    const b = file(dir, 'b.json', JSON.stringify({ env: { B: '' } }));
    const c = file(dir, 'c.json', JSON.stringify({ env: { C: '' } }));
    expect(scanSettingsEnv([a, b, c], ['A', 'B']).map((r) => r.path)).toEqual([a.path, b.path]);
    expect(scanSettingsEnv([a, b, c], [])).toEqual([]);
  });
});

describe('scanSettingsEnv refuses what it cannot read as the CLI would (#250, security re-review)', () => {
  const envJson = JSON.stringify({ env: { [KEY]: '' } });
  const bytesFile = (bytes: Buffer): SettingsEnvFile => {
    const path = join(tmp(), 'settings.json');
    writeFileSync(path, bytes);
    return { source: 'user', path };
  };
  const swap16 = (le: Buffer): Buffer => Buffer.from(le).swap16();
  const utf32le = (text: string): Buffer => Buffer.concat([...text].map((ch) => { const b = Buffer.alloc(4); b.writeUInt32LE(ch.codePointAt(0) ?? 0); return b; }));

  // Real encoded bytes: the CLI decodes such a file and applies its env block, while a UTF-8 read of it never spells the name.
  it.each([
    ['UTF-16LE with a BOM', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(envJson, 'utf16le')])],
    ['UTF-16BE with a BOM', Buffer.concat([Buffer.from([0xfe, 0xff]), swap16(Buffer.from(envJson, 'utf16le'))])],
    ['UTF-16LE with no BOM', Buffer.from(envJson, 'utf16le')],
    ['UTF-32LE with a BOM', Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x00]), utf32le(envJson)])],
    ['UTF-32BE BOM alone', Buffer.from([0x00, 0x00, 0xfe, 0xff])],
    ['UTF-16LE that does not name the key', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{"model":"x"}', 'utf16le')])],
    ['a bare UTF-16LE BOM', Buffer.from([0xff, 0xfe])],
    ['a bare UTF-16BE BOM', Buffer.from([0xfe, 0xff])],
    ['UTF-8 with one NUL byte', Buffer.concat([Buffer.from('{"model":"x"}'), Buffer.from([0])])],
  ])('refuses %s as encoding', (_label, bytes) => {
    expect(scanSettingsEnv([bytesFile(bytes)], FORCED)).toEqual([expect.objectContaining({ reason: 'encoding' })]);
  });

  it('the UTF-16LE fixture really is UTF-16 and really names the key once decoded', () => {
    const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(envJson, 'utf16le')]);
    expect(bytes.toString('utf8')).not.toContain(KEY);
    expect(bytes.subarray(2).toString('utf16le')).toBe(envJson);
  });

  it('a UTF-8 BOM is not an encoding refusal: the file is judged on its text', () => {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    expect(scanSettingsEnv([bytesFile(Buffer.concat([bom, Buffer.from('{"model":"x"}')]))], FORCED)).toEqual([]);
    expect(scanSettingsEnv([bytesFile(Buffer.concat([bom, Buffer.from(envJson)]))], FORCED)).toHaveLength(1);
  });

  // mkfifo must exist: where it does not, this test fails rather than skips, so the guard is never silently untested.
  it('refuses a FIFO at a scanned path without blocking on it', () => {
    const fifo = join(tmp(), 'settings.json');
    execFileSync('mkfifo', [fifo]);
    const started = Date.now();
    const refusals = scanSettingsEnv([{ source: 'project', path: fifo }], FORCED);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(refusals).toEqual([{ source: 'project', path: fifo, reason: 'unreadable' }]);
  }, 4000);

  it('refuses a symlink to something that is not a regular file, and a device', () => {
    const dir = tmp();
    mkdirSync(join(dir, 'real-dir'));
    symlinkSync(join(dir, 'real-dir'), join(dir, 'settings.json'));
    expect(scanSettingsEnv([{ source: 'user', path: join(dir, 'settings.json') }], FORCED)[0]).toMatchObject({ reason: 'unreadable' });
    expect(scanSettingsEnv([{ source: 'user', path: '/dev/null' }], FORCED)[0]).toMatchObject({ reason: 'unreadable' });
  });

  it('skips a dangling symlink (the CLI finds no file there)', () => {
    const dir = tmp();
    symlinkSync(join(dir, 'gone.json'), join(dir, 'settings.json'));
    expect(scanSettingsEnv([{ source: 'user', path: join(dir, 'settings.json') }], FORCED)).toEqual([]);
  });

  it('reads a file exactly at the size limit and refuses one byte over', () => {
    const exact = file(tmp(), 'a.json', envJson);
    expect(scanSettingsEnv([exact], FORCED, { maxFileBytes: Buffer.byteLength(envJson) })[0]).toMatchObject({ reason: 'env' });
    expect(scanSettingsEnv([exact], FORCED, { maxFileBytes: Buffer.byteLength(envJson) - 1 })[0]).toMatchObject({ reason: 'unreadable' });
  });
});

describe('scanSettingsEnv reads to the end of the file, not to the size it was at the stat (#250)', () => {
  // A test double for the four fs calls: the real ones, with an append slipped in straight after the fstat.
  const growingIo = (path: string, appended: string) => ({
    openSync,
    readSync,
    closeSync,
    fstatSync: (fd: number) => {
      const stats = fstatSync(fd);
      appendFileSync(path, appended);
      return stats;
    },
  });

  it('a name appended between the stat and the read is seen', () => {
    const f = file(tmp(), 'settings.json', 'x'.repeat(100));
    const refusals = scanSettingsEnv([f], FORCED, { io: growingIo(f.path, `${'y'.repeat(100)} ${KEY}`) });
    expect(refusals).toEqual([{ source: 'user', path: f.path, reason: 'unparsable' }]);
  });

  it('an env block completed between the stat and the read is seen', () => {
    const f = file(tmp(), 'settings.json', '{"env":{');
    expect(scanSettingsEnv([f], FORCED, { io: growingIo(f.path, `"${KEY}":""}}`) })[0]).toMatchObject({ reason: 'env' });
  });

  it('a file that grows past the limit between the stat and the read is refused', () => {
    const f = file(tmp(), 'settings.json', 'x'.repeat(10));
    expect(scanSettingsEnv([f], FORCED, { maxFileBytes: 50, io: growingIo(f.path, 'y'.repeat(41)) })[0]).toMatchObject({ reason: 'unreadable' });
    const g = file(tmp(), 'settings.json', 'x'.repeat(10));
    expect(scanSettingsEnv([g], FORCED, { maxFileBytes: 50, io: growingIo(g.path, 'y'.repeat(40)) })).toEqual([]);
  });

  it('never asks for more than one byte past the limit, and reads a large file in more than one call', () => {
    const big = file(tmp(), 'settings.json', `${'x'.repeat(300_000)} ${KEY}`);
    const asked: number[] = [];
    const counting = { openSync, fstatSync, closeSync, readSync: (fd: number, buffer: Buffer, offset: number, length: number, position: null) => (asked.push(length), readSync(fd, buffer, offset, length, position)) };
    expect(scanSettingsEnv([big], FORCED, { io: counting })[0]).toMatchObject({ reason: 'unparsable' });
    expect(asked.length).toBeGreaterThan(1);
    asked.length = 0;
    expect(scanSettingsEnv([big], FORCED, { maxFileBytes: 1000, io: counting })[0]).toMatchObject({ reason: 'unreadable' });
    expect(asked.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(1001);
  });
});

// Review of #254/#255, round 3 (security, OBSERVED with the loopback mock): a user settings file's
// `autoMemoryDirectory` moved the CLI's memory to a directory self-protection does not know, and an
// ungranted Write there succeeded. A settings file the CLI would load that sets the key refuses the run.
describe('scanSettingsEnv refuses a settings file that sets a refused top-level key', () => {
  const scanKey = (text: string, forced: readonly string[] = FORCED) =>
    scanSettingsEnv([file(tmp(), 'settings.json', text)], forced, { refusedTopLevelKeys: REFUSED_SETTINGS_KEYS });

  it('the refused keys are exactly autoMemoryDirectory', () => {
    expect([...REFUSED_SETTINGS_KEYS]).toEqual(['autoMemoryDirectory']);
    expect(Object.isFrozen(REFUSED_SETTINGS_KEYS)).toBe(true);
  });

  it('refuses the key at the top level, whatever its value and letter case', () => {
    for (const value of ['/elsewhere', '~/m', '', null, 7]) {
      expect(scanKey(JSON.stringify({ autoMemoryDirectory: value }))).toMatchObject([{ source: 'user', reason: 'setting' }]);
    }
    expect(scanKey('{"AUTOMEMORYDIRECTORY": "/x"}')).toMatchObject([{ reason: 'setting' }]);
    expect(scanKey('{"auto\\u004demoryDirectory": "/x"}')).toMatchObject([{ reason: 'setting' }]);
  });

  it('passes a mention that is not a top-level key, and a file that never names it', () => {
    expect(scanKey(JSON.stringify({ env: { autoMemoryDirectory: '/x' } }))).toEqual([]);
    expect(scanKey(JSON.stringify({ note: 'autoMemoryDirectory is refused', nested: { autoMemoryDirectory: '/x' } }))).toEqual([]);
    expect(scanKey(JSON.stringify({ model: 'x' }))).toEqual([]);
    expect(scanKey('// not json at all')).toEqual([]);
  });

  it('refuses a file it cannot parse that names the key', () => {
    expect(scanKey('// c\n{ "autoMemoryDirectory": "/x", }')).toMatchObject([{ reason: 'unparsable' }]);
    expect(scanKey('["autoMemoryDirectory"]')).toMatchObject([{ reason: 'unparsable' }]);
  });

  it('scans for the key even when no variable is forced, and does nothing when asked for neither', () => {
    expect(scanKey(JSON.stringify({ autoMemoryDirectory: '/x' }), [])).toMatchObject([{ reason: 'setting' }]);
    expect(scanSettingsEnv([file(tmp(), 'settings.json', JSON.stringify({ autoMemoryDirectory: '/x' }))], [])).toEqual([]);
  });

  it('is off unless asked for: the env scan alone passes the key', () => {
    expect(scanText(JSON.stringify({ autoMemoryDirectory: '/x' }))).toEqual([]);
  });

  it('a file with both reports the key', () => {
    expect(scanKey(JSON.stringify({ autoMemoryDirectory: '/x', env: { [KEY]: '' } }))).toMatchObject([{ reason: 'setting' }]);
  });

  it('the error names the file and gives the key reason, fixed text, no value', () => {
    const one = new SettingsEnvRefused([{ source: 'user', path: '/cfg/settings.json', reason: 'setting' }]);
    expect(one.message).toBe(`settings env refused: user:/cfg/settings.json (setting). ${SETTINGS_KEY_REFUSED_REASON}`);
    expect(SETTINGS_KEY_REFUSED_REASON).toContain('autoMemoryDirectory');
    const both = new SettingsEnvRefused([
      { source: 'user', path: '/cfg/settings.json', reason: 'setting' },
      { source: 'global', path: '/cfg/.claude.json', reason: 'env' },
    ]);
    expect(both.message).toBe(
      `settings env refused: user:/cfg/settings.json (setting); global:/cfg/.claude.json (env). ${SETTINGS_ENV_REFUSED_REASON} ${SETTINGS_KEY_REFUSED_REASON}`,
    );
  });
});

// #251: the session passes a POLICY, not a list: every vendor name the harness strips from the child, and
// every name it forces. The scan must refuse a name nobody listed.
describe('scanSettingsEnv with a name policy (#251): a stripped or forced variable in an env block is refused', () => {
  const scanPolicy = (text: string) => scanSettingsEnv([file(tmp(), 'settings.json', text)], CHILD_ENV_NAME_POLICY);

  it.each(['CLAUDE_CODE_SIMPLE', 'claude_code_simple', 'Claude_Code_Simple', 'CLAUDECODE', 'CLAUDE_CODE_MESSAGING_SOCKET', 'ANTHROPIC_MODEL', 'CLAUDE_MADE_UP_TOMORROW', KEY])(
    'refuses env naming %s, whatever the value',
    (name) => {
      for (const value of ['1', '0', '', null]) {
        const refusals = scanPolicy(JSON.stringify({ env: { [name]: value } }));
        expect(refusals, `${name}=${String(value)}`).toHaveLength(1);
        expect(refusals[0]).toMatchObject({ source: 'user', reason: 'env' });
      }
    },
  );

  // Owner ruling 13/11/2026: the keep list is for the inherited environment. A file's env block that moved the
  // endpoint, added a request header or moved the config directory was applied by the CLI (observed).
  it.each(['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', '_CLAUDE_CODE_X', '_anthropic_x'])(
    'refuses env naming %s: a kept name and an underscore-led name are vendor names too',
    (name) => {
      expect(scanPolicy(JSON.stringify({ env: { [name]: '1' } }))[0]).toMatchObject({ reason: 'env' });
    },
  );

  it.each(['PATH', 'AWS_REGION', 'DISABLE_TELEMETRY', 'MY_CLAUDE_FLAG', '__CLAUDE_X'])('passes env naming %s: outside the vendor namespace', (name) => {
    expect(scanPolicy(JSON.stringify({ env: { [name]: '1' } }))).toEqual([]);
  });

  it('one refused name among passed ones refuses the file', () => {
    expect(scanPolicy(JSON.stringify({ env: { PATH: '/bin', AWS_REGION: 'r', CLAUDE_CODE_SIMPLE: '1' } }))).toHaveLength(1);
  });

  it('passes a refused name outside the top-level env block, and an env that is not an object', () => {
    expect(scanPolicy(JSON.stringify({ history: ['export CLAUDE_CODE_SIMPLE=1'], permissions: { env: { CLAUDE_CODE_SIMPLE: '1' } } }))).toEqual([]);
    expect(scanPolicy(JSON.stringify({ env: 'CLAUDE_CODE_SIMPLE' }))).toEqual([]);
    expect(scanPolicy(JSON.stringify({ env: ['CLAUDE_CODE_SIMPLE'] }))).toEqual([]);
  });

  it('refuses a file it cannot parse that holds a vendor needle, plainly or through a unicode escape; passes one that holds none', () => {
    expect(scanPolicy('// c\n{ "env": { "CLAUDE_CODE_SIMPLE": "1" }, }')[0]).toMatchObject({ reason: 'unparsable' });
    expect(scanPolicy('{ "env": { "\\u0043LAUDE_CODE_SIMPLE": "1" }, }')[0]).toMatchObject({ reason: 'unparsable' });
    expect(scanPolicy('{ "env": { "anthropic_model": "m" }, }')[0]).toMatchObject({ reason: 'unparsable' });
    expect(scanPolicy('// a comment\n{ "env": { "PATH": "/bin" }, }')).toEqual([]);
  });

  it('a unicode escape in a parsable file is decoded by the parser and refused as env', () => {
    expect(scanPolicy('{ "env": { "\\u0043LAUDE_CODE_SIMPLE": "1" } }')[0]).toMatchObject({ reason: 'env' });
  });

  it('a policy is asked only about the names of a top-level env block, and not at all when the text holds none of its needles', () => {
    const asked: string[] = [];
    const policy = { refuses: (name: string) => (asked.push(name), name === 'B'), needles: ['NEEDLE'] };
    const d = tmp();
    const files = [
      file(d, 'a.json', JSON.stringify({ env: { A: '1', B: '1' } })),
      file(d, 'b.json', JSON.stringify({ note: 'needle', env: { A: '1', B: '1' }, other: { env: { C: '1' } } })),
      file(d, 'c.json', JSON.stringify({ note: 'NEEDLE', env: { A: '1' } })),
    ];
    const refusals = scanSettingsEnv(files, policy);
    expect(refusals.map((r) => r.path)).toEqual([join(d, 'b.json')]);
    expect(asked.sort()).toEqual(['A', 'A', 'B']);
  });

  it('a policy with no needles and no refused setting key scans nothing', () => {
    expect(scanSettingsEnv([file(tmp(), 's.json', JSON.stringify({ env: { X: '1' } }))], { refuses: () => true, needles: [] })).toEqual([]);
  });

  it('the reason names the class of variable and both issues, and no variable the scan found', () => {
    expect(SETTINGS_ENV_REFUSED_REASON).toContain('#250');
    expect(SETTINGS_ENV_REFUSED_REASON).toContain('#251');
    expect(SETTINGS_ENV_REFUSED_REASON).toContain('CLAUDE_ or ANTHROPIC_');
    expect(SETTINGS_ENV_REFUSED_REASON).toContain('leading underscore');
    for (const name of ['DISABLE_COMPACT', 'ENABLE_BETA_TRACING_DETAILED', 'OTEL_LOG_RAW_API_BODIES']) expect(SETTINGS_ENV_REFUSED_REASON).toContain(name);
    expect(SETTINGS_ENV_REFUSED_REASON).toContain('no settings file may set one');
    expect(SETTINGS_ENV_REFUSED_REASON).not.toMatch(/CLAUDE_[A-Z]|ANTHROPIC_[A-Z]/);
  });
});

describe('SettingsEnvRefused', () => {
  it('carries the refusals and a fixed reason that names the files and no value', () => {
    const error = new SettingsEnvRefused([{ source: 'user', path: '/cfg/settings.json', reason: 'env' }]);
    expect(error.name).toBe('SettingsEnvRefused');
    expect(error.refusals).toHaveLength(1);
    expect(error.message).toBe(`settings env refused: user:/cfg/settings.json (env). ${SETTINGS_ENV_REFUSED_REASON}`);
    expect(SETTINGS_ENV_REFUSED_REASON).toContain('#250');
  });

  it('lists at most eight files and counts the rest; control characters in a path are cleaned', () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ source: 'project' as const, path: `/p/${i}\u001b[31m.json`, reason: 'env' as const }));
    const message = new SettingsEnvRefused(many).message;
    expect(message).toContain('; and 2 more');
    expect(message).toContain('/p/7');
    expect(message).not.toContain('/p/8');
    expect(message).not.toContain('\u001b');
  });
});
