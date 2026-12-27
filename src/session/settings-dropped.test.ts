import { afterEach, describe, expect, it } from 'vitest';

import { createHookRuntime } from '../hooks/index.js';
import { createMemoryStore, openMemoryDatabase } from '../memory/index.js';
import { route } from '../router/index.js';
import { createLiveSession, fakeChild, noSettingsWatch } from '../../test/prompt-hook.js';
import type { ChildKillOutcome } from './child-process.js';
import { HookCanaryMissed } from './hook-canary.js';
import { createSession } from './session.js';
import { settingsDropped, SettingsNotInEffect } from './settings-dropped.js';
import type { QueryFn, QueryOptions, SdkMessage, SessionDeps } from './types.js';

// ADR-0051. One wrong type in the settings, and the CLI leaves the whole object out, the deny rules with it, and carries on.
// It says so in one message and nowhere else, so the session stops the run there. That the installed CLI takes the harness's
// real settings, and still says it with this tag, is checked in `settings-types.sdk-parity.test.ts`.

// Recorded from CLI 2.1.357 over a loopback mock, 25/12/2026; only the settings file's path is shortened.
const DROPPED = {
  type: 'system',
  subtype: 'informational',
  tag: 'settings_not_in_effect',
  content:
    'These settings did not load, so nothing in them is in effect, including hooks, permission rules and sandbox settings, though environment variables they already set can stay:\n' +
    '  --settings (inline JSON) (permissions.deny): Expected array, but received string\n' +
    'Fix each problem listed, then start Claude Code again. For settings sent with applyFlagSettings, shown as SDK inline settings, send them again instead.',
  level: 'warning',
  session_id: 'sdk-1',
};
const SKIPPED = {
  ...DROPPED,
  content:
    'These settings entries were skipped; the rest of each source is in effect:\n' +
    '  /work/.claude/settings.json (permissions.allow): Invalid permission rule "bash(curl -H "X-Key: ZQRULEVALUE" *)" was skipped: Tool names must start with uppercase. Use a rule like Bash(ls *) or Edit(src/**)\n' +
    'Fix each problem listed, then start Claude Code again. For settings sent with applyFlagSettings, shown as SDK inline settings, send them again instead.',
};
/** What the CLI sends, with no init message before it, when it refuses the sandbox settings: it ends itself. Recorded with the two above. */
const SANDBOX_REFUSED = {
  type: 'result',
  subtype: 'error_during_execution',
  is_error: true,
  num_turns: 0,
  session_id: 'sdk-1',
  total_cost_usd: 0,
  errors: [
    "Sandbox required but unavailable: the settings passed with --settings or the SDK's settings option configure the sandbox but failed validation, so none of them apply (sandbox.filesystem.denyWrite: Expected array, but received string). Fix them and start again. Set sandbox.failIfUnavailable=false to allow unsandboxed execution.",
  ],
  startup_failure_reason: 'sandbox_required_unavailable',
};

const INIT = { type: 'system', subtype: 'init', session_id: 'sdk-1', tools: ['Read'], agents: ['general-purpose'] } as SdkMessage;
const REPLY: SdkMessage = { type: 'assistant', message: { content: [{ type: 'text', text: 'read after the stop' }] } };
const RESULT: SdkMessage = { type: 'result', subtype: 'success', result: 'done', session_id: 'sdk-1', total_cost_usd: 0.1, num_turns: 1 };
const KILLED_LINE = 'settings not in effect: the CLI process was frozen, then killed';
const asIs = (text: string): string => text;

function killable(outcome: ChildKillOutcome = 'killed') {
  let kills = 0;
  return { kills: () => kills, kill: () => { kills += 1; return outcome; } };
}

describe('settingsDropped', () => {
  it.each([
    ['a whole settings object', DROPPED, '--settings (inline JSON) (permissions.deny): Expected array, but received string'],
    ['one entry', SKIPPED, '/work/.claude/settings.json (permissions.allow): Invalid permission rule'],
  ])("kills the CLI when it has left out %s, and says why in the CLI's words", (_what, message, words) => {
    const child = killable();
    const stop = settingsDropped(message, child, asIs);
    expect(child.kills()).toBe(1);
    expect(stop?.error).toBeInstanceOf(SettingsNotInEffect);
    expect(stop?.error).toMatchObject({ name: 'SettingsNotInEffect', killOutcome: 'killed' });
    expect(stop?.warnings).toEqual([stop?.error.message, expect.stringContaining(words), KILLED_LINE]);
  });

  it.each<[string, SdkMessage & { tag?: unknown }]>([
    ['an init message', INIT],
    ['a reply', REPLY],
    ['a result', RESULT],
    ['another line of the same kind', { ...DROPPED, tag: undefined }],
    ['a line with another tag', { ...DROPPED, tag: 'managed_hooks_not_loaded' }],
    ['the tag on a message that is not a system message', { ...DROPPED, type: 'user' }],
  ])('lets %s through', (_what, message) => {
    const child = killable();
    expect(settingsDropped(message, child, asIs)).toBeNull();
    expect(child.kills()).toBe(0);
  });

  it.each([undefined, null, 7, { text: 'x' }])('stops all the same when the message carries no text (%j)', (content) => {
    const child = killable('failed');
    const stop = settingsDropped({ ...DROPPED, content } as SdkMessage, child, asIs);
    expect(child.kills()).toBe(1);
    expect(stop?.error.killOutcome).toBe('failed');
    expect(stop?.warnings).toHaveLength(3);
  });

  it("redacts the CLI's words whole, before the cut, and makes one line of them", () => {
    const seen: string[] = [];
    const secret = 'ZQ'.repeat(40);
    // The cut falls inside the secret: cut first, its first half would go unrecognised and be printed.
    const content = `${'x'.repeat(980)}${secret}\n\u001b[31mred${'y'.repeat(3000)}`;
    const line = settingsDropped({ ...DROPPED, content } as SdkMessage, killable(), (text) => {
      seen.push(text);
      return text.replaceAll(secret, '[redacted]');
    })?.warnings[1] ?? '';
    expect(seen).toEqual([content]);
    expect(line).toContain('[redacted]');
    expect(line).not.toContain('ZQ');
    expect(line).not.toMatch(/[\u0000-\u001f]/u);
    expect(line.length).toBeLessThan(1100);
  });
});

const open: { close: () => void }[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

/** One run over a scripted stream. `hooksOff`: the CLI ends before the turn, so it never calls the session's prompt hook. */
async function runScript(steps: readonly (SdkMessage | Error)[], { hooksOff = false, ...extra }: Partial<SessionDeps> & { hooksOff?: boolean } = {}) {
  const child = fakeChild();
  const [warnings, texts, fired]: [string[], string[], string[]] = [[], [], []];
  let read = 0;
  let options: QueryOptions | undefined;
  const query: QueryFn = (args) => {
    options = args.options;
    if (hooksOff) args.options?.spawnClaudeCodeProcess?.({ command: 'fake', args: [], env: {}, signal: new AbortController().signal });
    return (async function* () {
      for (const step of steps) {
        if (step instanceof Error) throw step;
        read += 1;
        yield step;
      }
    })();
  };
  const db = openMemoryDatabase({ path: ':memory:' });
  open.push(db);
  const hooks = createHookRuntime();
  hooks.register('stop', () => void fired.push('stop'));
  const deps: SessionDeps = {
    query,
    spawnChild: () => child,
    watchSettings: noSettingsWatch,
    hooks,
    memory: createMemoryStore(db),
    loadSkills: () => ({ skills: [], errors: [], root: null }),
    route,
    scanAgents: () => ({ admittedNames: new Set<string>(), refusals: [], filesScanned: 0 }),
    scanSettingsEnv: () => [],
    ...extra,
  };
  const start = hooksOff ? createSession : createLiveSession;
  const outcome = await start(deps, { skillsDir: null, onWarning: (line) => warnings.push(line), onText: (text) => texts.push(text) })
    .run('p')
    .then((result) => ({ result, error: null }), (error: unknown) => ({ result: null, error }));
  return { ...outcome, child, warnings, texts, fired, read, aborted: options?.abortController?.signal.aborted };
}

describe('a run whose settings the CLI has left out', () => {
  it.each([
    ['after its init message, as recorded', [INIT, DROPPED], 2],
    ['before any other message', [DROPPED], 1],
  ])('is stopped when the CLI says so %s', async (_when, said, read) => {
    const run = await runScript([...said, REPLY, RESULT]);
    expect(run.error).toBeInstanceOf(SettingsNotInEffect);
    expect(run.child.signals).toEqual(['SIGKILL']);
    expect(run.aborted).toBe(true);
    expect([run.read, run.texts, run.fired]).toEqual([read, [], ['stop']]);
    expect(run.warnings).toEqual([
      expect.stringMatching(/^settings not in effect: /),
      expect.stringContaining('(permissions.deny): Expected array, but received string'),
      KILLED_LINE,
    ]);
  });

  it('is not stopped without that message (control)', async () => {
    const run = await runScript([INIT, REPLY, RESULT]);
    expect(run.error).toBeNull();
    expect(run.child.signals).toEqual([]);
    expect(run.texts).toEqual(['read after the stop']);
  });

  it("does not print a secret the CLI quotes from a settings file, nor its words when the redactor fails", async () => {
    const redacting = await runScript([INIT, SKIPPED], { redactSecrets: (text) => ({ redacted: text.replaceAll('ZQRULEVALUE', '[redacted]'), findings: [] }) });
    expect(redacting.warnings.join('\n')).toContain('X-Key: [redacted]');
    const failing = await runScript([INIT, SKIPPED], { redactSecrets: () => { throw new Error('broken'); } });
    for (const run of [redacting, failing]) {
      expect(run.error).toBeInstanceOf(SettingsNotInEffect);
      expect(run.warnings.join('\n')).not.toContain('ZQRULEVALUE');
    }
  });
});

describe('a run whose sandbox settings the CLI refuses', () => {
  it('ends with an error: what the CLI sends as it ends itself is not returned as a result', async () => {
    const run = await runScript([SANDBOX_REFUSED, new Error(`Claude Code returned an error result: ${SANDBOX_REFUSED.errors[0]}`)], { hooksOff: true });
    expect(run.result).toBeNull();
    // The CLI ended before the turn, so the first thing the session sees is that its prompt hook never ran.
    expect(run.error).toBeInstanceOf(HookCanaryMissed);
  });
});
