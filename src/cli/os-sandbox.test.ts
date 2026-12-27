import type * as ChildProcess from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { setPlatform } from '../../test/platform.js';
import { fakeSpawnChild, promptHookFirst } from '../../test/prompt-hook.js';
import { main, parseArgs } from '../cli.js';
import type { QueryFn, QueryOptions, SdkMessage } from '../session/index.js';

// Issue #271: `--os-sandbox` on `run` and `eval`, driven through `main` with a fake SDK.

const START = '[harness] os sandbox: on for Bash (macOS); writes limited to the working directory and temp, network off';

// CI has no macOS, so only the last test here starts a real sandbox: `starts` stands in for that check, which
// src/internal/os-sandbox.test.ts covers.
const starts = vi.hoisted(() => ({ ok: true }));
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof ChildProcess>();
  const spawnSync = (file: string, ...rest: unknown[]): unknown =>
    file === '/usr/bin/sandbox-exec' ? { status: starts.ok ? 0 : 71 } : (real.spawnSync as (...a: unknown[]) => unknown)(file, ...rest);
  return { ...real, spawnSync };
});

let restorePlatform = (): void => undefined;
const tmp: string[] = [];
afterEach(() => {
  restorePlatform();
  starts.ok = true;
  restorePlatform = () => undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function drive(command: 'run' | 'eval', opts: { flag: boolean; platform?: NodeJS.Platform; claudeSettings?: unknown }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cli-OS-sandbox-')));
  tmp.push(root);
  const home = join(root, 'home');
  mkdirSync(join(home, '.harness'), { recursive: true });
  if (opts.claudeSettings !== undefined) {
    mkdirSync(join(home, '.claude'));
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify(opts.claudeSettings));
    writeFileSync(join(home, '.harness', 'settings.json'), JSON.stringify({ sdk: { settingSources: ['user'] } }));
  }
  const pack = join(root, 'pack');
  mkdirSync(pack);
  for (const name of ['no-tools-needed.task.md', 'no-tools-needed.oracle.mjs']) {
    copyFileSync(fileURLToPath(new URL(`../../eval/golden/${name}`, import.meta.url)), join(pack, name));
  }
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-not-a-key');
  vi.stubEnv('CLAUDE_CONFIG_DIR', '');
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  let stderr = '';
  vi.spyOn(process.stderr, 'write').mockImplementation((c) => ((stderr += String(c)), true));
  if (opts.platform !== undefined) restorePlatform = setPlatform(opts.platform);

  const options: QueryOptions[] = [];
  const query: QueryFn = (args) => {
    if (args.options !== undefined) options.push(args.options);
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'sdk-1' } as SdkMessage;
      yield { type: 'result', subtype: 'success', result: 'An agent harness runs a model with tools.', session_id: 'sdk-1', num_turns: 1, total_cost_usd: 0.01 } as SdkMessage;
    })();
  };
  const importSdk = vi.fn(async () => ({ query: promptHookFirst(query) }));
  const argv = command === 'run' ? ['run', 'hi', '--db', join(root, 'run.db')] : ['eval', pack];
  const evalOutDir = join(root, 'out');
  const code = await main([...argv, ...(opts.flag ? ['--os-sandbox'] : [])], { userDir: home, evalOutDir, importSdk, spawnChild: fakeSpawnChild });
  return { code, stderr, options, importSdk, root, home, files: readdirSync(root) };
}

describe('--os-sandbox parsing (#271)', () => {
  it('is a boolean flag on run and eval, and leaves no key when absent', () => {
    expect(parseArgs(['run', '--os-sandbox', 'hi'])).toMatchObject({ ok: true, value: { prompt: 'hi', osSandbox: true } });
    expect(parseArgs(['eval', '--os-sandbox', 'pack'])).toMatchObject({ ok: true, value: { taskDir: 'pack', osSandbox: true } });
    for (const argv of [['run', 'hi'], ['eval']]) {
      const parsed = parseArgs(argv);
      expect(parsed.ok && parsed.value).not.toHaveProperty('osSandbox');
    }
  });

  it('is an unknown flag on redteam, which runs no Bash', () => {
    expect(parseArgs(['redteam', '--os-sandbox'])).toMatchObject({ ok: false });
  });
});

describe.each(['run', 'eval'] as const)('%s --os-sandbox (#271)', (command) => {
  it('sandboxes the session, denies writes to the protected roots, and says so at the start', async () => {
    const r = await drive(command, { flag: true, platform: 'darwin' });
    expect(r.code, r.stderr).toBe(0);
    expect(r.options).toHaveLength(1);
    expect(r.options[0]?.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false });
    // The roots are lower-cased on macOS, so the comparison is too.
    const denied = r.options[0]?.sandbox?.filesystem.denyWrite.map((p) => p.toLowerCase()) ?? [];
    const root = r.root.toLowerCase();
    expect(denied).toEqual(expect.arrayContaining([`${root}/home/.claude`, `${root}/home/.harness/claude-config`, `${root}/home/.harness`, `${root}/.harness`, `${root}/home/.claude/settings.json`, `${root}/.claude/settings.json`, `${root}/skills`]));
    expect(r.stderr.split('\n').filter((l) => l === START)).toHaveLength(1);
  });

  it('changes nothing when the flag is absent: no sandbox option, no line, a sandbox key in settings still accepted', async () => {
    const r = await drive(command, { flag: false, platform: 'darwin', claudeSettings: { sandbox: { enabled: true } } });
    expect(r.code, r.stderr).toBe(0);
    expect(r.options).toHaveLength(1);
    expect(r.options[0]).not.toHaveProperty('sandbox');
    expect(r.stderr).not.toContain('os sandbox');
  });

  it.each(['linux', 'win32'] as const)('is refused on %s: exit 2 before the SDK is loaded', async (platform) => {
    const r = await drive(command, { flag: true, platform });
    expect({ code: r.code, sdkLoads: r.importSdk.mock.calls.length, stderr: r.stderr }).toEqual({
      code: 2,
      sdkLoads: 0,
      stderr: `refusing to run: --os-sandbox is supported on macOS only (this is ${platform}); run without it, or in a container\n`,
    });
  });

  it('is refused when macOS cannot start a sandbox: exit 2 before the SDK is loaded', async () => {
    starts.ok = false;
    const r = await drive(command, { flag: true, platform: 'darwin' });
    expect({ code: r.code, sdkLoads: r.importSdk.mock.calls.length }).toEqual({ code: 2, sdkLoads: 0 });
    expect(r.stderr).toMatch(/^refusing to run: --os-sandbox was asked for, but macOS could not start a sandbox here/);
  });

  it('refuses an inherited settings file with a sandbox key: exit 2, no query, no scorecard', async () => {
    const r = await drive(command, { flag: true, platform: 'darwin', claudeSettings: { sandbox: { excludedCommands: ['node *'] } } });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('has a sandbox key');
    expect(r.options).toEqual([]);
    expect(r.files).not.toContain('out');
  });
});

// The CLI gets these paths in lower case on macOS. A sandbox that told letter cases apart would let all of them through.
it.skipIf(process.platform !== 'darwin')('the paths --os-sandbox denies, in lower case, are closed in the real macOS sandbox', async () => {
  const { spawnSync } = await vi.importActual<typeof ChildProcess>('node:child_process');
  const { options, root, home } = await drive('run', { flag: true });
  const denied = options[0]?.sandbox?.filesystem.denyWrite ?? [];
  const closed = join(home, '.harness');
  expect(denied).toContain(closed.toLowerCase());
  expect(denied).not.toContain(closed);
  const rule = `(deny file-write* ${denied.map((path) => `(subpath ${JSON.stringify(path)})`).join('')})`;
  const written = (path: string, profile: string): boolean => {
    spawnSync('/usr/bin/sandbox-exec', ['-p', `(version 1)(allow default)${profile}`, '/usr/bin/touch', path]);
    return existsSync(path);
  };
  expect([written(join(closed, 'a'), ''), written(join(root, 'b'), rule), written(join(closed, 'c'), rule)]).toEqual([true, true, false]);
});
