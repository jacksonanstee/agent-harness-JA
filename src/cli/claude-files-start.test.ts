import type * as ChildProcess from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { setPlatform } from '../../test/platform.js';
import { fakeSpawnChild, promptHookFirst } from '../../test/prompt-hook.js';
import { main, parseArgs } from '../cli.js';
import type * as ChildEnv from '../internal/child-env.js';
import { claudeFilesBlockArgs } from '../security/claude-files-block.js';
import { type ClaudeFiles, SELF_PROTECTION_REASON } from '../security/index.js';
import { toollessBlock } from '../session/blocked-spawn.js';
import { spawnChildProcess } from '../session/child-process.js';
import type * as SessionModule from '../session/index.js';
import type { QueryFn, QueryOptions, SdkHookCallback, SdkMessage, SdkSpawnOptions, SessionConfig } from '../session/index.js';
import { BLOCK_LINE, claudeFilesStart, FOLDER_REPLACED_LINE, LINKS_CUT_LINE, OS_SANDBOX_FILES_LINE, toolsOnlyLine } from './claude-files-start.js';
import type { ClaudeFilesStart, ClaudeFilesStartInput } from './claude-files-start.js';
import { apiKeyMissingMessage, HELP, USAGE } from './shared.js';

// ADR-0051: what `run` and `eval` decide about the user's Claude files before the SDK is loaded, and what they pass on.

const seen = vi.hoisted(() => ({ blockStarts: true, judgeBlockStarts: true, blockChecks: 0, folderReads: [] as (string | undefined)[], sessions: [] as SessionConfig[] }));

// The block's own start check asks for each closed folder from inside the block. CI has no macOS, so this answers for it: what
// macOS says when the block holds, or that no sandbox could start. The real one runs in claude-files-block.mac.test.ts.
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof ChildProcess>();
  const spawnSync = (file: string, args: string[], ...rest: unknown[]): unknown => {
    if (file !== '/usr/bin/sandbox-exec') return (real.spawnSync as (...a: unknown[]) => unknown)(file, args, ...rest);
    if (!args.includes('/bin/ls')) return { status: 0 }; // the start check of --os-sandbox
    seen.blockChecks += 1;
    const said = args.slice(args.indexOf('/bin/ls') + 2).map((dir) => `ls: ${dir}: ${existsSync(dir) ? 'Operation not permitted' : 'No such file or directory'}\n`);
    const starts = seen.blockStarts && (seen.judgeBlockStarts || !args.some((arg) => /^OWN=.*\/judge-config-/u.test(arg)));
    return { status: 1, stdout: '', stderr: starts ? said.join('') : 'sandbox-exec: sandbox_apply: Operation not permitted\n' };
  };
  return { ...real, spawnSync };
});
vi.mock('../internal/child-env.js', async (original) => {
  const real = await original<typeof ChildEnv>();
  const childConfigDir: typeof real.childConfigDir = (...args) => {
    const dir = real.childConfigDir(...args);
    seen.folderReads.push(dir);
    return dir;
  };
  return { ...real, childConfigDir };
});
vi.mock('../session/index.js', async (original) => {
  const real = await original<typeof SessionModule>();
  const createSession: typeof real.createSession = (deps, config) => {
    seen.sessions.push(config ?? {});
    return real.createSession(deps, config);
  };
  return { ...real, createSession };
});

const NO_BLOCK = 'macOS could not start the block around the CLI (the harness may already be running inside a sandbox); use --no-claude-files-block to run without the block';

interface World {
  root: string;
  home: string;
  project: string;
  /** The child's folder when the user named none. */
  standard: string;
}
const tmp: string[] = [];
let restorePlatform = (): void => undefined;
afterEach(() => {
  restorePlatform();
  restorePlatform = () => undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Object.assign(seen, { blockStarts: true, judgeBlockStarts: true, blockChecks: 0, folderReads: [], sessions: [] });
  for (const dir of tmp.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function world(): World {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cli-claude-files-')));
  tmp.push(root);
  const [home, project] = [join(root, 'home'), join(root, 'project')];
  for (const dir of [home, project]) mkdirSync(dir);
  return { root, home, project, standard: join(home, '.harness', 'claude-config') };
}

const decide = (w: World, named?: string, over: Partial<ClaudeFilesStartInput> = {}): string | ClaudeFilesStart =>
  claudeFilesStart({ env: { CLAUDE_CONFIG_DIR: named }, home: w.home, projectDir: w.project, settingSources: [], osSandbox: false, wantBlock: true, secondCli: false, platform: 'linux', ...over });
function started(answer: string | ClaudeFilesStart): ClaudeFilesStart {
  if (typeof answer === 'string') throw new Error(`refused: ${answer}`);
  return answer;
}

it('the start lines are these words: the docs quote them', () => {
  expect([BLOCK_LINE, OS_SANDBOX_FILES_LINE, toolsOnlyLine('REASON'), FOLDER_REPLACED_LINE, LINKS_CUT_LINE]).toEqual([
    "[harness] Claude files: closed to the agent's tools and to every program it starts (macOS)",
    "[harness] Claude files: closed to the agent's tools and, by --os-sandbox, to its shell commands",
    "[harness] Claude files: closed to the agent's tools; a script it runs can still reach them (REASON)",
    '[harness] CLAUDE_CONFIG_DIR: the agent gets ~/.harness/claude-config; the folder you named is closed to it',
    '[harness] Claude files: too many files or links in them to follow every link; a place that one leads to may be open',
  ]);
});

it('a start says so where the links in the closed folders were too many to follow', () => {
  const lines = [199, 201].map((links) => {
    const w = world();
    mkdirSync(join(w.home, '.claude'));
    for (let n = 0; n < links; n += 1) symlinkSync(join(w.root, `place-${n}`), join(w.home, '.claude', String(n)));
    return started(decide(w)).lines;
  });
  expect(lines).toEqual([[toolsOnlyLine('no block on linux')], [toolsOnlyLine('no block on linux'), LINKS_CUT_LINE]]);
});

describe('the config folder the child is handed', () => {
  it.each([undefined, ''])('is ~/.harness/claude-config when the variable is %j, made for the user alone', (named) => {
    const w = world();
    const start = started(decide(w, named));
    expect(start).toMatchObject({ childConfigDir: w.standard, files: { own: w.standard } });
    expect(start.lines).toEqual([toolsOnlyLine('no block on linux')]);
    expect([w.standard, join(w.home, '.harness')].map((dir) => statSync(dir).mode & 0o777)).toEqual([0o700, 0o700]);
  });

  it.each<[string, (w: World) => string, string]>([
    ['as written', (w) => join(w.home, '.harness', 'mine'), 'mine'],
    ['further down', (w) => join(w.home, '.harness', 'a', 'b'), 'a/b'],
    ['with a slash at its end', (w) => `${join(w.home, '.harness', 'mine')}/`, 'mine'],
    ['written from the working folder', () => '../home/.harness/mine', 'mine'],
  ])('is the one the user named inside ~/.harness: %s', (_how, named, leaf) => {
    const w = world();
    const own = join(w.home, '.harness', leaf);
    const start = started(decide(w, named(w)));
    expect(start).toMatchObject({ childConfigDir: own, files: { own } });
    expect(start.files.folders).not.toContain(own);
    expect(start.lines).toEqual([toolsOnlyLine('no block on linux')]);
    expect(existsSync(own)).toBe(true);
  });

  it.each<[string, (w: World) => string]>([
    ['elsewhere', (w) => join(w.root, 'cfg')],
    ['~/.claude', (w) => join(w.home, '.claude')],
    ['~/.harness itself', (w) => join(w.home, '.harness')],
    ['a neighbour whose name starts the same', (w) => join(w.home, '.harness-old', 'cfg')],
    ['a `~` nobody expands', () => '~/.harness/mine'],
    ['a way out of ~/.harness', (w) => `${w.home}/.harness/../cfg`],
    ['a link elsewhere that leads into it', (w) => {
      mkdirSync(join(w.home, '.harness', 'mine'), { recursive: true });
      symlinkSync(join(w.home, '.harness', 'mine'), join(w.root, 'cfg'));
      return join(w.root, 'cfg');
    }],
    ['a link in ~/.harness that leads out of it', (w) => {
      mkdirSync(join(w.home, '.harness'));
      symlinkSync(join(w.root, 'cfg'), join(w.home, '.harness', 'link'));
      return join(w.home, '.harness', 'link');
    }],
  ])('is not the one the user named: %s; that folder is closed, and a line says so', (_what, name) => {
    const w = world();
    const named = name(w);
    const start = started(decide(w, named));
    expect(start).toMatchObject({ childConfigDir: w.standard, files: { own: w.standard } });
    expect(start.files.folders).toContain(resolve(w.project, named));
    expect(start.lines).toEqual([FOLDER_REPLACED_LINE, toolsOnlyLine('no block on linux')]);
  });

  it('is refused when ~/.harness/claude-config is a link out of ~/.harness', () => {
    const w = world();
    for (const dir of ['.harness', '.claude']) mkdirSync(join(w.home, dir));
    symlinkSync(join(w.home, '.claude'), w.standard);
    expect(decide(w)).toBe(`${w.standard} leads out of ~/.harness; remove that link, so that the agent gets a config folder of its own`);
  });

  it('is refused when it cannot be made, and when the home folder is no absolute path', () => {
    const w = world();
    mkdirSync(join(w.home, '.harness'));
    writeFileSync(w.standard, 'a file');
    expect(decide(w)).toContain(w.standard);
    expect(decide(w, undefined, { home: 'home' })).toBe("the user's folder must be an absolute path to protect the Claude files in it");
  });

  it('stays as the user set it when sdk.settingSources holds "user", and nothing is made', () => {
    const w = world();
    const over = { settingSources: ['project', 'user'], platform: 'darwin' } as const;
    expect(decide(w, 'cfg', over)).toMatchObject({ childConfigDir: 'cfg', files: { own: join(w.project, 'cfg') }, lines: [toolsOnlyLine('sdk.settingSources holds "user"')] });
    expect(decide(w, undefined, over)).toMatchObject({ childConfigDir: undefined, files: { own: join(w.home, '.claude') } });
    expect([join(w.project, 'cfg'), join(w.home, '.harness'), join(w.home, '.claude')].filter((dir) => existsSync(dir))).toEqual([]);
  });
});

describe('the working folder', () => {
  it.each<[string, (w: World) => string]>([
    ['is ~/.claude', (w) => join(w.home, '.claude')],
    ['lies in ~/.claude', (w) => join(w.home, '.claude', 'projects', 'x')],
    ["lies in the child's own folder", (w) => join(w.standard, 'projects')],
    ['is a link to a folder in ~/.claude', (w) => {
      mkdirSync(join(w.home, '.claude', 'x'), { recursive: true });
      symlinkSync(join(w.home, '.claude', 'x'), join(w.root, 'link'));
      return join(w.root, 'link');
    }],
    ['is the folder that ~/.claude is a link to', (w) => {
      mkdirSync(join(w.root, 'dotfiles', 'claude'), { recursive: true });
      symlinkSync(join(w.root, 'dotfiles', 'claude'), join(w.home, '.claude'));
      return join(w.root, 'dotfiles', 'claude');
    }],
  ])('is refused when it %s, with words that say what to do', (_where, place) => {
    const w = world();
    const projectDir = place(w);
    mkdirSync(projectDir, { recursive: true });
    // Naming ~/.claude in the variable closes nothing more, so the advice stays the same.
    for (const named of [undefined, join(w.home, '.claude')]) {
      expect(decide(w, named, { projectDir })).toMatch(/^the working folder lies in \S+, which is closed to the agent; start the harness in the folder of your project$/);
    }
  });

  it('is refused when CLAUDE_CONFIG_DIR names it or a folder above it, and the words name the variable', () => {
    const w = world();
    for (const named of [w.project, w.root]) {
      expect(decide(w, named)).toBe(`the working folder lies in ${named}, which is closed to the agent; start the harness in the folder of your project, or unset CLAUDE_CONFIG_DIR`);
    }
  });

  it('may hold a closed folder, and may have a name that starts like one', () => {
    const w = world();
    started(decide(w, join(w.project, 'cfg')));
    started(decide(w, undefined, { projectDir: w.home }));
    started(decide(w, undefined, { projectDir: join(w.home, '.claude-notes') }));
  });
});

describe('the block around the CLI', () => {
  it.each<[string, Partial<ClaudeFilesStartInput>, boolean, string]>([
    ['on macOS', {}, true, BLOCK_LINE],
    ['with --no-claude-files-block', { wantBlock: false }, false, toolsOnlyLine('--no-claude-files-block')],
    ['with the user source', { settingSources: ['user'] }, false, toolsOnlyLine('sdk.settingSources holds "user"')],
    ['on Linux', { platform: 'linux' }, false, toolsOnlyLine('no block on linux')],
    ['on Windows', { platform: 'win32' }, false, toolsOnlyLine('no block on win32')],
    ['with the flag on Linux', { wantBlock: false, platform: 'linux' }, false, toolsOnlyLine('--no-claude-files-block')],
    ['with --os-sandbox, whatever else is set', { osSandbox: true, wantBlock: false, settingSources: ['user'] }, false, OS_SANDBOX_FILES_LINE],
  ])("%s: whether it is on, one line that says so, and a folder for the judge's CLI and a start check for each of the two only when it is", (_when, over, block, line) => {
    const start = started(decide(world(), undefined, { platform: 'darwin', secondCli: true, ...over }));
    expect({ block: start.block, lines: start.lines, checks: seen.blockChecks, judge: start.files.judge !== undefined }).toEqual({ block, lines: [line], checks: block ? 2 : 0, judge: block });
  });

  it("alone, with no CLI beside the agent's, is tried once and comes with no other folder", () => {
    const w = world();
    const start = started(decide(w, undefined, { platform: 'darwin' }));
    expect([start.block, start.files.judge, start.toollessCli, seen.blockChecks]).toEqual([true, undefined, undefined, 1]);
    expect(readdirSync(dirname(w.standard))).toEqual(['claude-config']);
  });

  // The judge's CLI (in `eval`, the adversary's) runs beside the agent's, and a script the agent runs can write the main CLI's folder.
  it("comes with a folder for the judge's CLI: in ~/.harness, empty, for the user alone, closed to the agent, another one at each start", () => {
    const w = world();
    const made = [1, 2].map(() => started(decide(w, undefined, { platform: 'darwin', secondCli: true })).files);
    for (const { judge = '', folders, own } of made) {
      expect(judge).toMatch(/\/judge-config-\w{6}$/u);
      expect(dirname(judge)).toBe(dirname(own));
      expect(folders).toContain(judge);
      expect({ mode: statSync(judge).mode & 0o777, holds: readdirSync(judge) }).toEqual({ mode: 0o700, holds: [] });
    }
    expect(made[0]?.judge).not.toBe(made[1]?.judge);
  });

  it("that cannot hold is a refusal that names the flag, and only the agent's own folder is made", () => {
    seen.blockStarts = false;
    const w = world();
    expect(decide(w, undefined, { platform: 'darwin', secondCli: true })).toBe(NO_BLOCK);
    expect({ checks: seen.blockChecks, made: readdirSync(dirname(w.standard)) }).toEqual({ checks: 1, made: ['claude-config'] });
  });

  // The flag changes nothing here, so the user is not told to give the block up.
  it.each<[string, (w: World) => void, string]>([
    ['a file has its name', (w) => writeFileSync(w.standard, ''), 'EEXIST: file already exists'],
    ['nobody may make one in ~/.harness', (w) => chmodSync(dirname(w.standard), 0o500), 'EACCES: permission denied'],
  ])('a config folder that cannot be made is told in the same words with and without the flag: %s', (_why, prepare, why) => {
    if (why.startsWith('EACCES') && process.getuid?.() === 0) return;
    const w = world();
    mkdirSync(dirname(w.standard));
    prepare(w);
    const said = [true, false].map((wantBlock) => decide(w, undefined, { platform: 'darwin', wantBlock }));
    expect(said).toEqual(Array.from({ length: 2 }, () => `${why}, mkdir '${w.standard}'`));
  });

  it('a config folder that the block would close is told with the way out, which is not the flag', () => {
    const w = world();
    const said = `the CLI's config folder ${w.standard} lies in, or holds, files it must not reach; name another folder in CLAUDE_CONFIG_DIR`;
    expect(decide(w, dirname(w.standard), { platform: 'darwin' })).toBe(said);
    expect(existsSync(dirname(w.standard))).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("names the flag where only the folder for the judge's CLI cannot be made, and needs none without a judge", () => {
    const w = world();
    mkdirSync(w.standard, { recursive: true });
    chmodSync(dirname(w.standard), 0o500);
    const [judged, alone] = [true, false].map((secondCli) => decide(w, undefined, { platform: 'darwin', secondCli }));
    chmodSync(dirname(w.standard), 0o700); // afterEach must be able to
    expect(judged).toMatch(/^EACCES: permission denied, mkdtemp '.*\/judge-config-XXXXXX'; use --no-claude-files-block to run without the block$/u);
    expect(alone).toMatchObject({ block: true });
  });

  it("that cannot hold around the judge's CLI is the same refusal, and the folder made for that CLI goes again", () => {
    seen.judgeBlockStarts = false;
    const w = world();
    expect(decide(w, undefined, { platform: 'darwin', secondCli: true })).toBe(NO_BLOCK);
    expect({ checks: seen.blockChecks, left: judgeFoldersLeft(w) }).toEqual({ checks: 2, left: [] });
  });
});

describe('--no-claude-files-block', () => {
  it('is a boolean flag on run and eval, leaves no key when absent, and is in the usage line of both', () => {
    expect(parseArgs(['run', '--no-claude-files-block', 'hi'])).toMatchObject({ ok: true, value: { prompt: 'hi', noClaudeFilesBlock: true } });
    expect(parseArgs(['eval', '--no-claude-files-block', 'pack'])).toMatchObject({ ok: true, value: { taskDir: 'pack', noClaudeFilesBlock: true } });
    for (const argv of [['run', 'hi'], ['eval']]) {
      const parsed = parseArgs(argv);
      expect(parsed.ok && parsed.value).not.toHaveProperty('noClaudeFilesBlock');
    }
    expect(USAGE.split('\n').filter((line) => line.includes('[--os-sandbox] [--no-claude-files-block]'))).toHaveLength(2);
  });

  it('is told apart from --os-sandbox by the help text, which says what that one leaves open', () => {
    expect(HELP).toMatch(/^ +--os-sandbox .*replaces the block around the whole CLI.*MCP servers and the CLI's own programs are not held/mu);
    expect(HELP).toMatch(/^ +--no-claude-files-block .*without that block/mu);
  });
});

interface Drive {
  named?: string | undefined;
  flags?: string[];
  platform?: NodeJS.Platform;
  /** Files the agent asks to read, asked for when the session is there; `answers` holds what the pre-tool hook said. */
  reads?: () => string[];
  sdkFails?: boolean;
  /** Called when the SDK is loaded: after the start decision, before the first session. */
  atSdkLoad?: () => void;
  /** The CLI says at the start of every session that it left settings out. */
  settingsDropped?: boolean;
  /** False: `eval` without the adversary. */
  challenge?: boolean;
  apiKey?: string;
  /** Called when a child without tools (the judge, the adversary) is asked for, with its options and what the spawn seam was given so far. */
  onToolless?: (options: QueryOptions, starts: SdkSpawnOptions[]) => void;
}
/** The folder that the session's list names for the judge's CLI or the adversary's. */
const judgeFolder = (): string => seen.sessions[0]?.claudeFiles?.judge ?? 'none was made';
/** Every folder of that kind that is still on the disk. */
const judgeFoldersLeft = (w: World): string[] => (readdirSync(w.home, { recursive: true }) as string[]).filter((name) => /judge-config-\w+$/u.test(name));
/** The names of the variables that differ: a failed test must not print the environment. */
const changed = (a: NodeJS.ProcessEnv, b: NodeJS.ProcessEnv): string[] => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((name) => a[name] !== b[name]);

/** Turns the judge on, for `run`: `eval` has none. */
function judging(w: World): World {
  mkdirSync(join(w.home, '.harness'));
  writeFileSync(join(w.home, '.harness', 'settings.json'), JSON.stringify({ judge: { mode: 'always', maxCallsPerRun: 3 } }));
  return w;
}

/** The judge or the adversary: started by the harness beside the agent. */
const isToolless = (options: QueryOptions | undefined): boolean => (options?.tools as string[] | undefined)?.length === 0;

/** One command through `main` over a stand-in SDK. `eval` runs two tasks, and `--challenge` adds the adversary's call for each. */
async function drive(command: 'run' | 'eval', w: World, { named, flags = [], platform = 'darwin', reads = () => [], sdkFails = false, atSdkLoad, settingsDropped = false, challenge = true, apiKey = 'test-not-a-key', onToolless }: Drive = {}) {
  const pack = join(w.root, 'pack');
  mkdirSync(pack, { recursive: true });
  for (const id of ['one', 'two']) {
    writeFileSync(join(pack, `${id}.task.md`), `---\nid: ${id}\ndescriptor:\n  shape: lookup\n  sensitivity: low\n  expected_tokens: 300\nmaxTurns: 3\n---\nSay hi.\n`);
    writeFileSync(join(pack, `${id}.oracle.mjs`), 'export const oracle = () => ({ pass: true });\n');
  }
  vi.stubEnv('ANTHROPIC_API_KEY', apiKey);
  vi.stubEnv('CLAUDE_CONFIG_DIR', named ?? '');
  if (named === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  vi.spyOn(process, 'cwd').mockReturnValue(w.project);
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  let stderr = '';
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => ((stderr += String(chunk)), true));
  restorePlatform = setPlatform(platform);

  const options: QueryOptions[] = [];
  const starts: SdkSpawnOptions[] = [];
  const answers: unknown[] = [];
  const query: QueryFn = (args) => {
    options.push(args.options ?? {});
    const toolless = isToolless(args.options);
    if (toolless) onToolless?.(args.options ?? {}, starts);
    const hooksOf = (event: 'PreToolUse' | 'PostToolUse'): SdkHookCallback[] =>
      toolless ? [] : (args.options?.hooks?.[event] ?? []).flatMap((matcher) => matcher.hooks as unknown as SdkHookCallback[]);
    return (async function* () {
      const context = { signal: new AbortController().signal };
      for (const file_path of reads()) {
        for (const hook of hooksOf('PreToolUse')) answers.push(await hook({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path }, tool_use_id: 'toolu_1' }, 'toolu_1', context));
      }
      for (const hook of hooksOf('PostToolUse')) await hook({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {}, tool_response: 'plain notes', tool_use_id: 'toolu_1' }, 'toolu_1', context);
      yield { type: 'system', subtype: 'init', session_id: 'sdk-1' } as SdkMessage;
      if (settingsDropped) yield { type: 'system', tag: 'settings_not_in_effect', content: 'made-up words' } as unknown as SdkMessage;
      yield { type: 'result', subtype: 'success', result: 'hi', session_id: 'sdk-1', num_turns: 1, total_cost_usd: 0.01 } as SdkMessage;
    })();
  };
  const before = { ...process.env };
  let during = before;
  const importSdk = vi.fn(async () => {
    during = { ...process.env };
    atSdkLoad?.();
    if (sdkFails) throw new Error('no SDK here');
    return { query: promptHookFirst(query) };
  });
  const argv = command === 'run' ? ['run', 'hi', '--db', join(w.root, 'run.db'), ...flags] : ['eval', pack, ...(challenge ? ['--challenge'] : []), ...flags];
  const code = await main(argv, { userDir: w.home, evalOutDir: join(w.root, 'out'), importSdk, spawnChild: (start) => (starts.push(start), fakeSpawnChild(start)) }).catch((error: unknown) => String(error));
  const lines = stderr.split('\n').filter((line) => /^\[harness\] (Claude files|CLAUDE_CONFIG_DIR):/u.test(line));
  return { code, stderr, lines, options, answers, sdkLoads: importSdk.mock.calls.length, changedWhileRunning: changed(before, during), changedAfter: changed(before, process.env) };
}

describe.each([['run', 1], ['eval', 2]] as const)('%s', (command, sessions) => {
  it.each<[string, (w: World) => string | undefined, (w: World) => string]>([
    ['the user named none', () => undefined, (w) => w.standard],
    ['the user named one inside ~/.harness', (w) => join(w.home, '.harness', 'mine'), (w) => join(w.home, '.harness', 'mine')],
    ['the user named another', (w) => join(w.root, 'cfg'), (w) => w.standard],
  ])("every child in the block, every reader of its folder, the hook and the list have one and the same path; the adversary's is another, closed one: %s", async (_case, name, expected) => {
    const w = judging(world());
    const [named, own] = [name(w), expected(w)];
    const r = await drive(command, w, { named, reads: () => [join(own, 'x'), join(w.home, '.claude', 'x'), join(named ?? own, 'x'), join(judgeFolder(), 'x'), join(w.project, 'x')] });
    expect(r.code, r.stderr).toBe(0);
    // The first read is the start decision's, of what the user set.
    const [first, ...later] = seen.folderReads;
    expect(first).toBe(named);
    expect(later.length).toBeGreaterThan(2);
    expect(r.options).toHaveLength(2 * sessions);
    expect(seen.sessions).toHaveLength(sessions);
    const configDirs = (toolless: boolean): unknown[] => r.options.filter((o) => isToolless(o) === toolless).map((o) => o.env?.CLAUDE_CONFIG_DIR);
    const paths = [...later, ...configDirs(false), ...seen.sessions.map((config) => config.claudeFiles?.own)];
    expect(new Set(paths)).toEqual(new Set([own]));
    expect(configDirs(true)).toEqual(Array.from({ length: sessions }, () => judgeFolder()));
    expect(seen.sessions.map((config) => config.claudeFiles?.folders.includes(judgeFolder()))).toEqual(Array.from({ length: sessions }, () => true));
    if (named !== undefined && named !== own) expect(seen.sessions[0]?.claudeFiles?.folders).toContain(named);
    const refused = r.answers.map((answer) => JSON.stringify(answer).includes(JSON.stringify(SELF_PROTECTION_REASON)));
    expect(refused).toEqual(Array.from({ length: sessions }, () => [true, true, true, true, false]).flat());
  });

  it("with the block, the judge's or the adversary's CLI has a folder of its own to work in, empty and for the user alone at the first call and gone after the command", async () => {
    const w = judging(world());
    const got: unknown[] = [];
    const r = await drive(command, w, {
      onToolless: ({ env, cwd = '' }) => void got.push({ cwd, config: env?.CLAUDE_CONFIG_DIR, mode: statSync(cwd).mode & 0o777, holds: readdirSync(cwd) }),
    });
    expect(r.code, r.stderr).toBe(0);
    expect(got).toEqual(Array.from({ length: sessions }, () => ({ cwd: judgeFolder(), config: judgeFolder(), mode: 0o700, holds: [] })));
    expect(judgeFoldersLeft(w)).toEqual([]);
    expect(existsSync(w.standard)).toBe(true);
  });

  it('and the folder goes when the process ends in the middle of a call; no listener stays behind', async () => {
    const w = judging(world());
    const listeners = (): unknown[][] => ['exit', 'SIGINT', 'SIGTERM', 'SIGHUP'].map((end) => process.listeners(end as 'exit'));
    const before = listeners();
    const left: boolean[] = [];
    const r = await drive(command, w, {
      onToolless: ({ cwd = '' }) => {
        for (const listener of process.listeners('exit')) if (before[0]?.includes(listener) === false) listener(0);
        left.push(existsSync(cwd));
      },
    });
    expect({ code: r.code, left }).toEqual({ code: 0, left: Array.from({ length: sessions }, () => false) });
    expect(listeners()).toEqual(before);
  });

  it('without a judge and without --challenge there is no such folder, and no block is tried for one', async () => {
    seen.judgeBlockStarts = false;
    const r = await drive(command, world(), { challenge: false });
    expect(r.code, r.stderr).toBe(0);
    expect(seen.sessions.map((config) => config.claudeFiles?.judge)).toEqual(Array.from({ length: sessions }, () => undefined));
  });

  it('ends with exit 2, and with no scorecard, when the block no longer holds where a session starts', async () => {
    const w = world();
    const r = await drive(command, w, { atSdkLoad: () => void (seen.blockStarts = false) });
    expect({ code: r.code, asked: r.options.length }).toEqual({ code: 2, asked: 0 });
    expect(r.stderr).toContain(`\n${command === 'run' ? 'refusing to run' : 'eval stopped'}: macOS could not start the block around the CLI (`);
    expect(existsSync(join(w.root, 'out'))).toBe(false);
  });

  it('ends with exit 2, and with no scorecard, at the first session whose CLI left settings out', async () => {
    const w = world();
    const r = await drive(command, w, { settingsDropped: true });
    expect({ code: r.code, asked: r.options.length }).toEqual({ code: 2, asked: 1 });
    expect(r.stderr).toContain(`\n${command} stopped: settings not in effect: `);
    expect(existsSync(join(w.root, 'out'))).toBe(false);
  });

  it('and is started in a block that closes the folder the agent can write, with only the system\'s folders on PATH', async () => {
    const w = judging(world());
    const got: (SdkSpawnOptions | undefined)[] = [];
    const r = await drive(command, w, {
      onToolless: ({ env = {}, cwd, spawnClaudeCodeProcess }, starts) => {
        spawnClaudeCodeProcess?.({ command: 'the CLI', args: ['--an-argument'], cwd, env, signal: new AbortController().signal });
        got.push(starts.pop());
      },
    });
    expect(r.code, r.stderr).toBe(0);
    const block = toollessBlock({ files: seen.sessions[0]?.claudeFiles as ClaudeFiles, projectDir: w.project }, judgeFolder());
    expect(block.files.folders).toContain(w.standard);
    const started = {
      command: '/usr/bin/sandbox-exec',
      args: [...claudeFilesBlockArgs(block), 'the CLI', '--an-argument'],
      cwd: judgeFolder(),
      env: expect.objectContaining({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin', CLAUDE_CODE_TMPDIR: judgeFolder() }) as unknown,
    };
    expect(got).toEqual(Array.from({ length: sessions }, () => expect.objectContaining(started) as unknown));
  });

  it.each<[string, Drive]>([
    ['with --no-claude-files-block', { flags: ['--no-claude-files-block'] }],
    ['with --os-sandbox', { flags: ['--os-sandbox'] }],
    ['on Linux', { platform: 'linux' }],
  ])("%s, the judge's or the adversary's CLI is started as before the block: the agent's config folder, the working folder and the PATH of the command, no block", async (_when, how) => {
    const w = judging(world());
    vi.stubEnv('PATH', `${join(w.project, 'node_modules', '.bin')}:/usr/bin:/bin`);
    const got: unknown[] = [];
    const r = await drive(command, w, {
      ...how,
      onToolless: ({ env, cwd, spawnClaudeCodeProcess: spawn }) => void got.push({ config: env?.CLAUDE_CONFIG_DIR, path: env?.PATH, tmp: env?.CLAUDE_CODE_TMPDIR, cwd, spawn }),
    });
    expect(r.code, r.stderr).toBe(0);
    expect(got).toEqual(Array.from({ length: sessions }, () => ({ config: w.standard, path: process.env.PATH, tmp: undefined, cwd: undefined, spawn: spawnChildProcess })));
    expect(judgeFoldersLeft(w)).toEqual([]);
  });

  // An empty folder holds no login, and one stored for the shared folder does not count for it: each call would fail.
  it("a login for the judge's or the adversary's CLI can only come from the environment: without one, one message and exit 2 before anything is made", async () => {
    const w = world();
    const r = await drive(command, w, { apiKey: '' });
    expect({ code: r.code, sdkLoads: r.sdkLoads, stderr: r.stderr }).toEqual({ code: 2, sdkLoads: 0, stderr: apiKeyMissingMessage(command === 'eval' ? 'required for eval' : undefined) });
    expect(existsSync(join(w.home, '.harness'))).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("says so when the judge's folder cannot be removed, and ends as it would have", async () => {
    const w = judging(world());
    // A folder nobody may write keeps what it holds.
    const lock = (): void => {
      mkdirSync(join(judgeFolder(), 'kept'));
      writeFileSync(join(judgeFolder(), 'kept', 'file'), '');
      chmodSync(join(judgeFolder(), 'kept'), 0o500);
    };
    let locked = false;
    const reads = (): string[] => (locked || lock(), (locked = true), []);
    const r = await drive(command, w, { reads });
    chmodSync(join(judgeFolder(), 'kept'), 0o700); // afterEach must be able to
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toContain(`[harness] could not remove ${judgeFolder()}: `);
  });

  it.each<[string, Drive, boolean, string]>([
    ['on macOS', {}, true, BLOCK_LINE],
    ['with --no-claude-files-block', { flags: ['--no-claude-files-block'] }, false, toolsOnlyLine('--no-claude-files-block')],
    ['with --os-sandbox', { flags: ['--os-sandbox'] }, false, OS_SANDBOX_FILES_LINE],
    ['on Linux', { platform: 'linux' }, false, toolsOnlyLine('no block on linux')],
  ])('%s: each session is told whether to use the block, and one line per command says so', async (_when, how, block, line) => {
    const r = await drive(command, world(), how);
    expect(r.code, r.stderr).toBe(0);
    expect(r.lines).toEqual([line]);
    expect(seen.sessions.map((config) => config.claudeFilesBlock)).toEqual(Array.from({ length: sessions }, () => block));
    if (!block) expect(seen.blockChecks).toBe(0);
  });

  it('with the user source: no block, and the variable reaches the child as the user set it', async () => {
    const w = world();
    mkdirSync(join(w.home, '.harness'));
    writeFileSync(join(w.home, '.harness', 'settings.json'), JSON.stringify({ sdk: { settingSources: ['user'] } }));
    const named = join(w.root, 'cfg');
    const r = await drive(command, w, { named });
    expect(r.code, r.stderr).toBe(0);
    expect(r.lines).toEqual([toolsOnlyLine('sdk.settingSources holds "user"')]);
    expect(seen.sessions[0]).toMatchObject({ claudeFilesBlock: false, claudeFiles: { own: named } });
    expect(new Set(r.options.map((o) => o.env?.CLAUDE_CONFIG_DIR))).toEqual(new Set([named]));
  });

  it('says that the folder the user named was replaced', async () => {
    const w = world();
    const r = await drive(command, w, { named: join(w.root, 'cfg') });
    expect(r.lines).toEqual([FOLDER_REPLACED_LINE, BLOCK_LINE]);
  });

  it('refuses a working folder in ~/.claude: exit 2 before the SDK is loaded, and no start line', async () => {
    const w = world();
    const project = join(w.home, '.claude', 'plugins');
    mkdirSync(project, { recursive: true });
    const r = await drive(command, { ...w, project });
    expect({ code: r.code, sdkLoads: r.sdkLoads, stderr: r.stderr }).toEqual({
      code: 2,
      sdkLoads: 0,
      stderr: `refusing to run: the working folder lies in ${join(w.home, '.claude')}, which is closed to the agent; start the harness in the folder of your project\n`,
    });
  });

  it.each<[string, 'blockStarts' | 'judgeBlockStarts']>([
    ["the agent's CLI", 'blockStarts'],
    ["the judge's or the adversary's CLI alone", 'judgeBlockStarts'],
  ])('refuses a block that cannot hold around %s: exit 2 before the SDK is loaded; the flag it names lets the command start', async (_whose, starts) => {
    seen[starts] = false;
    const w = judging(world());
    const r = await drive(command, w);
    expect({ code: r.code, sdkLoads: r.sdkLoads, stderr: r.stderr }).toEqual({ code: 2, sdkLoads: 0, stderr: `refusing to run: ${NO_BLOCK}\n` });
    expect(judgeFoldersLeft(w)).toEqual([]);
    expect((await drive(command, w, { flags: ['--no-claude-files-block'] })).code).toBe(0);
  });

  it("scans the child's own folder before it starts, and not the one that was replaced", async () => {
    const settings = JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' } });
    const w = world();
    const named = join(w.root, 'cfg');
    mkdirSync(named);
    writeFileSync(join(named, '.config.json'), settings);
    expect((await drive(command, w, { named })).code).toBe(0);
    writeFileSync(join(w.standard, '.config.json'), settings);
    const r = await drive(command, w, { named });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(join(w.standard, '.config.json'));
  });

  it('changes one variable of the environment, and only while it runs', async () => {
    vi.stubEnv('CLAUDE_CODE_TMPDIR', '/tmp/of-the-user');
    const w = world();
    for (const named of [undefined, '', join(w.root, 'cfg')]) {
      const r = await drive(command, w, { named });
      expect(r).toMatchObject({ code: 0, changedWhileRunning: ['CLAUDE_CONFIG_DIR'], changedAfter: [] });
    }
  });

  it.each<[string, (w: World) => Drive, number | string]>([
    ['the start decision refuses', () => ((seen.blockStarts = false), {}), 2],
    ['a later check refuses', (w) => {
      mkdirSync(w.standard, { recursive: true });
      writeFileSync(join(w.standard, '.config.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' } }));
      return {};
    }, 2],
    ['it throws', () => ({ sdkFails: true }), 'Error: no SDK here'],
  ])('leaves the environment as it was, and no folder for the judge, when %s', async (_end, prepare, code) => {
    const w = judging(world());
    const how = prepare(w);
    for (const named of [undefined, '', join(w.root, 'cfg')]) {
      const r = await drive(command, w, { ...how, named });
      expect(r, r.stderr).toMatchObject({ code, changedAfter: [] });
      expect(judgeFoldersLeft(w)).toEqual([]);
    }
  });
});

describe.each([['eval review-catch', []], ['redteam', ['--out']]] as const)('%s, which runs no agent in the project', (command, outFlag) => {
  it('takes no --no-claude-files-block', () => {
    expect(parseArgs([...command.split(' '), '--no-claude-files-block'])).toMatchObject({ ok: false });
  });

  it('keeps the folder the user named, prints no start line and starts no block', async () => {
    const w = world();
    const named = join(w.root, 'cfg');
    vi.stubEnv('CLAUDE_CONFIG_DIR', named);
    restorePlatform = setPlatform('darwin');
    seen.blockStarts = false; // would refuse `run` and `eval`
    const during: (string | undefined)[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(() => (during.push(process.env.CLAUDE_CONFIG_DIR), true));
    let stderr = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => ((stderr += String(chunk)), true));
    const out = join(w.root, 'out');
    expect(await main([...command.split(' '), ...outFlag.flatMap((flag) => [flag, out])], { userDir: w.home, evalOutDir: out }), stderr).toBe(0);
    expect(new Set(during)).toEqual(new Set([named]));
    expect(stderr).not.toMatch(/Claude files|CLAUDE_CONFIG_DIR/u);
    expect({ checks: seen.blockChecks, made: existsSync(join(w.home, '.harness')) }).toEqual({ checks: 0, made: false });
  }, 60_000);
});
