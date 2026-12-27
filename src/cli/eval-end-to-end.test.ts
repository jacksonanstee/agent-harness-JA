import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakeChild, promptHookFirst } from '../../test/prompt-hook.js';
import type { GoldenScorecard } from '../eval/golden/scorecard-shape.js';
import type { QueryFn, SdkMessage, SpawnChildFn } from '../session/index.js';
import { runEval } from './eval-command.js';

// Issues #265 and #261: golden tasks through `runEval`, with the real runner, session, hooks and oracle. Only the SDK's
// `query` and the CLI process are stand-ins: the process goes in through the `spawnChild` seam.

const INIT = { type: 'system', subtype: 'init', session_id: 'sdk-1' } as SdkMessage;
const RESULT = { type: 'result', subtype: 'success', result: 'An agent harness runs a model with tools.', session_id: 'sdk-1', num_turns: 1, total_cost_usd: 0.01 } as SdkMessage;
const turn: QueryFn = () =>
  (async function* () {
    yield INIT;
    yield RESULT;
  })();

const tmp: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of tmp.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs `tasks` copies of one golden task. `scorecard` is null when none was written. */
async function evalGoldenTask(query: QueryFn, tasks = 1) {
  const root = mkdtempSync(join(tmpdir(), 'eval-e2e-'));
  tmp.push(root);
  const pack = join(root, 'pack');
  mkdirSync(pack);
  const golden = (name: string): string => fileURLToPath(new URL(`../../eval/golden/${name}`, import.meta.url));
  for (let i = 0; i < tasks; i += 1) {
    const id = i === 0 ? 'no-tools-needed' : `no-tools-needed-${i}`;
    writeFileSync(join(pack, `${id}.task.md`), readFileSync(golden('no-tools-needed.task.md'), 'utf8').replace('id: no-tools-needed', `id: ${id}`));
    copyFileSync(golden('no-tools-needed.oracle.mjs'), join(pack, `${id}.oracle.mjs`));
  }
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-not-a-key');
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'config'));
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const err: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => (err.push(String(chunk)), true));
  let queries = 0;
  const counted: QueryFn = (args) => ((queries += 1), query(args));
  const children: ReturnType<typeof fakeChild>[] = [];
  const spawnChild: SpawnChildFn = () => {
    const child = fakeChild();
    children.push(child);
    return child;
  };
  const out = join(root, 'out');
  const code = await runEval(
    { command: 'eval', taskDir: pack, challenge: false, maxTasks: tasks },
    { userDir: join(root, 'home'), evalOutDir: out, importSdk: async () => ({ query: counted }), spawnChild },
  );
  const [file] = existsSync(out) ? readdirSync(out) : [];
  const rows = file === undefined ? null : (JSON.parse(readFileSync(join(out, file), 'utf8')) as GoldenScorecard).rows;
  return { code, rows, children, queries, stderr: err.join('') };
}

describe('eval drives a task session through the harness spawn (#265)', () => {
  it('a golden task whose CLI runs the prompt hook scores as a pass: exit 0', async () => {
    const { code, rows, children } = await evalGoldenTask(promptHookFirst(turn));
    expect(rows).toMatchObject([{ id: 'no-tools-needed', pass: true, failureKind: null }]);
    expect(code).toBe(0);
    expect(children).toHaveLength(1);
    expect(children[0]?.signals).toEqual([]);
  });

  // #261: neither says anything about the task, and the next task's child would meet the same fault.
  it('a missed hook canary kills its process and stops the pack: no later task, no scorecard, exit 2', async () => {
    // Starts its "process" as the SDK does, then begins the turn without ever calling the prompt hook.
    const noHook: QueryFn = (args) => {
      // If the seam were dropped this would reach the real spawn: the command does not exist, and its error is heard.
      const child = args.options?.spawnClaudeCodeProcess?.({ command: 'harness-test-no-such-command', args: [], env: args.options.env ?? {}, signal: new AbortController().signal });
      child?.on('error', () => undefined);
      return turn(args);
    };
    const { code, rows, children, queries, stderr } = await evalGoldenTask(noHook, 3);
    expect({ code, rows, queries }).toEqual({ code: 2, rows: null, queries: 1 });
    expect(stderr).toMatch(/^eval stopped: hook canary missed: /m);
    expect(children.map((child) => child.signals)).toEqual([['SIGKILL']]);
  });

  it('a child the harness did not start stops the pack the same way', async () => {
    const { code, rows, children, queries, stderr } = await evalGoldenTask(turn, 3);
    expect({ code, rows, queries, children }).toEqual({ code: 2, rows: null, queries: 1, children: [] });
    expect(stderr).toMatch(/^eval stopped: child not owned: /m);
  });

  it('settings the CLI left out stop the pack the same way (ADR-0051)', async () => {
    const dropped: QueryFn = () =>
      (async function* () {
        yield INIT;
        yield { type: 'system', subtype: 'informational', tag: 'settings_not_in_effect', content: 'flag settings (permissions.deny): Expected array' } as SdkMessage;
        yield RESULT;
      })();
    const { code, rows, children, queries, stderr } = await evalGoldenTask(promptHookFirst(dropped), 3);
    expect({ code, rows, queries }).toEqual({ code: 2, rows: null, queries: 1 });
    expect(stderr).toMatch(/^eval stopped: settings not in effect: /m);
    expect(children.map((child) => child.signals)).toEqual([['SIGKILL']]);
  });

  it('control: an ordinary session error is that task\'s row, and the pack goes on: exit 1', async () => {
    let calls = 0;
    const firstFails: QueryFn = (args) => {
      calls += 1;
      if (calls === 1) throw new Error('SDK exploded');
      return promptHookFirst(turn)(args);
    };
    const { code, rows, queries } = await evalGoldenTask(firstFails, 3);
    expect(rows?.map((row) => row.failureKind).filter((kind) => kind !== null)).toEqual(['session-error']);
    expect(rows).toHaveLength(3);
    expect({ code, queries }).toEqual({ code: 1, queries: 3 });
  });
});
