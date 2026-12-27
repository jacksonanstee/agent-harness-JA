import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseArgs } from '../cli.js';
import { ARMS, reviewCapUsd, roundWorstCaseUsd } from '../eval/review-catch/index.js';
import type { CorpusItem, ReviewCatchScorecard } from '../eval/review-catch/index.js';
import type { QueryFn, QueryOptions, SdkMessage } from '../session/index.js';
import type { ChildOwner } from '../session/child-process.js';
import type { SdkSpawnedProcess } from '../session/types.js';
import { onHarnessEnd } from './interrupt.js';
import { buildReviewer, parseReviewCatchArgs, reviewToolDenial, runReviewCatchCommand } from './review-catch-command.js';
import type { ReviewCatchArgs } from './review-catch-command.js';
import { corpusProblems, openReviewTree } from './review-catch-tree.js';

const tmp: string[] = [];
const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'review-catch-test-')));
  tmp.push(dir);
  return dir;
};
let stdout = '';
let stderr = '';
beforeEach(() => {
  stdout = '';
  stderr = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((text) => ((stdout += String(text)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((text) => ((stderr += String(text)), true));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of tmp.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const args = (over: Partial<ReviewCatchArgs> = {}): ReviewCatchArgs => ({ command: 'review-catch', mode: 'pinned', items: null, samples: 1, maxTotalUsd: null, ...over });
const noSdk = vi.fn(() => Promise.reject(new Error('the SDK must not be loaded')));

/** A small repository with one bad commit, set up as a corpus the command can run. */
function fixtureRepo(): { repo: string; item: CorpusItem } {
  const repo = scratch();
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...a: string[]): string => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { env, encoding: 'utf8' }).trim();
  const put = (path: string, text: string): void => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  git('init', '-q');
  put('src/a.ts', 'one\n');
  git('add', '-A');
  git('commit', '-qm', 'first');
  put('src/a.ts', 'one\nbad\n');
  put('src/a.test.ts', 'a test\n');
  put('docs/x.md', 'a doc\n');
  for (const hidden of ['tasks/lessons.md', 'process/review.md', '.claude/x.json', 'docs/Lessons-learned.md', 'eval/review-catch/old.json']) put(hidden, 'THE ANSWER\n');
  git('add', '-A');
  git('commit', '-qm', 'second');
  const commit = git('rev-parse', 'HEAD');
  put('docs/decisions/later.md', 'THE ANSWER\n');
  git('add', '-A');
  git('commit', '-qm', 'later');
  const item: CorpusItem = { id: 'fixture-item', kind: 'defect', issue: 1, pr: 2, commit, defects: [{ id: 'd1', file: 'src/a.ts', startLine: 2, endLine: 2, classes: ['race'], fixedBy: ['abcdef1'], summary: 's' }] };
  put('eval/review-catch/corpus.json', JSON.stringify({ schemaVersion: 1, items: [item] }));
  return { repo, item };
}

const usage = (model: string, output = 1000) => ({ [model]: { inputTokens: 0, outputTokens: output, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0.02 } });
const FOUND = '```json\n{"findings":[{"file":"src/a.ts","startLine":2,"endLine":2,"class":"race","summary":"s"}]}\n```';
/** A fake SDK query that records its options and yields the messages `make` returns. */
function fakeQuery(make: (options: QueryOptions) => unknown[]): { query: QueryFn; seen: QueryOptions[] } {
  const seen: QueryOptions[] = [];
  const query: QueryFn = ({ options }) => {
    seen.push(options ?? {});
    return (async function* () {
      yield* make(options ?? {}) as SdkMessage[];
    })();
  };
  return { query, seen };
}
const success = (model: string, text = FOUND): unknown => ({ type: 'result', subtype: 'success', result: text, session_id: 's', num_turns: 2, total_cost_usd: 0.02, modelUsage: usage(model) });

describe('parseReviewCatchArgs', () => {
  it('is keyless unless --keyed is given, and is reached through `eval review-catch`', () => {
    expect(parseArgs(['eval', 'review-catch'])).toEqual({ ok: true, value: args() });
    expect(parseReviewCatchArgs(['--keyed', '--items', '1', '--samples', '2', '--max-total-usd', '11'])).toEqual({ ok: true, value: args({ mode: 'keyed', items: 1, samples: 2, maxTotalUsd: 11 }) });
    expect(parseReviewCatchArgs(['--dry-run'])).toMatchObject({ value: { mode: 'dry-run' } });
  });
  it.each([
    [['--keyed'], /needs --max-total-usd/],
    [['--keyed', '--max-total-usd', '0'], /greater than 0/],
    [['--keyed', '--max-total-usd'], /Missing value/],
    [['--keyed', '--dry-run', '--max-total-usd', '5'], /together/],
    [['--samples', '0'], /1 to 100/],
    [['--items', 'x'], /1 to 100/],
    [['--yes'], /Unexpected/],
  ])('refuses %j', (argv, message) => {
    const parsed = parseReviewCatchArgs(argv);
    expect(parsed.ok ? '' : parsed.error).toMatch(message);
  });
});

describe('what a run may spend', () => {
  it('with no key, --keyed runs nothing', async () => {
    const { repo } = fixtureRepo();
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    process.chdir(repo);
    try {
      expect(await runReviewCatchCommand(args({ mode: 'keyed', maxTotalUsd: 100 }), { importSdk: noSdk, evalOutDir: join(repo, 'out'), userDir: scratch() })).toBe(2);
    } finally {
      process.chdir(ROOT);
    }
    expect(stderr).toContain('ANTHROPIC_API_KEY is not set');
    expect(noSdk).not.toHaveBeenCalled();
  });

  it('the keyless default scores the pinned replies as expected, with a key set and no SDK', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-not-a-key');
    expect(await runReviewCatchCommand(args(), { importSdk: noSdk })).toBe(0);
    expect(noSdk).not.toHaveBeenCalled();
    expect(stdout).toContain('not model results');
    // Of 8 defects one is left out and one has the wrong class: 7 located, 6 caught, and one false alarm on a clean change.
    for (const model of ARMS) expect(stdout).toContain(`| ${model} | 9 | 7/8 | 6/8 | 1 | 1/2 | 0 |`);
  });
});

const ROOT = process.cwd();
describe('a whole keyed run over a fake SDK', () => {
  async function run(maxTotalUsd: number, make: (o: QueryOptions) => unknown[], mode: ReviewCatchArgs['mode'] = 'keyed', spawnChild?: () => SdkSpawnedProcess) {
    const { repo, item } = fixtureRepo();
    const fake = fakeQuery(make);
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-not-a-key');
    const out = join(repo, 'out');
    process.chdir(repo);
    let code: number;
    try {
      code = await runReviewCatchCommand(args({ mode, maxTotalUsd }), { importSdk: () => Promise.resolve({ query: fake.query }), evalOutDir: out, ...(spawnChild === undefined ? {} : { spawnChild }), userDir: scratch() });
    } finally {
      process.chdir(ROOT);
    }
    const files = existsSync(out) ? readdirSync(out) : [];
    const read = (end: string): string => readFileSync(join(out, files.find((f) => f.endsWith(end)) ?? ''), 'utf8');
    return { code, seen: fake.seen, files, read, item };
  }

  it('reviews on every arm in a fresh tree, prices from the harness table, and saves each row', async () => {
    const trees: string[][] = [];
    const { code, seen, read } = await run(100, (o) => {
      trees.push(readdirSync(o.cwd ?? ''));
      return [success(o.model ?? '')];
    });
    expect(code).toBe(0);
    expect(seen.map((o) => o.model)).toEqual([...ARMS]);
    expect(trees[0]).toEqual(['REVIEW.diff', 'docs', 'src']);
    for (const o of seen) {
      expect(o).toMatchObject({ tools: ['Read', 'Grep', 'Glob'], settingSources: [], settings: { disableAllHooks: true }, strictMcpConfig: true, skills: [], persistSession: false, effort: 'high' });
      expect(o.maxBudgetUsd).toBe(reviewCapUsd(o.model ?? ''));
      expect(existsSync(o.cwd ?? '')).toBe(false);
    }
    const card = JSON.parse(read('Z.json')) as ReviewCatchScorecard;
    // 1,000 output tokens at $40, $20 and $10 a million; the SDK's own $0.02 is not used.
    expect(card.arms.map((a) => [a.catches, a.costUsd])).toEqual([[1, 0.04], [1, 0.02], [1, 0.01]]);
    const log = read('.jsonl').trim().split('\n').map((l) => JSON.parse(l) as { started?: string; id?: string });
    expect(log.map((l) => l.started ?? l.id)).toEqual(ARMS.flatMap((m) => [`fixture-item/s1/${m}`, `fixture-item/s1/${m}`]));
  });

  it('ending the harness during a review kills that review and removes its tree', async () => {
    const kill = vi.fn(() => true);
    // A stand-in for the CLI: no process id, so nothing real can be signalled.
    const child = Object.assign(new EventEmitter(), { killed: false, exitCode: null, signalCode: null, kill }) as unknown as SdkSpawnedProcess;
    let treeLeft: boolean | null = null;
    const { read } = await run(100, (o) => {
      if (treeLeft === null) {
        o.spawnClaudeCodeProcess?.({} as never);
        process.listeners('exit').at(-1)?.(0);
        treeLeft = existsSync(o.cwd ?? '');
      }
      return [success(o.model ?? '')];
    }, 'keyed', () => child);
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    expect(treeLeft).toBe(false);
    expect(stderr).toContain('stopped during a review');
    expect(read('.jsonl').split('\n')[0]).toContain('"worstCaseUsd":8.08');
  });

  it('a budget under one round starts no review: exit 1', async () => {
    const { code, seen } = await run(roundWorstCaseUsd() - 0.01, (o) => [success(o.model ?? '')]);
    expect(code).toBe(1);
    expect(seen).toEqual([]);
    expect(stdout).toContain('Stopped early: budget');
  });

  it('--dry-run prints the plan and the worst case, and calls nothing', async () => {
    const { code, seen, files } = await run(5, () => [], 'dry-run');
    expect([code, seen, files]).toEqual([0, [], []]);
    expect(stdout).toContain('Nothing was run or spent');
    expect(stdout).toContain(`Worst case for the plan: $12.57`);
  });
});

describe('buildReviewer', () => {
  const request = { model: 'claude-opus-5-6', prompt: 'p', tree: '/tree', maxTurns: 5, capUsd: 1 };
  const review = (make: (o: QueryOptions) => unknown[]) => buildReviewer(fakeQuery(make).query)(request);

  it.each([
    ['an API error', [{ type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key' }], /Invalid API key/],
    ['a crash', [{ type: 'result', subtype: 'error_during_execution' }], /error_during_execution/],
    ['no result', [], /no result/],
    ['tools that ran past the hook', [{ type: 'assistant', message: { content: [{ type: 'tool_use' }] } }, success(request.model)], /without calling the read limit hook/],
  ])('%s is a failed review, not a missed defect', async (_name, messages, error) => {
    await expect(review(() => messages)).rejects.toThrow(error);
  });

  it('the CLI offering any other tool fails the review and kills the child', async () => {
    const kill = vi.fn(() => 'killed' as const);
    const owner: ChildOwner = { spawn: () => { throw new Error('no child'); }, owned: () => true, kill, stderrTail: async () => '' };
    const run = (tools: string[]) => buildReviewer(fakeQuery(() => [{ type: 'system', subtype: 'init', tools }, success(request.model)]).query, () => owner)(request);
    await expect(run(['Read', 'Grep', 'Glob', 'mcp__mail__send'])).rejects.toThrow(/offered other tools: mcp__mail__send/);
    expect(kill).toHaveBeenCalled();
    expect((await run(['Glob', 'Grep', 'Read'])).rightModel).toBe(true);
  });

  it.each([
    ['the dollar cap', 'error_max_budget_usd', { subtype: 'error_max_budget_usd' }],
    ['the turn cap', 'error_max_turns', { subtype: 'error_max_turns' }],
    // The CLI's own shape for a full context: success, is_error and a terminal reason.
    ['a full context', 'error_context_full', { subtype: 'success', is_error: true, result: 'Prompt is too long', terminal_reason: 'prompt_too_long' }],
  ])('%s is a review with no answer, still priced', async (_name, subtype, fields) => {
    expect(await review(() => [{ type: 'result', ...fields, total_cost_usd: 0.02, modelUsage: usage(request.model) }])).toMatchObject({ text: null, subtype, pricedCostUsd: 0.02, rightModel: true });
  });

  it('spots an answer from another model, by its usage or by the fallback notice', async () => {
    expect((await review(() => [success('claude-sonnet-5-6')])).rightModel).toBe(false);
    expect((await review(() => [{ type: 'system', subtype: 'model_refusal_fallback' }, success(request.model)])).rightModel).toBe(false);
    expect((await review(() => [success(`${request.model}-20261201`)])).rightModel).toBe(true);
  });
});

describe('reviewToolDenial', () => {
  const tree = scratchTree();
  it.each([
    ['Read', { file_path: 'src/a.ts' }],
    ['Read', { file_path: join(tree, 'src/a.ts') }],
    ['Grep', { pattern: '/etc/.*\\.\\.' }],
    ['Glob', { pattern: 'src/**/*.ts' }],
  ])('allows %s %j', (tool, input) => expect(reviewToolDenial(tree, tool, input)).toBeNull());
  it.each([
    ['Read', { file_path: '/etc/hosts' }],
    ['Read', { file_path: '../other/a.ts' }],
    ['Read', { file_path: `${tree}-other/a.ts` }],
    ['Read', {}],
    ['Grep', { pattern: 'x', path: '/' }],
    ['Glob', { pattern: 'x', path: '..' }],
    ['Glob', { pattern: '/Users/**' }],
    ['Glob', { pattern: 'src/../../**' }],
    ['Glob', { pattern: '{a,../b}' }],
    ['Grep', { pattern: 'x', path: '~' }],
    ['Glob', { pattern: 'x', path: '~/x' }],
    ['Read', { file_path: ' /etc/hosts' }],
    ['Bash', { command: 'ls' }],
  ])('refuses %s %j', (tool, input) => expect(reviewToolDenial(tree, tool, input)).not.toBeNull());
});
describe('a link in the tree', () => {
  it('is followed before the check, for a file and for a folder', () => {
    const tree = scratch();
    const outside = scratch();
    writeFileSync(join(outside, 'x.ts'), '');
    symlinkSync(outside, join(tree, 'link'));
    expect(reviewToolDenial(tree, 'Read', { file_path: 'link/x.ts' })).not.toBeNull();
    expect(reviewToolDenial(tree, 'Grep', { pattern: 'x', path: join(tree, 'link') })).not.toBeNull();
  });
});

// The handler's source, compiled here, so a plain Node process can load it with no build.
const HANDLER_MODULE = `data:text/javascript,${encodeURIComponent(ts.transpileModule(readFileSync(new URL('./interrupt.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText)}`;

describe('the harness ending during a review', () => {
  // A real process that holds a real child, ended by a real signal: only the child it started may be killed.
  it.each([['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]] as const)('%s kills the child, runs the cleanup and exits %i', async (signal, code) => {
    const parent = spawn(process.execPath, ['--input-type=module', '-e', `
      import { spawn } from 'node:child_process';
      const { onHarnessEnd } = await import(${JSON.stringify(HANDLER_MODULE)});
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
      onHarnessEnd(() => { child.kill('SIGKILL'); process.stdout.write('cleaned\\n'); });
      process.stdout.write(child.pid + '\\n');
      setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    const ready = new Promise<void>((done) => parent.stdout.on('data', (d) => ((out += String(d)), done())));
    await ready;
    const pid = Number(out.trim());
    parent.kill(signal);
    expect(await new Promise((done) => parent.once('close', (exit) => done(exit)))).toBe(code);
    expect(out).toContain('cleaned');
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
  });

  it('an uninstall leaves no listener behind', () => {
    const count = (): number[] => (['SIGINT', 'SIGTERM', 'SIGHUP', 'exit'] as const).map((e) => process.listenerCount(e as 'exit'));
    const before = count();
    const uninstall = onHarnessEnd(() => undefined);
    expect(count()).toEqual(before.map((n) => n + 1));
    uninstall();
    expect(count()).toEqual(before);
  });
});
function scratchTree(): string {
  return join(realpathSync(tmpdir()), 'review-abc');
}

describe('the tree a reviewer sees', () => {
  it('holds the reviewed commit and its diff, and nothing that gives the answer away', () => {
    const { repo, item } = fixtureRepo();
    const tree = openReviewTree(repo, item);
    try {
      const files = (readdirSync(tree.path, { recursive: true }) as string[]).sort();
      expect(files).toEqual(['REVIEW.diff', 'docs', 'docs/x.md', 'src', 'src/a.test.ts', 'src/a.ts']);
      const diff = readFileSync(join(tree.path, 'REVIEW.diff'), 'utf8');
      expect(diff).toContain('+bad');
      expect(diff).not.toMatch(/ANSWER|a test|a doc/);
      expect(tree.path).not.toContain('fixture');
    } finally {
      tree.close();
    }
    expect(existsSync(tree.path)).toBe(false);
  });

  it('a missing commit, file or line is named before anything runs', () => {
    const { repo, item } = fixtureRepo();
    const defect = item.defects[0]!;
    expect(corpusProblems(repo, [item])).toEqual([]);
    expect(corpusProblems(repo, [{ ...item, commit: 'f'.repeat(40) }])[0]).toContain('git fetch origin refs/pull/2/head');
    expect(corpusProblems(repo, [{ ...item, defects: [{ ...defect, file: 'nope.ts' }, { ...defect, endLine: 99 }] }])).toHaveLength(2);
  });
});
