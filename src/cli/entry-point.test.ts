import { spawn } from 'node:child_process';
import type { SpawnOptions } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createTelemetryStore, openTelemetryDatabase } from '../telemetry/index.js';
import { HELP, USAGE } from './shared.js';

// The command line as a real process. The source is compiled here, so the test needs no build and cannot pass on a stale one.
const REPO = fileURLToPath(new URL('../..', import.meta.url));
const ROWS = 3000;
let root = '';
let cli = '';
let db = '';

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'entry-point-'))); // macOS: the temporary folder is itself behind a symlink
  const src = join(REPO, 'src');
  for (const name of readdirSync(src, { recursive: true }) as string[]) {
    if (!/\.(ts|json)$/.test(name) || name.endsWith('.test.ts')) continue;
    const out = join(root, 'dist', name.replace(/\.ts$/, '.js'));
    const text = readFileSync(join(src, name), 'utf8');
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, name.endsWith('.json') ? text : ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
  }
  cpSync(join(REPO, 'package.json'), join(root, 'package.json'));
  symlinkSync(join(REPO, 'node_modules'), join(root, 'node_modules'));
  mkdirSync(join(root, 'home'));
  cli = join(root, 'dist', 'cli.js');
  db = join(root, 't.db');
  const handle = openTelemetryDatabase({ path: db });
  const store = createTelemetryStore(handle);
  for (let ts = 0; ts < ROWS; ts += 1) {
    store.record({ type: 'tool-trace', sessionId: 's1', turnId: 't1', ts, payload: { tool: 'Read', phase: 'post-tool', resultSummary: 'x'.repeat(200) } });
  }
  handle.close();
}, 120_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Ended { code: number | null; stdout: string; stderr: string }
/** Runs node on `file` (or with that node option first). `leaves-early` is `| head`; `gone` is `| true`, a stdout nobody reads from the start. */
function run(file: string, args: string[], reader: 'stays' | 'leaves-early' | 'gone' = 'stays', extra: SpawnOptions = {}): Promise<Ended> {
  const options: SpawnOptions = { stdio: ['ignore', 'pipe', 'pipe'], ...extra, env: { PATH: process.env.PATH, HOME: join(root, 'home'), ...extra.env } };
  const child = spawn(process.execPath, [file, ...args], options);
  if (reader === 'gone') child.stdout?.destroy();
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk) => {
    stdout += String(chunk);
    if (reader === 'leaves-early') child.stdout?.destroy();
  });
  child.stderr?.on('data', (chunk) => (stderr += String(chunk)));
  return new Promise((done) => child.once('close', (code) => done({ code, stdout, stderr })));
}

describe('the command line started as npm starts it', () => {
  it('runs through a symlink, as npx and a global install do', async () => {
    const link = join(root, 'agent-harness-ja');
    symlinkSync(cli, link);
    const ended = await run(link, ['no-such-command']);
    expect(ended.stderr).toContain("Unknown command 'no-such-command'");
    expect(ended.code).toBe(2);
  });

  it('runs when the file is named without its extension', async () => {
    expect((await run(cli.replace(/\.js$/, ''), ['no-such-command'])).code).toBe(2);
  });

  it('runs from a linked folder when node is told to keep links as they are', async () => {
    symlinkSync(join(root, 'dist'), join(root, 'linked'));
    expect((await run('--preserve-symlinks-main', [join(root, 'linked', 'cli.js'), 'no-such-command'])).code).toBe(2);
  });

  it('does nothing when it is imported', async () => {
    const importer = join(root, 'importer.mjs');
    writeFileSync(importer, "process.argv[1] = '/no/such/file'; await import('./dist/cli.js'); console.log('imported');");
    expect(await run(importer, ['no-such-command'])).toEqual({ code: 0, stdout: 'imported\n', stderr: '' });
  });
});

describe('output to a pipe', () => {
  it('is written out in full before the process ends', async () => {
    const ended = await run(cli, ['telemetry', 'export', '--db', db]);
    expect(ended.code).toBe(0);
    expect(ended.stdout.length).toBeGreaterThan(65_536 * 4);
    expect(ended.stdout.endsWith('\n')).toBe(true);
    expect(ended.stdout.trimEnd().split('\n')).toHaveLength(ROWS);
  });

  it('a reader that goes away early (`| head`) leaves the exit code alone, with no stack trace', async () => {
    const ended = await run(cli, ['telemetry', 'export', '--db', db], 'leaves-early');
    expect(ended).toMatchObject({ code: 0, stderr: '' });
  });

  it('the same when stderr is slower than the news that the reader has gone', async () => {
    const slow = `data:text/javascript,${encodeURIComponent('const w=process.stderr.write.bind(process.stderr);process.stderr.write=(t,done)=>w(t,()=>setTimeout(()=>done?.(),200))')}`;
    expect(await run('--import', [slow, cli, 'telemetry', 'export', '--db', db], 'leaves-early')).toMatchObject({ code: 0, stderr: '' });
  });

  it('a reader that was never there keeps the exit code too, with no stack trace', async () => {
    expect(await run(cli, ['telemetry', 'export', '--db', db], 'gone')).toMatchObject({ code: 0, stderr: '' });
  });

  it('the same for stderr: a refusal still exits 2', async () => {
    const child = spawn(process.execPath, [cli, 'no-such-command'], { stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH, HOME: join(root, 'home') } });
    child.stderr?.destroy();
    expect(await new Promise((done) => child.once('close', done))).toBe(2);
  });

  it('any other write error is still reported, and exits 1', async () => {
    const full = `data:text/javascript,${encodeURIComponent("process.stdout.write=()=>{process.nextTick(()=>process.stdout.emit('error',Object.assign(new Error('disk full'),{code:'ENOSPC'})));return true}")}`;
    const ended = await run('--import', [full, cli, 'telemetry', 'export', '--db', db]);
    expect(ended.code).toBe(1);
    expect(ended.stderr).toContain('disk full');
  });

  it('a long error is written out in full, and the exit code is kept', async () => {
    // Over the 64 KB a pipe holds, under the 128 KB Linux allows one argument.
    const ended = await run(cli, ['x'.repeat(120_000)]);
    expect(ended.code).toBe(2);
    expect(ended.stderr.endsWith('\n')).toBe(true);
    expect(ended.stderr.length).toBeGreaterThan(120_000);
  });

  it('a command that throws prints its one line and exits 1', async () => {
    const file = join(root, 'not-a-folder');
    writeFileSync(file, '');
    const ended = await run(cli, ['telemetry', 'export', '--db', join(file, 'x.db')]);
    expect(ended.code).toBe(1);
    expect(ended.stderr).toMatch(/^error: .+\n$/);
  });
});

describe('run, when nobody reads the answer any more', () => {
  const TURNS = 60;
  const WAIT = 'setInterval(() => {}, 1000)';
  /** The real entry point over a stand-in SDK: it starts a process (one that only waits), then "spends" one turn every 50 ms, writing each to a file. */
  async function paidRun(name: string, reader: 'stays' | 'leaves-early' | 'gone', script = WAIT, flags: string[] = []): Promise<Ended & { turns: number; childAlive: boolean }> {
    const dir = join(root, name);
    mkdirSync(dir);
    const sdk = join(dir, 'sdk.mjs');
    writeFileSync(sdk, `
      import { appendFileSync, writeFileSync } from 'node:fs';
      export async function* query({ prompt, options }) {
        const signal = options.abortController.signal;
        const child = options.spawnClaudeCodeProcess({ command: process.execPath, args: ['-e', ${JSON.stringify(script)}], env: process.env, signal });
        child.on('error', () => undefined); // as the SDK does: an aborted signal is reported here
        writeFileSync('child.pid', String(child.pid ?? ''));
        for (const m of options.hooks.UserPromptSubmit) for (const cb of m.hooks) await cb({ hook_event_name: 'UserPromptSubmit', prompt }, undefined, { signal });
        yield { type: 'system', subtype: 'init', session_id: 's', tools: [], agents: [] };
        for (let i = 0; i < ${TURNS}; i += 1) {
          await new Promise((done) => setTimeout(done, 50));
          if (signal.aborted) {
            yield { type: 'assistant', message: { content: [{ type: 'text', text: 'last words' }] } }; // a second failed print
            await new Promise((done) => setTimeout(done, 50));
            child.kill('SIGTERM');
            throw new Error('aborted by user');
          }
          appendFileSync('turns', 'x');
          yield { type: 'assistant', message: { content: [{ type: 'text', text: 'turn ' + i }] } };
        }
        child.kill('SIGTERM');
        yield { type: 'result', subtype: 'success', result: 'done', session_id: 's', num_turns: ${TURNS}, total_cost_usd: 1 };
      }`);
    const loader = `export const resolve = (s, c, next) => (s === '@anthropic-ai/claude-agent-sdk' ? { url: ${JSON.stringify(pathToFileURL(sdk).href)}, shortCircuit: true } : next(s, c));`;
    const register = `import { register } from 'node:module'; register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(loader)}`)});`;
    const args = [`data:text/javascript,${encodeURIComponent(register)}`, cli, 'run', 'hi', '--db', join(dir, 'run.db'), ...flags];
    const ended = await run('--import', args, reader, { cwd: dir, env: { ANTHROPIC_API_KEY: 'dummy' } });
    const pid = Number(readFileSync(join(dir, 'child.pid'), 'utf8'));
    let childAlive = pid > 0;
    // On a busy computer a stopped child needs a moment to go; one that was not stopped waits for ever.
    for (const end = Date.now() + 5_000; childAlive && Date.now() < end; await new Promise((done) => setTimeout(done, 20))) {
      try {
        process.kill(pid, 0);
      } catch {
        childAlive = false;
      }
    }
    return { ...ended, turns: readFileSync(join(dir, 'turns'), 'utf8').length, childAlive };
  }

  it('a reader that stays gets every turn, and the run exits 0', async () => {
    const ended = await paidRun('stays', 'stays');
    expect(ended).toMatchObject({ code: 0, turns: TURNS });
    expect(ended.stdout).toContain(`turn ${TURNS - 1}`);
    expect(ended.stderr).not.toContain('stdout was closed');
  }, 30_000);

  // Without the block, which would refuse the signal by itself.
  it('a program the agent starts cannot open a debugger in the harness with SIGUSR1', async () => {
    const script = `process.kill(process.ppid, 'SIGUSR1'); require('node:fs').writeFileSync('signalled', ''); ${WAIT}`;
    const ended = await paidRun('signal', 'stays', script, ['--no-claude-files-block']);
    expect(readdirSync(join(root, 'signal'))).toContain('signalled');
    expect(ended).toMatchObject({ code: 0, turns: TURNS });
    expect(ended.stderr).not.toMatch(/debugger/iu);
  }, 30_000);

  it.each(['leaves-early', 'gone'] as const)('%s: the run stops instead of spending on to its cap, says so, and exits 141', async (reader) => {
    const ended = await paidRun(reader, reader);
    expect(ended.code).toBe(141);
    expect(ended.turns).toBeLessThan(TURNS / 2);
    expect(ended.childAlive).toBe(false);
    expect(ended.stderr.match(/\[harness\] stdout was closed, so the run is being stopped/g)).toHaveLength(1);
    expect(ended.stderr).toContain('[harness] interrupted: the run was stopped; its turn-cost row is recorded');
    expect(ended.stderr).not.toMatch(/^error:|at .*cli\.js/m);
  }, 30_000);
});

describe('help', () => {
  it.each(['--help', '-h', 'help'])('%s prints the usage on stdout and exits 0', async (word) => {
    expect(HELP.startsWith(`${USAGE}\n`)).toBe(true);
    expect(await run(cli, [word])).toEqual({ code: 0, stdout: `${HELP}\n`, stderr: '' });
  });
});

describe('--version', () => {
  it('prints only the version from package.json, from any folder, with no API key', async () => {
    const { version } = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { version: string };
    expect(await run(cli, ['--version'], 'stays', { cwd: join(root, 'home') })).toEqual({ code: 0, stdout: `${version}\n`, stderr: '' });
  });

  it('is listed in the usage text', () => {
    expect(USAGE).toContain('agent-harness-ja --version');
  });
});
