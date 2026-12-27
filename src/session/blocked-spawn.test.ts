import type * as ChildProcess from 'node:child_process';
import type * as Fs from 'node:fs';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createHookRuntime } from '../hooks/index.js';
import { createMemoryStore, openMemoryDatabase } from '../memory/index.js';
import { route } from '../router/index.js';
import { amongSessionFiles, claudeFilesBlockArgs } from '../security/claude-files-block.js';
import { type ClaudeFiles, claudeFilesDenyRules, operatorClaudeFiles } from '../security/index.js';
import { setPlatform } from '../../test/platform.js';
import { fakeChild, noSettingsWatch } from '../../test/prompt-hook.js';
import { build, closeDbs, drivenQuery, start } from '../../test/session-harness.js';
import { blockedRunRefusal, blockedSpawn, childTmpDir, ClaudeFilesBlockRefused, toollessBlock, toollessCli } from './blocked-spawn.js';
import { createSession } from './session.js';
import type { QueryFn, QueryOptions, SdkMessage, SdkSpawnOptions, SessionConfig, SessionDeps, SessionJudge, SpawnChildFn, ToollessCli } from './types.js';

// ADR-0051, the session's side of the block: what it starts in place of the CLI, and when it starts nothing. The block itself
// is run for real in src/security/claude-files-block.test.ts, and that of a CLI without tools in blocked-spawn.mac.test.ts.

// Linux has no `sandbox-exec`, so the first answers the start check as macOS does. This file writes into the child's temporary
// folder and changes its mode, so the second is a folder of its own, not the one real runs share.
const fake = vi.hoisted(() => ({ starts: true, notFor: '', tmp: '' }));
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof ChildProcess>();
  const spawnSync = (file: string, args: string[], ...rest: unknown[]): unknown => {
    if (file !== '/usr/bin/sandbox-exec') return (real.spawnSync as (...a: unknown[]) => unknown)(file, args, ...rest);
    if (!fake.starts || args.includes(`OWN=${fake.notFor}`)) return { status: 71, stderr: 'sandbox-exec: sandbox_apply: Operation not permitted\n' };
    if (!args.includes('/bin/ls')) return { status: 0 }; // `osSandbox` has a start check of its own
    const looked = args.slice(args.indexOf('/bin/ls') + 2);
    return { status: 1, stdout: '', stderr: looked.map((dir) => `ls: ${dir}: ${existsSync(dir) ? 'Operation not permitted' : 'No such file or directory'}\n`).join('') };
  };
  return { ...real, spawnSync };
});
vi.mock('node:fs', async (original) => {
  const real = await original<typeof Fs>();
  const shared = `${real.realpathSync('/tmp')}/agent-harness-`;
  const moved = (path: Fs.PathLike): Fs.PathLike => (String(path).startsWith(shared) ? join(fake.tmp, basename(String(path))) : path);
  const fs = {
    ...real,
    mkdirSync: (path: Fs.PathLike, options?: Fs.MakeDirectoryOptions) => real.mkdirSync(moved(path), options),
    lstatSync: (path: Fs.PathLike, options?: Fs.StatSyncOptions) => real.lstatSync(moved(path), options),
  };
  return { ...fs, default: fs };
});

const UID = userInfo().uid;
const NAME = `agent-harness-${UID}`;
/** The path the child is handed, in `/tmp` by its real name; the mock above keeps its folder in `fake.tmp`. */
const CHILD_TMP = join(realpathSync('/tmp'), NAME);
const CLI = '/packages/claude-agent-sdk/claude';
const CLI_ARGS = ['--output-format', 'stream-json'];
const MUST = /must be a folder of yours with mode 0700; remove it and run again$/;

const made: string[] = [];
let restorePlatform: () => void;
beforeEach(() => {
  fake.starts = true;
  fake.notFor = '';
  fake.tmp = tempDir();
  restorePlatform = setPlatform('darwin');
});
afterEach(() => {
  restorePlatform();
  vi.unstubAllEnvs();
  closeDbs();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'blocked-run-')));
  made.push(dir);
  return dir;
}

/** A made-up user: `~/.claude` is there, and the child has a config folder of its own that `CLAUDE_CONFIG_DIR` names. */
function madeUpFiles(): ClaudeFiles {
  const home = tempDir();
  const own = join(home, '.harness', 'claude-config');
  mkdirSync(join(home, '.claude'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', own);
  return { home, folders: [join(home, '.claude'), join(home, 'Library', 'Keychains')], own };
}

/** A made-up user with a folder for the judge's CLI, closed to the agent like the others. */
function judgedFiles(): { files: ClaudeFiles; judge: string } {
  const files = madeUpFiles();
  const judge = join(dirname(files.own), 'judge-config-1');
  for (const dir of [files.own, judge]) mkdirSync(dir, { recursive: true });
  return { files: { ...files, folders: [...files.folders, judge] }, judge };
}

function recorder(): { started: SdkSpawnOptions[]; spawnChild: SpawnChildFn } {
  const started: SdkSpawnOptions[] = [];
  return {
    started,
    spawnChild: (options) => {
      started.push(options);
      return fakeChild();
    },
  };
}

describe('childTmpDir', () => {
  it('makes a private folder of the user that ran the harness', () => {
    const base = tempDir();
    const dir = childTmpDir(UID, base);
    expect(dir).toBe(join(base, NAME));
    const stat = lstatSync(dir);
    expect([stat.isDirectory(), stat.mode & 0o777]).toEqual([true, 0o700]);
  });

  it('uses the one that is there, and keeps what is in it', () => {
    const base = tempDir();
    writeFileSync(join(childTmpDir(UID, base), 'of-another-run'), 'kept');
    expect(readFileSync(join(childTmpDir(UID, base), 'of-another-run'), 'utf8')).toBe('kept');
  });

  it.each<[string, (at: string) => void]>([
    ['a link to a folder', (at) => symlinkSync(tempDir(), at)],
    ['a file', (at) => writeFileSync(at, '', { mode: 0o600 })],
    ['a folder others can read', (at) => { mkdirSync(at); chmodSync(at, 0o755); }],
  ])('refuses %s in its place', (_name, put) => {
    const base = tempDir();
    put(join(base, NAME));
    expect(() => childTmpDir(UID, base)).toThrow(MUST);
  });

  it("is never one of the names the block closes beside it, those of the user's other sessions", () => {
    const base = tempDir();
    expect(amongSessionFiles(childTmpDir(UID, base), [base])).toBe(false);
    expect(amongSessionFiles(join(base, `claude-${UID}`), [base])).toBe(true);
  });

  it('refuses a folder that belongs to someone else', () => {
    // The folder is this user's, so for any other user id it is someone else's.
    expect(() => childTmpDir(UID + 1, tempDir())).toThrow(MUST);
  });
});

describe('blockedSpawn', () => {
  function spawned(files: ClaudeFiles, env: SdkSpawnOptions['env'], tmpDirs: readonly string[] = [tempDir()]): SdkSpawnOptions[] {
    const { started, spawnChild } = recorder();
    const signal = new AbortController().signal;
    blockedSpawn(spawnChild, { files, projectDir: '/work', codeDirs: [], tmpDirs })({ command: CLI, args: CLI_ARGS, cwd: '/work', env, signal });
    return started;
  }

  it('starts sandbox-exec with the block, then the command it was given, and hands on the rest', () => {
    const files = madeUpFiles();
    const tmpDirs = [tempDir()];
    const [options] = spawned(files, { CLAUDE_CONFIG_DIR: files.own, LANG: 'C' }, tmpDirs);
    expect(options).toEqual({
      command: '/usr/bin/sandbox-exec',
      args: [...claudeFilesBlockArgs({ files, projectDir: '/work', codeDirs: [], tmpDirs }), CLI, ...CLI_ARGS],
      cwd: '/work',
      env: { CLAUDE_CONFIG_DIR: files.own, LANG: 'C', CLAUDE_CODE_TMPDIR: CHILD_TMP },
      signal: expect.any(AbortSignal) as AbortSignal,
    });
  });

  it('drops the entries of PATH that lie in a closed folder, and changes nothing in the environment it was given', () => {
    const files = madeUpFiles();
    const env = { CLAUDE_CONFIG_DIR: files.own, PATH: `/usr/bin:${files.home}/.claude/bin:/bin` };
    expect(spawned(files, env)[0]?.env.PATH).toBe('/usr/bin:/bin');
    expect(env).toEqual({ CLAUDE_CONFIG_DIR: files.own, PATH: `/usr/bin:${files.home}/.claude/bin:/bin` });
  });

  it("moves TMPDIR only when it is one of the user's sessions' folders, which the block closes", () => {
    const files = madeUpFiles();
    const shared = tempDir();
    const env = { CLAUDE_CONFIG_DIR: files.own };
    expect(spawned(files, { ...env, TMPDIR: join(shared, 'claude-501', 'tasks') }, [shared])[0]?.env.TMPDIR).toBe(CHILD_TMP);
    expect(spawned(files, { ...env, TMPDIR: join(shared, 'mine') }, [shared])[0]?.env.TMPDIR).toBe(join(shared, 'mine'));
    expect(spawned(files, env, [shared])[0]?.env).not.toHaveProperty('TMPDIR');
  });

  it("knows the child's config folder by any of its names", () => {
    const files = madeUpFiles();
    mkdirSync(files.own, { recursive: true });
    symlinkSync(files.own, join(files.home, 'link'));
    expect(spawned({ ...files, own: join(files.home, 'link') }, { CLAUDE_CONFIG_DIR: files.own }).map((o) => o.command)).toEqual(['/usr/bin/sandbox-exec']);
  });

  it.each<[string, (files: ClaudeFiles) => SdkSpawnOptions['env']]>([
    ['is not set', () => ({})],
    ['is empty', () => ({ CLAUDE_CONFIG_DIR: '' })],
    ['names another folder', ({ home }) => ({ CLAUDE_CONFIG_DIR: join(home, 'elsewhere') })],
  ])("starts nothing when the child's CLAUDE_CONFIG_DIR %s", (_name, envOf) => {
    const files = madeUpFiles();
    const { started, spawnChild } = recorder();
    const spawn = blockedSpawn(spawnChild, { files, projectDir: '/work', codeDirs: [], tmpDirs: [] });
    // From that very folder, as the judge's CLI is: an empty name would mean it.
    expect(() => spawn({ command: CLI, args: CLI_ARGS, cwd: files.own, env: envOf(files), signal: new AbortController().signal })).toThrow(/CLAUDE_CONFIG_DIR/);
    expect(started).toEqual([]);
  });
});

// The judge's CLI and the eval adversary's run beside the agent's, which can write its own config folder and must not reach theirs.
describe('the block of a CLI without tools', () => {
  it("is the agent's with the two folders changed round: its own open, the agent's closed; whatever else it holds comes along", () => {
    const { files, judge } = judgedFiles();
    const input = { files, projectDir: '/work', codeDirs: ['/code'], tmpDirs: ['/shared'], added: 'later' };
    expect(toollessBlock(input, judge)).toEqual({ ...input, files: { home: files.home, folders: [join(files.home, '.claude'), join(files.home, 'Library', 'Keychains'), files.own], own: judge } });
    expect(files.folders).toContain(judge);
  });

  it('starts it like any other child in the block, with its temporary files in its own folder and not in the one the agent can write', () => {
    const { files, judge } = judgedFiles();
    const block = toollessBlock({ files, projectDir: '/work', codeDirs: [], tmpDirs: [tempDir()] }, judge);
    const { started, spawnChild } = recorder();
    const cli = toollessCli(spawnChild, block);
    expect(cli.dir).toBe(judge);
    for (const temp of [{}, { TMPDIR: '/var/of-the-user' }]) {
      cli.spawn({ command: CLI, args: CLI_ARGS, cwd: judge, env: { CLAUDE_CONFIG_DIR: judge, PATH: '/usr/bin:/bin', ...temp }, signal: new AbortController().signal });
    }
    const start = {
      command: '/usr/bin/sandbox-exec',
      args: [...claudeFilesBlockArgs(block), CLI, ...CLI_ARGS],
      cwd: judge,
      env: { CLAUDE_CONFIG_DIR: judge, PATH: '/usr/bin:/bin', TMPDIR: judge, CLAUDE_CODE_TMPDIR: judge },
      signal: expect.any(AbortSignal) as AbortSignal,
    };
    expect(started).toEqual([start, start]);
    expect(existsSync(join(fake.tmp, NAME))).toBe(false);
  });

  it("starts nothing with the agent's own config folder", () => {
    const { files, judge } = judgedFiles();
    const { started, spawnChild } = recorder();
    const { spawn } = toollessCli(spawnChild, toollessBlock({ files, projectDir: '/work', codeDirs: [], tmpDirs: [] }, judge));
    expect(() => spawn({ command: CLI, args: CLI_ARGS, env: { CLAUDE_CONFIG_DIR: files.own }, signal: new AbortController().signal })).toThrow(/CLAUDE_CONFIG_DIR/);
    expect(started).toEqual([]);
  });
});

describe('blockedRunRefusal', () => {
  it('is null where the block starts and the temporary folder is good', () => {
    expect(blockedRunRefusal({ files: madeUpFiles(), projectDir: process.cwd() })).toBeNull();
    expect(existsSync(join(fake.tmp, NAME))).toBe(true);
  });

  it("makes the child's config folder where it is missing, for the user alone: in the block the CLI cannot", () => {
    const files = madeUpFiles();
    const own = join(files.home, 'new', 'config');
    expect(blockedRunRefusal({ files: { ...files, own }, projectDir: process.cwd() })).toBeNull();
    expect(lstatSync(own).mode & 0o777).toBe(0o700);
  });

  it('gives the reason of the block, and that of the temporary folder', () => {
    const input = { files: madeUpFiles(), projectDir: process.cwd() };
    writeFileSync(join(fake.tmp, NAME), '');
    expect(blockedRunRefusal(input)).toBe(`${CHILD_TMP} must be a folder of yours with mode 0700; remove it and run again`);
    fake.starts = false;
    expect(blockedRunRefusal(input)).toMatch(/^macOS could not start the block around the CLI/);
  });

  it('goes by the platform it is given', () => {
    const input = { files: madeUpFiles(), projectDir: process.cwd() };
    expect(blockedRunRefusal(input, 'linux')).toBe('the block around the CLI is macOS only (this is linux)');
    const restore = setPlatform('linux');
    try {
      expect(blockedRunRefusal(input, 'darwin')).toBeNull();
    } finally {
      restore();
    }
  });
});

const INIT = { type: 'system', subtype: 'init', session_id: 'sdk-1' } as SdkMessage;
const RESULT = { type: 'result', subtype: 'success', result: 'done', session_id: 'sdk-1', num_turns: 1, total_cost_usd: 0 } as SdkMessage;

/** A session over a stand-in for the SDK and a healthy CLI: it starts its "CLI" through the session's spawn function, with the environment the session passed. */
function session(config: Partial<SessionConfig>, over: Partial<SessionDeps> = {}) {
  const { started, spawnChild } = recorder();
  const queries: (QueryOptions | undefined)[] = [];
  const query: QueryFn = ({ prompt, options }) => {
    queries.push(options);
    const signal = new AbortController().signal;
    options?.spawnClaudeCodeProcess?.({ command: CLI, args: CLI_ARGS, env: options.env ?? {}, signal });
    return (async function* () {
      const input = { hook_event_name: 'UserPromptSubmit' as const, prompt, session_id: 'sdk-1' };
      for (const matcher of options?.hooks?.UserPromptSubmit ?? []) for (const callback of matcher.hooks) await callback(input, undefined, { signal });
      yield INIT;
      yield RESULT;
    })();
  };
  const deps: SessionDeps = {
    query,
    hooks: createHookRuntime(),
    memory: createMemoryStore(openMemoryDatabase({ path: ':memory:' })),
    loadSkills: () => ({ skills: [], errors: [], root: '/skills' }),
    route,
    scanAgents: () => ({ admittedNames: new Set<string>(), refusals: [], filesScanned: 0 }),
    scanSettingsEnv: () => [],
    spawnChild,
    watchSettings: noSettingsWatch,
    ...over,
  };
  return { started, queries, create: () => createSession(deps, { skillsDir: null, ...config }) };
}

describe('SessionConfig.claudeFilesBlock', () => {
  it('starts the CLI in the block', async () => {
    const claudeFiles = madeUpFiles();
    const s = session({ claudeFiles, claudeFilesBlock: true });
    await expect(s.create().run('p')).resolves.toMatchObject({ resultText: 'done' });
    expect(s.started.map((o) => [o.command, o.args])).toEqual([
      ['/usr/bin/sandbox-exec', [...claudeFilesBlockArgs({ files: claudeFiles, projectDir: process.cwd() }), CLI, ...CLI_ARGS]],
    ]);
    // The session takes the inherited one away, so it is set after that.
    expect(s.started[0]?.env.CLAUDE_CODE_TMPDIR).toBe(CHILD_TMP);
  });

  it('works the list out once: what it was checked with is what the block and the deny rules are made of', async () => {
    const own = join(homedir(), '.harness', 'claude-config');
    vi.stubEnv('CLAUDE_CONFIG_DIR', own);
    const files = operatorClaudeFiles({ home: homedir(), cwd: process.cwd(), own });
    const s = session({ claudeFilesBlock: true });
    const created = s.create();
    await created.run('p');
    expect(s.started.map((o) => o.args)).toEqual([[...claudeFilesBlockArgs({ files, projectDir: process.cwd() }), CLI, ...CLI_ARGS]]);
    expect(s.queries.map((o) => o?.settings?.permissions?.deny)).toEqual([claudeFilesDenyRules(files)]);
    // Another folder by the time of the next run would be one that nothing has checked.
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(homedir(), '.harness', 'another'));
    await expect(created.run('p')).rejects.toThrow(/CLAUDE_CONFIG_DIR/);
    expect(s.started).toHaveLength(1);
  });

  it.each([undefined, false])('starts the CLI itself when it is %s', async (claudeFilesBlock) => {
    const s = session({ claudeFiles: madeUpFiles(), claudeFilesBlock });
    await s.create().run('p');
    expect(s.started.map((o) => [o.command, o.args])).toEqual([[CLI, CLI_ARGS]]);
    expect(s.started[0]?.env).not.toHaveProperty('CLAUDE_CODE_TMPDIR');
    expect(existsSync(join(fake.tmp, NAME))).toBe(false);
  });

  // The one thing a run with the block may never do is start its CLI without it.
  it.each<[string, () => void, RegExp]>([
    ["the child's config folder changed", () => vi.stubEnv('CLAUDE_CONFIG_DIR', '/elsewhere'), /CLAUDE_CONFIG_DIR/],
    ["the child's config folder is gone from the environment", () => vi.stubEnv('CLAUDE_CONFIG_DIR', undefined as unknown as string), /CLAUDE_CONFIG_DIR/],
    ['the temporary folder went bad', () => chmodSync(join(fake.tmp, NAME), 0o755), MUST],
  ])('starts nothing at all when, after the session was created, %s', async (_name, change, reason) => {
    const claudeFiles = madeUpFiles();
    const s = session({ claudeFiles, claudeFilesBlock: true });
    const created = s.create();
    change();
    await expect(created.run('p')).rejects.toThrow(reason);
    expect(s.started).toEqual([]);
  });

  it.each<[string, (files: ClaudeFiles) => Partial<SessionConfig>, RegExp]>([
    ['with osSandbox', (claudeFiles) => ({ claudeFiles, osSandbox: { denyWrite: [] } }), /osSandbox/],
    ['with the user settings source', (claudeFiles) => ({ claudeFiles, settingSources: ['project', 'user'] }), /settingSources/],
    ["when the child's config folder is one of the user's files", ({ home }) => ({ claudeFiles: { home, folders: [], own: join(home, '.claude') } }), /config folder/],
  ])('is refused %s when the session is created', (_name, configOf, reason) => {
    const s = session({ ...configOf(madeUpFiles()), claudeFilesBlock: true });
    expect(s.create).toThrow(reason);
    expect([s.started, s.queries]).toEqual([[], []]);
  });

  // The judge's CLI runs beside the agent's and nothing is scanned before it, so it must not read the folder the agent can write.
  it('is refused with a judge that has no folder of its own, when the session is created', () => {
    const files = madeUpFiles();
    const own = join(files.home, '.harness', 'judge-config-1');
    const judged: Partial<SessionDeps> = {
      judge: { call: async () => ({ ok: true, verdict: 'pass', costUsd: null }), maxCallsPerRun: 1 },
      scanInjection: () => ({ verdict: 'pass', rule_ids: [], excerpts: [], suspicious: false }),
      redactSecrets: (text) => ({ redacted: text, findings: [] }),
    };
    expect(session({ claudeFiles: files, claudeFilesBlock: true }, judged).create).toThrow(/needs claudeFiles\.judge/);
    expect(session({ claudeFiles: { ...files, folders: [...files.folders, own], judge: own }, claudeFilesBlock: true }, judged).create).not.toThrow();
    // Without the block a script can write the user's own folder too: a folder of the judge's own would close nothing.
    expect(session({ claudeFiles: files }, judged).create).not.toThrow();
  });

  /** A session whose agent reads one file, with a judge that records what each of its calls is handed. */
  function judgedSession(files: ClaudeFiles, judge: string) {
    const { started, spawnChild } = recorder();
    const clis: (ToollessCli | undefined)[] = [];
    const call: SessionJudge['call'] = async (_text, _signal, cli) => {
      clis.push(cli);
      return { ok: true, verdict: 'pass', costUsd: null };
    };
    const built = build(drivenQuery([{ id: 'toolu_1', output: 'plain notes' }]).query, { call, maxCallsPerRun: 1 }, { spawnChild });
    return { started, clis, create: () => start(built, { claudeFiles: { ...files, judge }, claudeFilesBlock: true }) };
  }

  it("starts the judge's CLI in a block of its own, made from the session's, in its own folder", async () => {
    const { files, judge } = judgedFiles();
    const s = judgedSession(files, judge);
    await s.create().run('p');
    expect(s.clis.map((cli) => cli?.dir)).toEqual([judge]);
    s.started.length = 0;
    s.clis[0]?.spawn({ command: CLI, args: CLI_ARGS, env: { CLAUDE_CONFIG_DIR: judge }, signal: new AbortController().signal });
    const block = toollessBlock({ files: { ...files, judge } as ClaudeFiles, projectDir: process.cwd() }, judge);
    expect(s.started.map((o) => [o.command, o.args, o.env.CLAUDE_CODE_TMPDIR])).toEqual([['/usr/bin/sandbox-exec', [...claudeFilesBlockArgs(block), CLI, ...CLI_ARGS], judge]]);
  });

  it("is refused when only the block of the judge's CLI cannot start, when the session is created", () => {
    const { files, judge } = judgedFiles();
    const s = judgedSession(files, judge);
    expect(s.create).not.toThrow();
    fake.notFor = judge;
    expect(s.create).toThrow(/^macOS could not start the block/);
    expect([s.started, s.clis]).toEqual([[], []]);
  });

  it('is refused where macOS cannot start it, and with a bad temporary folder', () => {
    const { create } = session({ claudeFiles: madeUpFiles(), claudeFilesBlock: true });
    fake.starts = false;
    expect(create).toThrow(/^macOS could not start the block/);
    expect(create).toThrow(ClaudeFilesBlockRefused);
    fake.starts = true;
    writeFileSync(join(fake.tmp, NAME), '');
    expect(create).toThrow(MUST);
  });

  it('is refused off macOS with an error of its own, never left off without a word', () => {
    const { create } = session({ claudeFiles: madeUpFiles(), claudeFilesBlock: true });
    const restore = setPlatform('linux');
    try {
      expect(create).toThrow('macOS only (this is linux)');
      expect(create).toThrow(ClaudeFilesBlockRefused);
    } finally {
      restore();
    }
  });

  it('is refused by default: the child would use ~/.claude itself', () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', '');
    expect(session({ claudeFilesBlock: true }).create).toThrow(/^the CLI's config folder \/.*\/\.claude lies in, or holds, files it must not reach; name another folder in CLAUDE_CONFIG_DIR$/);
  });

  it.each(['true', 1, null])('refuses a value that is not a boolean (%j), which would leave the block off', (value) => {
    const s = session({ claudeFiles: madeUpFiles(), claudeFilesBlock: value as unknown as boolean });
    expect(s.create).toThrow(TypeError);
  });
});
