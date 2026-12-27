import type * as ChildProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createHookRuntime } from '../hooks/index.js';
import { createMemoryStore, openMemoryDatabase } from '../memory/index.js';
import { route } from '../router/index.js';
import { operatorClaudeFiles, pathNames } from '../security/claude-files.js';
import { createLiveSession as createSession } from '../../test/prompt-hook.js';
import { setPlatform } from '../../test/platform.js';
import { buildOsSandbox } from './os-sandbox.js';
import { defaultSettingsEnvScan, settingsEnvScanFor } from './settings-env-gate.js';
import type { QueryFn, QueryOptions, SdkMessage, SessionDeps } from './types.js';

// Issue #271: the vendor's operating-system sandbox around the CLI's Bash calls, opt-in and macOS only.

// CI has no macOS, so no test here starts a real sandbox: `starts` stands in for that check, which
// src/internal/os-sandbox.test.ts covers.
const starts = vi.hoisted(() => ({ ok: true }));
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof ChildProcess>();
  const spawnSync = (file: string, ...rest: unknown[]): unknown =>
    file === '/usr/bin/sandbox-exec' ? { status: starts.ok ? 0 : 71 } : (real.spawnSync as (...a: unknown[]) => unknown)(file, ...rest);
  return { ...real, spawnSync };
});

const tmp: string[] = [];
afterEach(() => {
  starts.ok = true;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});

function session(home?: string): { deps: SessionDeps; options: QueryOptions[] } {
  const options: QueryOptions[] = [];
  const query: QueryFn = (args) => {
    if (args.options !== undefined) options.push(args.options);
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'sdk-1' } as SdkMessage;
      yield { type: 'result', subtype: 'success', result: 'ok', session_id: 'sdk-1', num_turns: 1, total_cost_usd: 0 } as SdkMessage;
    })();
  };
  return {
    options,
    deps: {
      query,
      hooks: createHookRuntime(),
      memory: createMemoryStore(openMemoryDatabase({ path: ':memory:' })),
      loadSkills: () => ({ skills: [], errors: [], root: '/skills' }),
      route,
      scanAgents: () => ({ admittedNames: new Set<string>(), refusals: [], filesScanned: 0 }),
      scanSettingsEnv: home === undefined ? () => [] : settingsEnvScanFor(home),
    },
  };
}

/** A home whose Claude Code user settings file holds `settings`. */
function homeWith(settings: unknown): string {
  const home = mkdtempSync(join(tmpdir(), 'os-sandbox-'));
  tmp.push(home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', '');
  mkdirSync(join(home, '.claude'));
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify(settings));
  return home;
}

describe('SessionConfig.osSandbox (#271)', () => {
  // Exact on purpose. One wrong type in `sandbox` ends the run, because of `failIfUnavailable`; one in `managedSettings` the
  // CLI drops without a word (both seen, CLI 2.1.357, 25/12/2026), so nothing but this test would show it.
  it('hands the SDK exactly these sandbox settings, with the lists deduplicated', async () => {
    const restore = setPlatform('darwin');
    try {
      const s = session();
      const claudeFiles = { home: '/h', folders: ['/h/.claude', '/elsewhere/claude', '/h/.claude'], own: '/h/.harness/claude-config' };
      await createSession(s.deps, { skillsDir: null, claudeFiles, osSandbox: { denyWrite: ['/h/.harness', '/p/skills', '/h/.harness'] } }).run('p');
      const closed = ['/h/.claude', '/elsewhere/claude', '/h/.harness/claude-config', '/h/.claude.json*', '/h/.claude-*.json*'];
      expect(s.options.map((o) => [o.sandbox, o.managedSettings])).toEqual([
        [
          {
            enabled: true,
            failIfUnavailable: true,
            autoAllowBashIfSandboxed: false,
            allowUnsandboxedCommands: false,
            allowAppleEvents: false,
            filesystem: { disabled: false, denyWrite: ['/h/.harness', '/p/skills'], deny: closed },
            credentials: { preset: 'standard', files: closed.map((path) => ({ path, mode: 'deny' })) },
            network: { strictAllowlist: true },
          },
          { sandbox: { allowManagedExcludedCommandsOnly: true, filesystem: { allowManagedReadPathsOnly: true } } },
        ],
      ]);
    } finally {
      restore();
    }
  });

  it("closes the user's own Claude files when the caller lists none", async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(homedir(), 'child'));
    const restore = setPlatform('darwin');
    try {
      const s = session();
      await createSession(s.deps, { skillsDir: null, osSandbox: { denyWrite: [] } }).run('p');
      const { folders, own } = operatorClaudeFiles({ home: homedir(), cwd: process.cwd(), own: join(homedir(), 'child') });
      expect(s.options[0]?.sandbox?.filesystem.deny).toEqual(expect.arrayContaining([...folders, own, join(homedir(), '.claude.json*')]));
    } finally {
      restore();
    }
  });

  it('closes a linked folder and a linked .claude.json by both names', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'os-sandbox-')));
    tmp.push(base);
    for (const dir of ['home', 'real', 'own']) mkdirSync(join(base, dir));
    symlinkSync(join(base, 'real'), join(base, 'home', '.claude'));
    writeFileSync(join(base, 'real', 'global.json'), '{}');
    symlinkSync(join(base, 'real', 'global.json'), join(base, 'home', '.claude.json'));
    const { sandbox } = buildOsSandbox({ denyWrite: [] }, { home: join(base, 'home'), folders: [join(base, 'home', '.claude')], own: join(base, 'own') });
    expect(sandbox?.filesystem.deny).toEqual([
      ...pathNames(join(base, 'home', '.claude')),
      join(base, 'own'),
      join(base, 'home', '.claude.json*'),
      join(base, 'home', '.claude-*.json*'),
      join(base, 'real', 'global.json'),
    ]);
    expect(pathNames(join(base, 'home', '.claude'))).toEqual([join(base, 'home', '.claude'), join(base, 'real')]);
  });

  it('passes no sandbox key at all when it is absent', async () => {
    const s = session();
    await createSession(s.deps, { skillsDir: null }).run('p');
    expect(s.options).toHaveLength(1);
    expect(s.options[0]).not.toHaveProperty('sandbox');
    expect(s.options[0]).not.toHaveProperty('managedSettings');
  });

  it.each(['linux', 'win32'] as const)('is refused on %s when the session is created', (platform) => {
    const restore = setPlatform(platform);
    try {
      expect(() => createSession(session().deps, { skillsDir: null, osSandbox: { denyWrite: [] } })).toThrow(`macOS only (this is ${platform})`);
    } finally {
      restore();
    }
  });

  it('is refused when macOS cannot start a sandbox', () => {
    const restore = setPlatform('darwin');
    starts.ok = false;
    try {
      expect(() => createSession(session().deps, { skillsDir: null, osSandbox: { denyWrite: [] } })).toThrow('macOS could not start a sandbox here');
    } finally {
      restore();
    }
  });

  it('refuses an inherited settings file with a sandbox key, which could take commands out of the sandbox', async () => {
    const home = homeWith({ sandbox: { excludedCommands: ['node *'] } });
    const restore = setPlatform('darwin');
    try {
      const s = session(home);
      const run = createSession(s.deps, { skillsDir: null, settingSources: ['user'], osSandbox: { denyWrite: [] } }).run('p');
      await expect(run).rejects.toThrow(/settings\.json \(sandbox\)\. A settings file the bundled CLI would load has a sandbox key/);
      expect(s.options).toEqual([]);
    } finally {
      restore();
    }
  });

  it('the default scan refuses it too, for a caller that passes no scan of its own', () => {
    const home = homeWith({ sandbox: { excludedCommands: ['node *'] } });
    vi.stubEnv('HOME', home);
    expect(defaultSettingsEnvScan(['user'], ['sandbox'])).toEqual([{ source: 'user', path: join(home, '.claude', 'settings.json'), reason: 'sandbox' }]);
    expect(defaultSettingsEnvScan(['user'])).toEqual([]);
    // The keys refused in every run stay refused beside the extra one.
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ autoMemoryDirectory: '/elsewhere' }));
    expect(defaultSettingsEnvScan(['user'], ['sandbox']).map((r) => r.reason)).toEqual(['setting']);
  });

  it('passes the same file when the sandbox is not asked for', async () => {
    const s = session(homeWith({ sandbox: { excludedCommands: ['node *'] } }));
    await createSession(s.deps, { skillsDir: null, settingSources: ['user'] }).run('p');
    expect(s.options).toHaveLength(1);
  });
});
