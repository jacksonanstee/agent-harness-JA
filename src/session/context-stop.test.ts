import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createHookRuntime } from '../hooks/index.js';
import { createMemoryStore, openMemoryDatabase } from '../memory/index.js';
import { route } from '../router/index.js';
import type { TelemetryEvent, TelemetryEventInput } from '../telemetry/index.js';
import { createLiveSession, fakeChild } from '../../test/prompt-hook.js';
import { settingsWatchFor } from './settings-watch.js';
import { CONTEXT_FULL_SUBTYPE, createContextStop, endedAtFullContext, subagentEndedAtFullContext } from './context-stop.js';
import type { QueryFn, QueryOptions, SdkMessage, SdkPostToolUseFailureInput, SdkPreCompactInput, SdkResultMessage, SessionConfig, SessionDeps } from './types.js';

// Issue #258: a run whose context is full ends with one stop reason, whichever of three layers saw it: the CLI's own
// result, the PreCompact hook, or the boundary message in the stream. Every child here is `fakeChild`, which has no pid
// and only records the signals it is sent, so no test reads the process table or signals a real process.

const INIT: SdkMessage = { type: 'system', subtype: 'init', session_id: 'sdk-1' };
const BOUNDARY: SdkMessage = { type: 'system', subtype: 'compact_boundary', session_id: 'sdk-1' };
const LATER: SdkMessage = { type: 'assistant', message: { content: [{ type: 'text', text: 'read after the stop' }] } };
const SUCCESS: SdkResultMessage = { type: 'result', subtype: 'success', result: 'done', session_id: 'sdk-1', total_cost_usd: 0.1, num_turns: 2 };
const FULL: SdkResultMessage = { ...SUCCESS, result: 'Prompt is too long', is_error: true, terminal_reason: 'blocking_limit' };
const FOLLOW_UP = new Error('Claude Code returned an error result: Prompt is too long');
const HOOK_INPUT: SdkPreCompactInput = { hook_event_name: 'PreCompact', trigger: 'auto' };
const context = { signal: new AbortController().signal };

const open: { close: () => void }[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

type Step = SdkMessage | Error | 'pre-compact' | SdkPostToolUseFailureInput | (() => void);

// The error text is the CLI's (OBSERVED in a mock run, CLI 2.1.312, 23/12/2026).
const AGENT_FULL: SdkPostToolUseFailureInput = {
  hook_event_name: 'PostToolUseFailure',
  tool_name: 'Agent',
  tool_input: {},
  tool_use_id: 'toolu_1',
  error: 'Agent terminated early due to an API error: Prompt is too long (error type invalid_request, HTTP 400, model sent to the API: claude-sonnet-5-5)',
};

/** One run over a scripted stream: a message is yielded, an error thrown, a function called, and 'pre-compact' calls the session's hook. */
async function runScript(steps: readonly Step[], config: Partial<SessionConfig> = {}, extra: Partial<SessionDeps> = {}) {
  const child = fakeChild();
  const events: TelemetryEventInput[] = [];
  const warnings: string[] = [];
  const texts: string[] = [];
  const hookOutputs: unknown[] = [];
  let options: QueryOptions | undefined;
  const query: QueryFn = (args) => {
    options = args.options;
    return (async function* () {
      for (const step of steps) {
        if (step instanceof Error) throw step;
        if (typeof step === 'function') step();
        else if (typeof step === 'object' && 'hook_event_name' in step) for (const matcher of args.options?.hooks?.PostToolUseFailure ?? []) for (const hook of matcher.hooks) await hook(step, step.tool_use_id, context);
        else if (step !== 'pre-compact') yield step;
        else for (const matcher of args.options?.hooks?.PreCompact ?? []) for (const hook of matcher.hooks) hookOutputs.push(await hook(HOOK_INPUT, undefined, context));
      }
    })();
  };
  const db = openMemoryDatabase({ path: ':memory:' });
  open.push(db);
  const deps: SessionDeps = {
    query,
    spawnChild: () => child,
    hooks: createHookRuntime(),
    memory: createMemoryStore(db),
    loadSkills: () => ({ skills: [], errors: [], root: null }),
    route,
    telemetry: {
      record: (event) => {
        events.push(event);
        return { ok: true, value: { ...event, id: 'evt', ts: 1 } as TelemetryEvent };
      },
    },
    scanAgents: () => ({ admittedNames: new Set<string>(), refusals: [], filesScanned: 0 }),
    scanSettingsEnv: () => [],
    ...extra,
  };
  const outcome = await createLiveSession(deps, { skillsDir: null, onWarning: (line) => warnings.push(line), onText: (text) => texts.push(text), ...config })
    .run('p')
    .then((result) => ({ result, error: null }), (error: unknown) => ({ result: null, error }));
  const turnCost = events.find((event) => event.type === 'turn-cost')?.payload as { resultSubtype?: unknown } | undefined;
  return { ...outcome, events, child, warnings, texts, hookOutputs, turnCost, aborted: options?.abortController?.signal.aborted };
}

describe('the CLI ends the run at a full context', () => {
  it.each(['blocking_limit', 'prompt_too_long'])('a %s error result ends the run with the context-full reason, the follow-up throw included', async (terminal_reason) => {
    const run = await runScript([INIT, { ...FULL, terminal_reason }, FOLLOW_UP]);
    expect(run.error).toBeNull();
    expect(run.result).toMatchObject({ resultSubtype: CONTEXT_FULL_SUBTYPE, costUsd: 0.1, numTurns: 2 });
    expect(run.turnCost?.resultSubtype).toBe(CONTEXT_FULL_SUBTYPE);
    expect(run.child.signals).toEqual([]);
  });

  it('any other error reported as a success still rejects, as before', async () => {
    const run = await runScript([INIT, { ...FULL, terminal_reason: 'api_error' }, FOLLOW_UP]);
    expect(run.error).toBe(FOLLOW_UP);
  });

  it('a finished run is a success: nothing is stopped', async () => {
    const run = await runScript([INIT, SUCCESS]);
    expect(run.result?.resultSubtype).toBe('success');
    expect(run.child.signals).toEqual([]);
    expect(run.warnings.filter((line) => line.startsWith('context full'))).toEqual([]);
  });

  it.each([
    [{ is_error: false, terminal_reason: 'blocking_limit' }, false],
    [{ terminal_reason: 'blocking_limit' }, false],
    [{ is_error: true }, false],
    [{ is_error: true, terminal_reason: 'max_turns' }, false],
    [{ is_error: true, terminal_reason: 'prompt_too_long' }, true],
  ])('endedAtFullContext(%j) is %s', (fields, expected) => {
    expect(endedAtFullContext({ ...SUCCESS, ...fields })).toBe(expected);
  });
});

describe('the PreCompact hook stops the run on its own', () => {
  it('kills the child, answers block, aborts the query and reads nothing more', async () => {
    const run = await runScript([INIT, 'pre-compact', LATER, SUCCESS]);
    expect(run.hookOutputs).toEqual([{ decision: 'block', reason: expect.stringContaining('context is full') as unknown }]);
    expect(run.child.signals).toEqual(['SIGKILL']);
    expect(run.aborted).toBe(true);
    expect(run.texts).toEqual([]);
    expect(run.error).toBeNull();
    expect(run.result?.resultSubtype).toBe(CONTEXT_FULL_SUBTYPE);
    expect(run.turnCost?.resultSubtype).toBe(CONTEXT_FULL_SUBTYPE);
    expect(run.warnings.filter((line) => line.startsWith('context full'))).toHaveLength(1);
  });

  it('the throw a killed child causes is not the outcome', async () => {
    const run = await runScript([INIT, 'pre-compact', new Error('process terminated by signal SIGKILL')]);
    expect(run.error).toBeNull();
    expect(run.result?.resultSubtype).toBe(CONTEXT_FULL_SUBTYPE);
  });

  it("the caller's own interrupt comes first", async () => {
    const caller = new AbortController();
    const aborted = new Error('aborted');
    const run = await runScript([INIT, 'pre-compact', () => caller.abort(), aborted], { signal: caller.signal });
    expect(run.error).toBe(aborted);
  });
});

describe('a subagent that ended at a full context', () => {
  const lines = (warnings: readonly string[]) => warnings.filter((line) => line.includes('subagent'));

  it('leaves one line for the operator, and the run goes on', async () => {
    const run = await runScript([INIT, AGENT_FULL, LATER, SUCCESS]);
    expect(lines(run.warnings)).toEqual(['context full: a subagent ended before it finished its task; the run goes on without the rest of its work']);
    expect(run.texts).toEqual(['read after the stop']);
    expect(run.child.signals).toEqual([]);
    expect(run.result?.resultSubtype).toBe('success');
  });

  it('is still recorded as a failed call after the line', async () => {
    const run = await runScript([INIT, AGENT_FULL, SUCCESS]);
    expect(run.events.filter((e) => e.type === 'tool-trace').map((e) => e.payload)).toEqual([expect.objectContaining({ tool: 'Agent' })]);
  });

  it.each([
    ['another tool with the same text', { tool_name: 'Bash' }],
    ['another API error', { error: 'Agent terminated early due to an API error: Overloaded' }],
    ['the text inside another error', { error: `note: ${AGENT_FULL.error}` }],
  ])('%s leaves none', async (_label, fields) => {
    const run = await runScript([INIT, { ...AGENT_FULL, ...fields }, SUCCESS]);
    expect(lines(run.warnings)).toEqual([]);
  });

  it('an error that is not text does not throw', () => {
    expect(subagentEndedAtFullContext({ ...AGENT_FULL, error: undefined as unknown as string })).toBe(false);
  });
});

describe('a full context in a run whose skill file also changed (#270)', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  function changingSkill() {
    vi.stubEnv('CLAUDE_CONFIG_DIR', '');
    const home = mkdtempSync(join(tmpdir(), 'context-stop-'));
    const skill = join(home, '.claude', 'skills', 's', 'SKILL.md');
    mkdirSync(join(skill, '..'), { recursive: true });
    writeFileSync(skill, 'v1');
    return { change: () => writeFileSync(skill, 'v2'), watch: { watchSettings: settingsWatchFor(home) }, marker: join(home, '.harness', 'settings-changed.json') };
  }

  it('ends as a settings change, with its marker, when the run inherits the skill', async () => {
    const { change, watch, marker } = changingSkill();
    const run = await runScript([INIT, 'pre-compact', change, new Error('killed')], { settingSources: ['user'] }, watch);
    expect(run.error).toMatchObject({ name: 'SettingsChangeDetected' });
    expect(existsSync(marker)).toBe(true);
  });

  it('ends as a full context and still names the skill when the run does not', async () => {
    const { change, watch, marker } = changingSkill();
    const run = await runScript([INIT, 'pre-compact', change, new Error('killed')], { settingSources: [] }, watch);
    expect(run.result?.resultSubtype).toBe(CONTEXT_FULL_SUBTYPE);
    expect(run.warnings.filter((line) => line.includes('SKILL.md'))).toHaveLength(1);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('the boundary message stops the run on its own', () => {
  it('kills the child, aborts the query and reads nothing more, with no hook called', async () => {
    const run = await runScript([INIT, BOUNDARY, LATER, SUCCESS]);
    expect(run.hookOutputs).toEqual([]);
    expect(run.child.signals).toEqual(['SIGKILL']);
    expect(run.aborted).toBe(true);
    expect(run.texts).toEqual([]);
    expect(run.error).toBeNull();
    expect(run.result?.resultSubtype).toBe(CONTEXT_FULL_SUBTYPE);
  });
});

describe('createContextStop', () => {
  it('never throws: a kill and an abort that throw still leave a stop and a block answer', async () => {
    const fail = (): never => {
      throw new Error('no');
    };
    const stop = createContextStop({ kill: fail }, fail);
    await expect(stop.preCompactCallback(HOOK_INPUT, undefined, context)).resolves.toMatchObject({ decision: 'block' });
    expect(stop.stopped()).toContain('may still be running');
  });

  it('reads nothing from the input', async () => {
    const hostile = new Proxy({} as SdkPreCompactInput, {
      get: () => {
        throw new Error('read');
      },
    });
    const stop = createContextStop({ kill: () => 'killed' }, () => undefined);
    await expect(stop.preCompactCallback(hostile, undefined, context)).resolves.toMatchObject({ decision: 'block' });
  });

  it.each([
    ['killed', 'was ended at once'],
    ['already-gone', 'was ended at once'],
    ['killed-partly', 'may still be running'],
    ['not-owned', 'may still be running'],
    ['failed', 'may still be running'],
  ] as const)('a %s kill is reported as such, and a second stop does nothing', (outcome, text) => {
    let kills = 0;
    const stop = createContextStop({ kill: () => ((kills += 1), outcome) }, () => undefined);
    expect(stop.stopped()).toBeNull();
    stop.stop();
    stop.stop();
    expect(kills).toBe(1);
    expect(stop.stopped()).toContain(text);
  });
});
