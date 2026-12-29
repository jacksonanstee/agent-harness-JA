import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { FORCED_CHILD_ENV } from '../internal/child-env.js';
import { isToollessAllowedName } from '../internal/child-env-policy.js';
import { DEFAULT_MAX_BUDGET_USD } from '../internal/limits.js';
import { createMemoryStore } from '../memory/index.js';
import { createLiveSession as createSession, fakeSpawnChild, promptHookFirst } from '../../test/prompt-hook.js';
import type { QueryFn, QueryOptions, SdkHookCallback, SdkMessage, SessionDeps } from '../session/index.js';
import { mergeLayers, operatorClaudeFiles, parsePermissionSettings, SELF_PROTECTION_REASON } from '../security/index.js';
import type { SettingSource } from '../security/index.js';
import { load as loadSkills } from '../skills/index.js';
import { createTelemetryStore, openTelemetryDatabase } from '../telemetry/index.js';
import { exposedTools } from '../internal/tool-targets.js';
import { USAGE } from './shared.js';
import { spawnChildProcess } from '../session/child-process.js';
import type { ClaudeFilesStart } from './claude-files-start.js';
import { buildAdversary, makeEvalSessionFactory, parseEvalArgs } from './eval-command.js';

const RESULT: SdkMessage = {
  type: 'result',
  subtype: 'success',
  result: 'adversary verdict text',
  session_id: 'sdk-adv-1',
  num_turns: 1,
  total_cost_usd: 0.002,
  usage: { input_tokens: 10, output_tokens: 5 },
};

interface FakeQuery {
  query: QueryFn;
  captured: { prompt: string; options?: QueryOptions }[];
}

/** Fake SDK: replays the scripted messages, capturing the options each call
 *  was invoked with (mirrors session.test.ts's fakeQuery pattern). */
function fakeQuery(messages: SdkMessage[]): FakeQuery {
  const captured: { prompt: string; options?: QueryOptions }[] = [];
  const query: QueryFn = (args) => {
    captured.push(args);
    return (async function* () {
      for (const message of messages) yield message;
    })();
  };
  return { query, captured };
}

describe('parseEvalArgs', () => {
  it('defaults taskDir to ./eval/golden and challenge to false', () => {
    const result = parseEvalArgs([]);
    expect(result).toEqual({
      ok: true,
      value: { command: 'eval', taskDir: './eval/golden', challenge: false, maxTasks: 100 },
    });
  });

  it('accepts a positional task directory', () => {
    const result = parseEvalArgs(['./my-tasks']);
    expect(result).toEqual({
      ok: true,
      value: { command: 'eval', taskDir: './my-tasks', challenge: false, maxTasks: 100 },
    });
  });

  it('parses --challenge with default taskDir', () => {
    const result = parseEvalArgs(['--challenge']);
    expect(result).toEqual({
      ok: true,
      value: { command: 'eval', taskDir: './eval/golden', challenge: true, maxTasks: 100 },
    });
  });

  it('parses --challenge before the positional taskDir', () => {
    const result = parseEvalArgs(['--challenge', './my-tasks']);
    expect(result).toEqual({
      ok: true,
      value: { command: 'eval', taskDir: './my-tasks', challenge: true, maxTasks: 100 },
    });
  });

  it('parses --challenge after the positional taskDir', () => {
    const result = parseEvalArgs(['./my-tasks', '--challenge']);
    expect(result).toEqual({
      ok: true,
      value: { command: 'eval', taskDir: './my-tasks', challenge: true, maxTasks: 100 },
    });
  });

  it('rejects unknown flags', () => {
    const result = parseEvalArgs(['--nope', '5']);
    expect(result.ok).toBe(false);
  });

  it.each(['-x', '-'])('rejects the single-dash argument %s as an unknown flag', (arg) => {
    for (const argv of [[arg], ['./my-tasks', arg]]) {
      const result = parseEvalArgs(argv);
      expect(result.ok, argv.join(' ')).toBe(false);
      if (!result.ok) expect(result.error).toContain(`Unknown flag '${arg}'`);
    }
  });

  it('takes a task directory whose name starts with a dash when written as ./-x', () => {
    expect(parseEvalArgs(['./-x'])).toMatchObject({ ok: true, value: { taskDir: './-x' } });
  });

  it('still reads the argument after --max-tasks as its value, dash or not', () => {
    const result = parseEvalArgs(['--max-tasks', '-1']);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('--max-tasks must be a positive integer');
  });

  it('rejects extra positional arguments', () => {
    const result = parseEvalArgs(['a', 'b']);
    expect(result.ok).toBe(false);
  });

  // --max-tasks (issue #95). The default is pinned by LITERAL above (100), not
  // by importing DEFAULT_MAX_TASKS, so a silent change of the default goes red
  // here and has to be made visible in the diff (the #88 idiom).
  it('parses --max-tasks before and after the positional taskDir, and beside --challenge', () => {
    expect(parseEvalArgs(['--max-tasks', '5', './my-tasks'])).toEqual({
      ok: true,
      value: { command: 'eval', taskDir: './my-tasks', challenge: false, maxTasks: 5 },
    });
    expect(parseEvalArgs(['./my-tasks', '--challenge', '--max-tasks', '250'])).toEqual({
      ok: true,
      value: { command: 'eval', taskDir: './my-tasks', challenge: true, maxTasks: 250 },
    });
  });

  it('rejects --max-tasks without a value', () => {
    const result = parseEvalArgs(['--max-tasks']);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/Missing value for --max-tasks/);
  });

  it('rejects a non-positive, non-integer or unsafe --max-tasks', () => {
    // Above 2^53 parseInt silently rewrites the digits (code lens on 472b1eb);
    // a limit the operator never typed is worse than a rejection.
    for (const value of ['0', '-1', 'abc', '4.5', '5abc', '99999999999999999999']) {
      const result = parseEvalArgs(['--max-tasks', value]);
      expect(result.ok, value).toBe(false);
      if (result.ok) continue;
      expect(result.error, value).toMatch(/--max-tasks must be a positive integer/);
    }
  });

  it('pins the --max-tasks rejection message byte for byte and its floor of 1 (#128)', () => {
    for (const bad of ['0', 'abc', '99999999999999999999']) {
      expect(parseEvalArgs(['--max-tasks', bad]), bad).toEqual({
        ok: false,
        error: `--max-tasks must be a positive integer. ${USAGE}`,
      });
    }
    const one = parseEvalArgs(['--max-tasks', '1']);
    expect(one.ok).toBe(true);
    if (one.ok) expect(one.value.maxTasks).toBe(1);
    const top = parseEvalArgs(['--max-tasks', '9007199254740991']);
    expect(top.ok).toBe(true);
    if (top.ok) expect(top.value.maxTasks).toBe(9007199254740991);
  });

  it('takes the last --max-tasks when the flag repeats (last-wins, as every run flag does)', () => {
    const result = parseEvalArgs(['--max-tasks', '5', '--max-tasks', '7']);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.maxTasks).toBe(7);
  });
});

describe('buildAdversary', () => {
  it('extracts { text, costUsd } from the result message', async () => {
    const fake = fakeQuery([RESULT]);
    const adversary = buildAdversary(fake.query, 'claude-adversary-model');

    const outcome = await adversary('challenge this transcript');

    expect(outcome).toEqual({ text: 'adversary verdict text', costUsd: 0.002 });
  });

  it("starts its CLI through the harness's own spawn function (#251)", async () => {
    const fake = fakeQuery([RESULT]);
    await buildAdversary(fake.query, 'claude-adversary-model')('challenge this transcript');
    expect(fake.captured[0]?.options?.spawnClaudeCodeProcess).toBe(spawnChildProcess);
  });

  it('sends its prompt verbatim', async () => {
    const fake = fakeQuery([RESULT]);
    await buildAdversary(fake.query, 'claude-adversary-model')('challenge this transcript');
    expect(fake.captured[0]?.options?.verbatimPrompts).toBe(true);
  });

  it('returns empty text and null cost when no result message is yielded', async () => {
    const fake = fakeQuery([]);
    const adversary = buildAdversary(fake.query, 'claude-adversary-model');

    const outcome = await adversary('challenge this transcript');

    expect(outcome).toEqual({ text: '', costUsd: null });
  });

  it('treats a non-finite total_cost_usd (Infinity) as null, not a real price (differential-review nit N2)', async () => {
    // A hostile/misbehaving SDK result message must not report an infinite
    // cost as if it were priced — it falls into the existing null/unpriced
    // path instead.
    const fake = fakeQuery([{ ...RESULT, total_cost_usd: Infinity }]);
    const adversary = buildAdversary(fake.query, 'claude-adversary-model');

    const outcome = await adversary('challenge this transcript');

    expect(outcome).toEqual({ text: 'adversary verdict text', costUsd: null });
  });

  it('calls query with maxTurns: 1 and the routed model', async () => {
    const fake = fakeQuery([RESULT]);
    const adversary = buildAdversary(fake.query, 'claude-adversary-model');

    await adversary('challenge this transcript');

    expect(fake.captured).toHaveLength(1);
    expect(fake.captured[0]?.prompt).toBe('challenge this transcript');
    expect(fake.captured[0]?.options?.model).toBe('claude-adversary-model');
    expect(fake.captured[0]?.options?.maxTurns).toBe(1);
  });

  it("passes the judge's five isolation keys beside the deny-all hook (#140, ADR-0040 D4)", async () => {
    const fake = fakeQuery([RESULT]);
    await buildAdversary(fake.query, 'claude-adversary-model')('p');
    expect(fake.captured[0]?.options).toMatchObject({
      settingSources: [],
      strictMcpConfig: true,
      tools: [],
      skills: [],
      persistSession: false,
    });
  });

  // #254, #255: the adversary is its own CLI child, so it gets the forced table on both layers too.
  describe('the child environment (#254, #255)', () => {
    // Literals, not the table: these must fail if the table loses a switch.
    const FORCED_NAMES = ['CLAUDE_CODE_DISABLE_BACKGROUND_TASKS', 'CLAUDE_CODE_DISABLE_CRON', 'CLAUDE_CODE_DISABLE_ATTACHMENTS', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY', 'CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS', 'DISABLE_COMPACT'] as const;
    // #251: the same table also holds the CLI's bare mode off.
    const FORCED_ON = { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', CLAUDE_CODE_DISABLE_CRON: '1', CLAUDE_CODE_DISABLE_ATTACHMENTS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1', DISABLE_COMPACT: '1', CLAUDE_CODE_SIMPLE: '0', ENABLE_BETA_TRACING_DETAILED: '0', OTEL_LOG_RAW_API_BODIES: '0' };

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it.each(FORCED_NAMES)('forces %s to "1" in env and in flag settings, over an inherited empty value', async (name) => {
      vi.stubEnv(name, '');
      const fake = fakeQuery([RESULT]);
      await buildAdversary(fake.query, 'claude-adversary-model')('p');
      expect(fake.captured[0]?.options?.env?.[name]).toBe('1');
      expect(fake.captured[0]?.options?.settings).toEqual({ env: FORCED_ON, disableAllHooks: true });
    });

    it.each(['ENABLE_BETA_TRACING_DETAILED', 'OTEL_LOG_RAW_API_BODIES'])('holds %s off in env and in flag settings over an inherited "1"', async (name) => {
      vi.stubEnv(name, '1');
      const fake = fakeQuery([RESULT]);
      await buildAdversary(fake.query, 'claude-adversary-model')('p');
      expect(fake.captured[0]?.options?.env?.[name]).toBe('0');
      expect(fake.captured[0]?.options?.settings).toEqual({ env: FORCED_ON, disableAllHooks: true });
    });

    // #251, #261: a tool-less child inherits an allowlist, not the operator's environment.
    it.each(['1', 'TRUE', 'on'])('holds bare mode off in env and in flag settings over an inherited %j', async (inherited) => {
      vi.stubEnv('CLAUDE_CODE_SIMPLE', inherited);
      const fake = fakeQuery([RESULT]);
      const call = buildAdversary(fake.query, 'claude-adversary-model');
      await call('p');
      expect(fake.captured[0]?.options?.env?.['CLAUDE_CODE_SIMPLE']).toBe('0');
      expect(fake.captured[0]?.options?.settings?.env['CLAUDE_CODE_SIMPLE']).toBe('0');
    });

    it('passes the allowlisted names and the keep list, read at call time, and nothing else of the operator\'s environment', async () => {
      const fake = fakeQuery([RESULT]);
      const call = buildAdversary(fake.query, 'claude-adversary-model');
      vi.stubEnv('HARNESS_251_LATE', 'late');
      vi.stubEnv('NPM_TOKEN', 'not-for-the-child');
      vi.stubEnv('NODE_OPTIONS', '--max-old-space-size=4096');
      vi.stubEnv('CLAUDE_CODE_MESSAGING_SOCKET', '/tmp/parent.sock');
      vi.stubEnv('CLAUDECODE', '1');
      vi.stubEnv('ANTHROPIC_MODEL', 'operator-model');
      vi.stubEnv('PATH', '/usr/bin:/bin');
      vi.stubEnv('LC_ALL', 'C');
      vi.stubEnv('https_proxy', 'http://127.0.0.1:1');
      vi.stubEnv('AWS_PROFILE', 'bedrock');
      vi.stubEnv('ANTHROPIC_API_KEY', 'fake-k');
      vi.stubEnv('ANTHROPIC_BASE_URL', 'http://127.0.0.1:1');
      vi.stubEnv('CLAUDE_CONFIG_DIR', '/cfg');
      await call('p');
      const env = fake.captured[0]?.options?.env ?? {};
      expect(env).not.toBe(process.env);
      for (const name of ['HARNESS_251_LATE', 'NPM_TOKEN', 'NODE_OPTIONS', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDECODE', 'ANTHROPIC_MODEL']) expect(name in env, name).toBe(false);
      expect(env).toMatchObject({ PATH: '/usr/bin:/bin', LC_ALL: 'C', https_proxy: 'http://127.0.0.1:1', AWS_PROFILE: 'bedrock', ANTHROPIC_API_KEY: 'fake-k', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', CLAUDE_CONFIG_DIR: '/cfg' });
      // Every name passed is the forced table's or one the tool-less allowlist admits.
      for (const name of Object.keys(env)) expect(name in FORCED_CHILD_ENV || isToollessAllowedName(name), name).toBe(true);
    });

    // ADR-0051: a script the agent runs can write the task sessions' config folder, the project and what is on the operator's PATH.
    it("is started the way it was built with, in that folder; and in the operator's environment when it was built with none", async () => {
      vi.stubEnv('CLAUDE_CONFIG_DIR', '/shared');
      vi.stubEnv('PATH', '/project/node_modules/.bin:/usr/bin');
      const fake = fakeQuery([RESULT]);
      await buildAdversary(fake.query, 'claude-adversary-model', { dir: '/own', spawn: fakeSpawnChild })('p');
      await buildAdversary(fake.query, 'claude-adversary-model')('p');
      const [own, plain] = fake.captured.map(({ options }) => options);
      expect(own?.env).toMatchObject({ CLAUDE_CONFIG_DIR: '/own', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' });
      expect(own).toMatchObject({ cwd: '/own', spawnClaudeCodeProcess: fakeSpawnChild });
      expect(plain?.env).toMatchObject({ CLAUDE_CONFIG_DIR: '/shared', PATH: '/project/node_modules/.bin:/usr/bin' });
      expect(plain?.cwd).toBeUndefined();
      expect(plain?.spawnClaudeCodeProcess).toBe(spawnChildProcess);
    });
  });

  // #261: the SDK takes a controller, not a signal, so the adversary links the two, as `buildJudge` does.
  describe('the abort (#261)', () => {
    it('hands the SDK a controller that follows the signal', async () => {
      const caller = new AbortController();
      const seen: boolean[] = [];
      const query: QueryFn = (args) =>
        (async function* () {
          seen.push(args.options!.abortController!.signal.aborted);
          caller.abort();
          seen.push(args.options!.abortController!.signal.aborted);
          yield* [];
        })();
      await buildAdversary(query, 'm')('p', caller.signal);
      expect(seen).toEqual([false, true]);
    });

    it('starts aborted when the signal already is', async () => {
      const fake = fakeQuery([RESULT]);
      await buildAdversary(fake.query, 'm')('p', AbortSignal.abort());
      expect(fake.captured[0]?.options?.abortController?.signal.aborted).toBe(true);
    });

    it.each([
      ['settles', false],
      ['throws', true],
    ])('removes its listener when the call %s', async (_name, throws) => {
      const caller = new AbortController();
      const add = vi.spyOn(caller.signal, 'addEventListener');
      const remove = vi.spyOn(caller.signal, 'removeEventListener');
      let handed: AbortController | undefined;
      const query: QueryFn = (args) => {
        handed = args.options?.abortController;
        return (async function* () {
          if (throws) throw new Error('boom');
          yield* [];
        })();
      };
      await buildAdversary(query, 'm')('p', caller.signal).catch(() => {});
      expect(add).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0]![1]);
      caller.abort();
      expect(handed?.signal.aborted).toBe(false);
    });
  });

  it('registers a PreToolUse hook that denies any tool call the adversary attempts', async () => {
    const fake = fakeQuery([RESULT]);
    const adversary = buildAdversary(fake.query, 'claude-adversary-model');

    await adversary('challenge this transcript');

    const preToolUse = fake.captured[0]?.options?.hooks?.PreToolUse;
    expect(preToolUse).toBeDefined();
    const hooks = (preToolUse ?? []).flatMap((matcher) => matcher.hooks) as SdkHookCallback[];
    expect(hooks.length).toBeGreaterThan(0);

    const signal = new AbortController().signal;
    for (const hook of hooks) {
      const out = await hook(
        { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' } },
        'toolu_1',
        { signal },
      );
      expect('hookSpecificOutput' in out && out.hookSpecificOutput?.permissionDecision).toBe(
        'deny',
      );
    }
  });
});

describe('R5: eval stays heuristic (pin 23)', () => {
  it('a configured user judge never reaches an eval session: no judge key, no judge query, no matcher timeout', async () => {
    const seen: SessionDeps[] = [];
    const fake = fakeQuery([RESULT]);
    const query: QueryFn = fake.query;
    const db = openTelemetryDatabase({ path: ':memory:' });
    try {
      const factory = makeEvalSessionFactory({
        query: promptHookFirst(query),
        spawnChild: fakeSpawnChild,
        security: { permissions: { rules: [] }, grantPolicy: { ungrantableTools: new Set(['Bash']) }, sandbox: {}, judge: { mode: 'always', maxCallsPerRun: 5, withhold: 'off' }, sdk: { settingSources: [], allowedMcpServers: [] }, budget: { maxUsd: null }, warnings: [] },
        telemetry: createTelemetryStore(db),
        memory: createMemoryStore(db),
        selfProtection: SP_DIRS,
        claudeFiles: CLAUDE_FILES,
        create: (deps, config) => {
          seen.push(deps);
          return createSession(deps, config);
        },
      });
      await factory({ skillsDir: null, maxTurns: 1 }).run('task');
      expect(seen).toHaveLength(1);
      expect('judge' in (seen[0] ?? {})).toBe(false);
      // No `judgeCalls` assertion: `fakeQuery([RESULT])` fires no tool hook, so it could not fail (plan review P-13).
      expect(fake.captured[0]?.options?.hooks?.PostToolUse?.[0]).not.toHaveProperty('timeout');
    } finally {
      db.close();
    }
  });
});

// ADR-0051: the runner reads every skills folder before the first session. A program an earlier task left running can swap one after that.
describe('the skills of a task', () => {
  it.each([true, false])('come from what the runner kept, not from the folder again (kept: %s)', async (isKept) => {
    const skillsDir = mkdtempSync(join(tmpdir(), 'ev-kept-'));
    const kept = loadSkills(skillsDir);
    const seen: SessionDeps[] = [];
    const db = openTelemetryDatabase({ path: ':memory:' });
    try {
      const factory = makeEvalSessionFactory({
        query: promptHookFirst(fakeQuery([RESULT]).query),
        spawnChild: fakeSpawnChild,
        security: { permissions: { rules: [] }, grantPolicy: { ungrantableTools: new Set(['Bash']) }, sandbox: {}, judge: null, sdk: { settingSources: [], allowedMcpServers: [] }, budget: { maxUsd: null }, warnings: [] },
        telemetry: createTelemetryStore(db),
        memory: createMemoryStore(db),
        selfProtection: SP_DIRS,
        claudeFiles: CLAUDE_FILES,
        create: (deps, config) => {
          seen.push(deps);
          return createSession(deps, config);
        },
      });
      await factory({ skillsDir, maxTurns: 1, ...(isKept && { skills: kept }) }).run('task');
      expect(seen[0]?.loadSkills(skillsDir) === kept).toBe(isKept);
    } finally {
      db.close();
    }
  });
});

// #188: a throwaway home/project for the self-protection roots.
const SP_DIRS = { userDir: mkdtempSync(join(tmpdir(), 'ev-home-')), projectDir: mkdtempSync(join(tmpdir(), 'ev-proj-')), claudeConfigDir: undefined };
const CLAUDE_FILES: ClaudeFilesStart = { files: operatorClaudeFiles({ home: SP_DIRS.userDir, cwd: SP_DIRS.projectDir }), childConfigDir: undefined, block: false, lines: [] };

// Issue #140 I-1: the behavioural guard for the eval path's security-hook
// registration (test/policy-corpus.test.ts keeps only a text pin on the call).
describe('the eval session registers the security hooks (#140, I-1)', () => {
  it('a user-layer Bash deny rule denies the PreToolUse callback the SDK drives', async () => {
    const outputs: unknown[] = [];
    const query: QueryFn = (args) =>
      (async function* () {
        for (const matcher of args.options?.hooks?.PreToolUse ?? []) {
          for (const cb of matcher.hooks as unknown as SdkHookCallback[]) {
            outputs.push(
              await cb(
                { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git status' }, tool_use_id: 'toolu_1' },
                'toolu_1',
                { signal: new AbortController().signal },
              ),
            );
          }
        }
        yield RESULT;
      })();
    const db = openTelemetryDatabase({ path: ':memory:' });
    try {
      const factory = makeEvalSessionFactory({
        query: promptHookFirst(query),
        spawnChild: fakeSpawnChild,
        security: {
          permissions: mergeLayers(
            parsePermissionSettings({ permissions: { rules: [{ tool: 'Bash', decision: 'deny' }] } }),
            parsePermissionSettings({}),
          ),
          grantPolicy: { ungrantableTools: new Set(['Bash']) },
          sandbox: {},
          judge: null,
          sdk: { settingSources: [], allowedMcpServers: [] },
          budget: { maxUsd: null },
          warnings: [],
        },
        telemetry: createTelemetryStore(db),
        memory: createMemoryStore(db),
        selfProtection: SP_DIRS,
        claudeFiles: CLAUDE_FILES,
      });
      await factory({ skillsDir: null, maxTurns: 1 }).run('task');
      expect(outputs).toEqual([
        {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: 'permission: deny Bash [rule 0, user]',
          },
        },
      ]);
    } finally {
      db.close();
    }
  });
});

// Issue #140, ADR-0040 D2: eval passes the composed list to the primary query.
describe('the eval session carries the composed sdk.settingSources (#140, D2)', () => {
  const run = async (settingSources: SettingSource[]) => {
    // #229: the session scans agent files from process.cwd() up for 'project'; keep it off the real tree.
    vi.spyOn(process, 'cwd').mockReturnValue(SP_DIRS.projectDir);
    vi.stubEnv('CLAUDE_CONFIG_DIR', '');
    const fake = fakeQuery([RESULT]);
    const db = openTelemetryDatabase({ path: ':memory:' });
    try {
      const factory = makeEvalSessionFactory({
        query: promptHookFirst(fake.query),
        spawnChild: fakeSpawnChild,
        security: {
          permissions: { rules: [] },
          grantPolicy: { ungrantableTools: new Set(['Bash']) },
          sandbox: {},
          judge: null,
          sdk: { settingSources, allowedMcpServers: [] },
          budget: { maxUsd: null },
          warnings: [],
        },
        telemetry: createTelemetryStore(db),
        memory: createMemoryStore(db),
        selfProtection: SP_DIRS,
        claudeFiles: CLAUDE_FILES,
      });
      await factory({ skillsDir: null, maxTurns: 1 }).run('task');
      return fake.captured[0]?.options;
    } finally {
      db.close();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  };

  it('an opted-in list reaches the query and lifts strictMcpConfig', async () => {
    expect(await run(['project'])).toMatchObject({ settingSources: ['project'], strictMcpConfig: false });
  });

  it('the composed default is isolated', async () => {
    expect(await run([])).toMatchObject({ settingSources: [], strictMcpConfig: true });
  });

  it('eval offers the same reviewed tool list as run (#105)', async () => {
    expect((await run([]))?.tools).toEqual(exposedTools(false));
    expect((await run(['project']))?.tools).toEqual(exposedTools(true));
  });
});

// Issue #187 fold (architecture H1): eval honours the user file's
// budget.maxUsd like run does; with none, the session default applies.
describe('the eval session carries the composed budget.maxUsd (#187)', () => {
  const run = async (maxUsd: number | null) => {
    const fake = fakeQuery([RESULT]);
    const db = openTelemetryDatabase({ path: ':memory:' });
    try {
      const factory = makeEvalSessionFactory({
        query: promptHookFirst(fake.query),
        spawnChild: fakeSpawnChild,
        security: {
          permissions: { rules: [] },
          grantPolicy: { ungrantableTools: new Set(['Bash']) },
          sandbox: {},
          judge: null,
          sdk: { settingSources: [], allowedMcpServers: [] },
          budget: { maxUsd },
          warnings: [],
        },
        telemetry: createTelemetryStore(db),
        memory: createMemoryStore(db),
        selfProtection: SP_DIRS,
        claudeFiles: CLAUDE_FILES,
      });
      await factory({ skillsDir: null, maxTurns: 1 }).run('task');
      return fake.captured[0]?.options;
    } finally {
      db.close();
    }
  };

  it('a user cap reaches the query', async () => {
    expect((await run(7.5))?.maxBudgetUsd).toBe(7.5);
  });

  it('no user cap leaves the session default', async () => {
    expect((await run(null))?.maxBudgetUsd).toBe(DEFAULT_MAX_BUDGET_USD);
  });
});

// #188 (ADR-0042): the eval session registers the built-in deny, with the
// task's own skills root protected.
describe('the eval session registers the self-protection deny (#188)', () => {
  const drive = async (tool: string, input: Record<string, unknown>, skillsDir: string | null) => {
    const outputs: unknown[] = [];
    const query: QueryFn = (args) =>
      (async function* () {
        for (const matcher of args.options?.hooks?.PreToolUse ?? []) {
          for (const cb of matcher.hooks as unknown as SdkHookCallback[]) {
            outputs.push(
              await cb({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: 'toolu_1' }, 'toolu_1', {
                signal: new AbortController().signal,
              }),
            );
          }
        }
        yield RESULT;
      })();
    const db = openTelemetryDatabase({ path: ':memory:' });
    try {
      const factory = makeEvalSessionFactory({
        query: promptHookFirst(query),
        spawnChild: fakeSpawnChild,
        security: {
          permissions: mergeLayers(parsePermissionSettings({ permissions: { rules: [{ tool: '*', decision: 'allow' }] } }), parsePermissionSettings({})),
          grantPolicy: { ungrantableTools: new Set(['Bash']) },
          sandbox: {},
          judge: null,
          sdk: { settingSources: [], allowedMcpServers: [] },
          budget: { maxUsd: null },
          warnings: [],
        },
        telemetry: createTelemetryStore(db),
        memory: createMemoryStore(db),
        selfProtection: SP_DIRS,
        claudeFiles: CLAUDE_FILES,
      });
      await factory({ skillsDir, maxTurns: 1 }).run('task');
      return outputs;
    } finally {
      db.close();
    }
  };
  const deny = {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: SELF_PROTECTION_REASON },
  };

  it('denies a write to the user settings file even under an allow-everything rule', async () => {
    expect(await drive('Write', { file_path: join(SP_DIRS.userDir, '.harness', 'settings.json') }, null)).toEqual([deny]);
  });

  it('denies a write into ./skills, which a later run here loads by default, whatever the task loads', async () => {
    for (const skillsDir of [null, join(SP_DIRS.projectDir, 'pack', 'skills')]) {
      expect(await drive('Write', { file_path: join(SP_DIRS.projectDir, 'skills', 'x', 'SKILL.md') }, skillsDir)).toEqual([deny]);
    }
  });

  it("denies a write into the task's own skills root", async () => {
    const skills = mkdtempSync(join(tmpdir(), 'ev-skills-'));
    expect(await drive('Write', { file_path: join(skills, 'evil', 'SKILL.md') }, skills)).toEqual([deny]);
  });
});
