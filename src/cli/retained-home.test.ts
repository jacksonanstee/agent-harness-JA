import { homedir } from 'node:os';

import { afterEach, describe, expect, it } from 'vitest';

import { hookRecordToTelemetryInput } from './shared.js';
import { createHookRuntime } from '../hooks/index.js';
import type { HookRuntime } from '../hooks/index.js';
import { createMemoryStore } from '../memory/index.js';
import { route } from '../router/index.js';
import { redact } from '../security/index.js';
import { createTelemetryStore, openTelemetryDatabase } from '../telemetry/index.js';
import { createLiveSession as createSession } from '../../test/prompt-hook.js';
import type { SdkHookCallback, SdkMessage } from '../session/index.js';

// Issue #59: the operator's home directory is written as `~` in what is KEPT (telemetry, memory), and nowhere else.
const HOME = homedir(); // a temporary directory: test/home-marker-guard.setup.ts
const FIRED = { applied: true, transform: 'home-tilde-v1' };
const NOT_FIRED = { applied: false, transform: 'home-tilde-v1' };

const databases: { close: () => void }[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

interface Call {
  output?: unknown;
  error?: string;
}

async function run(opts: { calls?: Call[]; prompt?: string; result?: string; deny?: string; hooks?: HookRuntime }) {
  const db = openTelemetryDatabase({ path: ':memory:' });
  databases.push(db);
  const telemetry = createTelemetryStore(db);
  const memory = createMemoryStore(db);
  const hooks =
    opts.hooks ??
    createHookRuntime({
      onEvent: (record) => void telemetry.record(hookRecordToTelemetryInput(record, { sessionId: 'h-1', turnId: 't-1' }, { redactSecrets: redact })),
    });
  const { deny } = opts;
  if (deny !== undefined) {
    hooks.register('pre-tool', () => {
      throw new Error(deny);
    });
  }
  const toModel: unknown[] = [];
  const emitted: string[] = [];
  const query = (args: { options?: { hooks?: unknown } }) =>
    (async function* () {
      const matchers = (args.options?.hooks ?? {}) as Record<string, { hooks: SdkHookCallback[] }[] | undefined>;
      const fire = async (event: string, extra: object): Promise<void> => {
        for (const matcher of matchers[event] ?? []) {
          for (const callback of matcher.hooks) {
            const input = { hook_event_name: event, tool_name: 'Bash', tool_input: {}, tool_use_id: 'toolu_1', ...extra };
            toModel.push(await callback(input as unknown as Parameters<SdkHookCallback>[0], 'toolu_1', { signal: new AbortController().signal }));
          }
        }
      };
      for (const call of opts.calls ?? []) {
        await fire('PreToolUse', {});
        if (call.error !== undefined) await fire('PostToolUseFailure', { error: call.error });
        else if (call.output !== undefined) await fire('PostToolUse', { tool_response: call.output });
      }
      yield { type: 'system', subtype: 'init', session_id: 'sdk-1', tools: [], agents: [] } as SdkMessage;
      yield { type: 'assistant', message: { content: [{ type: 'text', text: opts.result ?? 'ok' }] } } as unknown as SdkMessage;
      yield { type: 'result', subtype: 'success', result: opts.result ?? 'ok', session_id: 'sdk-1', num_turns: 1, total_cost_usd: 0 } as SdkMessage;
    })();
  const session = createSession(
    { query: query as never, hooks, memory, telemetry, route, loadSkills: () => ({ skills: [], errors: [] }) as never, redactSecrets: redact },
    { skillsDir: null, onText: (text) => void emitted.push(text) },
  );
  const result = await session.run(opts.prompt ?? 'go');
  const rows = telemetry.query({});
  const kept = JSON.parse(memory.read({})[0]?.content ?? '{}') as {
    prompt: string;
    resultText: string;
    denied: { reason: string }[];
    homeElision: unknown;
  };
  return { result, rows, kept, toModel, emitted, everythingKept: JSON.stringify([rows, memory.read({})]) };
}
const traces = (rows: { type: string; payload: unknown }[]) => rows.filter((r) => r.type === 'tool-trace').map((r) => r.payload);
const reasons = (rows: { type: string; payload: unknown }[]) =>
  rows.filter((r) => r.type === 'hook-event' && 'reason' in (r.payload as object)).map((r) => r.payload);

describe('the home directory in retained sinks (#59)', () => {
  it('writes ~ in a tool result summary, and says so in the row', async () => {
    const { rows, everythingKept } = await run({ calls: [{ output: { stdout: `${HOME}\n${HOME}/clients/acme` } }, { output: 'nothing here' }] });
    expect(traces(rows)).toEqual([
      expect.objectContaining({ resultSummary: '{"stdout":"~\\n~/clients/acme"}', homeElision: FIRED }),
      expect.objectContaining({ resultSummary: 'nothing here', homeElision: NOT_FIRED }),
    ]);
    expect(everythingKept).not.toContain(HOME);
  });

  it('writes ~ in a failed call\'s summary', async () => {
    const { rows } = await run({ calls: [{ error: `ENOENT: no such file, open '${HOME}/x'` }] });
    expect(traces(rows)).toEqual([expect.objectContaining({ resultSummary: "ENOENT: no such file, open '~/x'", homeElision: FIRED })]);
  });

  it('writes ~ in the memory summary: prompt, result text and deny reasons', async () => {
    const { kept, everythingKept } = await run({ calls: [{}], prompt: `read ${HOME}/a`, result: `it is in ${HOME}/b`, deny: `no: ${HOME}/c` });
    expect(kept).toMatchObject({ prompt: 'read ~/a', resultText: 'it is in ~/b', denied: [{ reason: 'no: ~/c' }], homeElision: FIRED });
    expect(everythingKept).not.toContain(HOME);
  });

  it.each([
    ['prompt', { prompt: `read ${HOME}/a` }],
    ['result text', { result: `in ${HOME}/b` }],
    ['deny reason', { calls: [{}], deny: `no: ${HOME}/c` }],
  ])('the memory signal is set by the %s alone', async (_name, opts) => {
    expect((await run(opts)).kept.homeElision).toEqual(FIRED);
  });

  it('says nothing was replaced when the only home is past the cut, in every kept text', async () => {
    const late = `${'x'.repeat(2500)} ${HOME}/a`;
    const { rows, kept } = await run({ calls: [{ output: late }, { error: late }], prompt: late, result: late });
    expect(traces(rows)).toEqual([expect.objectContaining({ homeElision: NOT_FIRED }), expect.objectContaining({ homeElision: NOT_FIRED })]);
    expect(kept.homeElision).toEqual(NOT_FIRED);
    const denied = await run({ calls: [{}], deny: late });
    expect(reasons(denied.rows)).toEqual([expect.objectContaining({ homeElision: NOT_FIRED })]);
    expect(denied.kept.homeElision).toEqual(NOT_FIRED);
  });

  it('keeps a missing output as null, and no control character in a kept text', async () => {
    const { rows, kept } = await run({ calls: [{ output: null }], prompt: `a\u0007b ${HOME}/x` });
    expect(traces(rows)).toEqual([expect.objectContaining({ resultSummary: null, homeElision: NOT_FIRED })]);
    expect(kept.prompt).toBe('a b ~/x');
  });

  it('the memory signal says so when nothing was replaced', async () => {
    expect((await run({})).kept.homeElision).toEqual(NOT_FIRED);
  });

  it('writes ~ in a hook reason, and on the row for a hook runtime that itself fails', async () => {
    const denied = await run({ calls: [{}], deny: `blocked ${HOME}/a` });
    expect(reasons(denied.rows)).toEqual([expect.objectContaining({ kind: 'denied-by-hook', reason: 'blocked ~/a', homeElision: FIRED })]);
    const broken: HookRuntime = {
      ...createHookRuntime(),
      fire: (event, payload) => (event === 'pre-tool' ? Promise.reject(new Error(`lost ${HOME}/b`)) : createHookRuntime().fire(event, payload)),
    } as HookRuntime;
    const failed = await run({ calls: [{}], hooks: broken });
    expect(reasons(failed.rows)).toEqual([expect.objectContaining({ kind: 'hook-error', reason: 'fire failed: lost ~/b', homeElision: FIRED })]);
  });

  it('replaces before the cut: a home that straddles 200 characters leaves no piece of itself', async () => {
    const name = HOME.split('/').at(-1) ?? '';
    const pad = 'x'.repeat(200 - HOME.length + Math.ceil(name.length / 2));
    const text = `${pad}${HOME}/a`;
    const { rows, kept } = await run({ calls: [{ output: text }], prompt: text, result: text });
    for (const stored of [(traces(rows)[0] as { resultSummary: string }).resultSummary, kept.prompt, kept.resultText]) expect(stored).toBe(`${pad}~/a`);
    const reason = `${'x'.repeat(199 - HOME.length + Math.ceil(name.length / 2))}${HOME}/a`;
    const denied = await run({ calls: [{}], deny: reason });
    expect((reasons(denied.rows)[0] as { reason: string }).reason).toBe(reason.replace(HOME, '~'));
  });

  it('changes nothing the model, the terminal or the caller sees', async () => {
    const seen = await run({ calls: [{ output: `at ${HOME}/a` }], result: `it is in ${HOME}/b` });
    expect(JSON.stringify(seen.toModel)).not.toContain('~');
    expect(seen.emitted).toEqual([`it is in ${HOME}/b`]);
    expect(seen.result.resultText).toBe(`it is in ${HOME}/b`);
    const denied = await run({ calls: [{}], deny: `no: ${HOME}/c` });
    expect(JSON.stringify(denied.toModel)).toContain(`no: ${HOME}/c`);
    expect(denied.result.denied).toEqual([{ tool: 'Bash', reason: `no: ${HOME}/c` }]);
  });
});
