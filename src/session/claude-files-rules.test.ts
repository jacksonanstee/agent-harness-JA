import { homedir } from 'node:os';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createHookRuntime } from '../hooks/index.js';
import { buildChildSettings } from '../internal/child-env.js';
import { createMemoryStore, openMemoryDatabase } from '../memory/index.js';
import { route } from '../router/index.js';
import { type ClaudeFiles, claudeFilesDenyRules } from '../security/index.js';
import { createLiveSession as createSession } from '../../test/prompt-hook.js';
import type { QueryFn, QueryOptions, SdkMessage, SessionConfig, SessionDeps } from './types.js';

// ADR-0051: the primary child is told to keep its own tools out of the user's Claude files, on every platform. That the
// installed CLI accepts these rules is checked in settings-types.sdk-parity.test.ts.

afterEach(() => {
  vi.unstubAllEnvs();
});

const MADE_UP: ClaudeFiles = { home: '/h/someone', folders: ['/h/someone/.claude'], own: '/h/someone/.harness/claude-config' };

function session(config: Partial<SessionConfig>) {
  const options: QueryOptions[] = [];
  const query: QueryFn = (args) => {
    if (args.options !== undefined) options.push(args.options);
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'sdk-1' } as SdkMessage;
      yield { type: 'result', subtype: 'success', result: 'ok', session_id: 'sdk-1', num_turns: 1, total_cost_usd: 0 } as SdkMessage;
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
  };
  return { create: () => createSession(deps, { skillsDir: null, ...config }), rules: () => options.map((o) => o.settings?.permissions?.deny ?? []), options };
}

describe("the CLI's deny rules for the user's Claude files", () => {
  it("closes the user's files and the folder the child is handed, by default", async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/elsewhere/child-config');
    const s = session({});
    await s.create().run('p');
    const [rules] = s.rules();
    for (const path of [`${homedir()}/.claude/**`, `${homedir()}/.claude.json*`, `${homedir()}/.claude-*.json*`, `${homedir()}/Library/Keychains/**`, '/elsewhere/child-config/**']) {
      expect(rules).toEqual(expect.arrayContaining([`Read(/${path})`, `Edit(/${path})`]));
    }
  });

  it('keeps the forced variables beside them', async () => {
    const s = session({ claudeFiles: MADE_UP });
    await s.create().run('p');
    expect(s.options.map((o) => o.settings)).toEqual([buildChildSettings(claudeFilesDenyRules(MADE_UP))]);
    expect(Object.keys(s.options[0]?.settings?.env ?? {}).length).toBeGreaterThan(0);
  });

  it('reads the environment anew for each run', async () => {
    const s = session({});
    const created = s.create();
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/first');
    await created.run('p');
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/second');
    await created.run('p');
    expect(s.rules().map((rules) => ['Read(//first/**)', 'Read(//second/**)'].filter((rule) => rules.includes(rule)))).toEqual([['Read(//first/**)'], ['Read(//second/**)']]);
  });

  it("takes the caller's list as it was when the session was created, each path written the plain way", async () => {
    const folders = ['/h/someone/x/../.claude/'];
    const s = session({ claudeFiles: { ...MADE_UP, folders } });
    const created = s.create();
    folders.pop();
    await created.run('p');
    // A rule with `..` in it, or with two slashes before the stars, is accepted by the CLI and protects nothing.
    expect(s.rules()).toEqual([claudeFilesDenyRules(MADE_UP)]);
  });

  it.each<[string, unknown]>([
    ['is null', null],
    ['is a string', '/h/someone'],
    ['has no home', { folders: [], own: '/o' }],
    ['has a relative home', { ...MADE_UP, home: 'h' }],
    ['has a relative own', { ...MADE_UP, own: './own' }],
    ['has an unexpanded own', { ...MADE_UP, own: '~/.claude' }],
    ['has one folder as a string', { ...MADE_UP, folders: '/h/someone/.claude' }],
    ['has a folder that is no string', { ...MADE_UP, folders: ['/h/someone/.claude', 7] }],
    ['has an empty folder', { ...MADE_UP, folders: [''] }],
    ['has a folder for the judge that is not one of the closed ones', { ...MADE_UP, judge: '/h/someone/.harness/judge-config' }],
    ["has the child's own folder for the judge", { ...MADE_UP, judge: MADE_UP.own }],
    ['has a folder for the judge that is no string', { ...MADE_UP, judge: 7 }],
    ["names the judge's folder from the working folder", { ...MADE_UP, folders: [`${process.cwd()}/.claude`], judge: '.claude' }],
  ])('is refused when the session is created if claudeFiles %s', (_name, claudeFiles) => {
    expect(session({ claudeFiles: claudeFiles as ClaudeFiles }).create).toThrow(/SessionConfig\.claudeFiles/);
  });
});
