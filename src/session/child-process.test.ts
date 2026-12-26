
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it } from 'vitest';

import { createChildOwner, parsePsTable, PS_TIMEOUT_MS, readProcessTable, spawnChildProcess, STDERR_LINE_TOO_LONG, STDERR_TAIL_MAX_BYTES, stderrTailOf, stopTargets, withStderrTail } from './child-process.js';
import type { ChildOwner, ProcRow } from './child-process.js';
import type { SdkSpawnedProcess, SdkSpawnOptions } from './types.js';

// Issue #251, owner ruling 20/11/2026. The harness starts the bundled CLI itself, through the SDK's
// `spawnClaudeCodeProcess` option, so that it holds the process and can kill it without being told
// an id. These tests cover the spawn function and the owner; `hook-canary.test.ts` covers when the
// session kills.

const children: ChildProcess[] = [];
// Every test that kills a real process uses guardedOwner(), never the real stop seams. The stop signals what the
// process table says; a broken stopTargets (a mutation run plants one) can target every process the user owns, and on
// 21/12/2026 one did: mutant 3 of the #269 run SIGKILLed the user's apps, twice. The guard lets a signal through only
// to a direct child of a process this file started (or its group); anything else is refused and fails the test.
const started = new Set<number>();
const refused: number[] = [];
// `ps` can miss PS_TIMEOUT_MS on a loaded machine; a reader that always fails still fails.
const tableUnderLoad = (): readonly ProcRow[] | null => readProcessTable() ?? readProcessTable() ?? readProcessTable();
function guardedOwner(): ChildOwner {
  let table: readonly ProcRow[] | null = null;
  return createChildOwner(
    (o) => {
      const child = spawnChildProcess(o);
      if (child.pid !== undefined) started.add(child.pid);
      return child;
    },
    {
      readTable: () => (table = tableUnderLoad()),
      signalPid: (pid, signal) => guardedSignal(table, pid, signal),
    },
  );
}
function guardedSignal(table: readonly ProcRow[] | null, pid: number, signal: NodeJS.Signals): void {
  if (!(table ?? []).some((r) => r.pid === Math.abs(pid) && started.has(r.ppid))) {
    refused.push(pid);
    throw Object.assign(new Error(`test guard refused to signal ${pid}`), { code: 'EPERM' });
  }
  process.kill(pid, signal);
}
afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  expect(refused.splice(0), 'the stop tried to signal a process outside this test').toEqual([]);
});

describe('the test guard: a real stop in these tests can only reach what the tests started', () => {
  it.skipIf(process.platform === 'win32')('refuses a process the tests did not start, and it stays alive', async () => {
    const stranger = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
    children.push(stranger);
    await new Promise((r) => setTimeout(r, 100));
    const table = tableUnderLoad();
    expect(table?.some((r) => r.pid === stranger.pid)).toBe(true);
    for (const target of [stranger.pid as number, -(stranger.pid as number)]) {
      expect(() => guardedSignal(table, target, 'SIGKILL')).toThrow('test guard refused');
    }
    expect(refused.splice(0)).toEqual([stranger.pid, -(stranger.pid as number)]);
    expect(stranger.exitCode === null && stranger.signalCode === null).toBe(true);
  });
});
const exitOf = (child: { once(event: 'exit', l: (code: number | null, signal: NodeJS.Signals | null) => void): void }) =>
  new Promise<NodeJS.Signals | number | null>((resolve) => child.once('exit', (code, signal) => resolve(signal ?? code)));
/** Resolves once the child has written to stderr: a fixed wait is too short for a node start on a loaded machine. */
const wrote = (child: unknown) => new Promise<void>((resolve) => (child as ChildProcess).stderr?.once('data', () => resolve()));
const options = (over: Partial<SdkSpawnOptions> = {}): SdkSpawnOptions => ({
  command: process.execPath,
  args: ['-e', 'setInterval(() => {}, 1000)'],
  env: { PATH: process.env['PATH'] },
  signal: new AbortController().signal,
  ...over,
});

interface Stub extends SdkSpawnedProcess {
  sent: NodeJS.Signals[];
}
function stub(over: Partial<{ exitCode: number | null; signalCode: NodeJS.Signals | null; kill: (signal: NodeJS.Signals) => boolean; pid: number }> = {}): Stub {
  const sent: NodeJS.Signals[] = [];
  return {
    sent,
    ...(over.pid === undefined ? {} : { pid: over.pid }),
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    killed: false,
    exitCode: over.exitCode ?? null,
    signalCode: over.signalCode ?? null,
    kill: (signal) => {
      sent.push(signal);
      return over.kill === undefined ? true : over.kill(signal);
    },
    on: () => undefined,
    once: () => undefined,
    off: () => undefined,
  };
}

describe('spawnChildProcess: the harness starts the CLI itself', () => {
  it('starts the command with the arguments, the working directory and exactly the environment it is given', async () => {
    const child = spawnChildProcess(
      options({ args: ['-e', 'process.stdout.write(JSON.stringify([process.argv.slice(1), process.cwd(), process.env.PROBE_ONLY, process.env.HOME ?? null]))', 'a', 'b'], cwd: '/', env: { PROBE_ONLY: 'yes' } }),
    ) as unknown as ChildProcess;
    children.push(child);
    let out = '';
    child.stdout?.on('data', (chunk: Buffer) => (out += chunk.toString()));
    await exitOf(child);
    expect(JSON.parse(out)).toEqual([['a', 'b'], '/', 'yes', null]);
  });

  it('gives the SDK a stdin and a stdout pipe', () => {
    const child = spawnChildProcess(options()) as unknown as ChildProcess;
    children.push(child);
    expect(child.stdin).not.toBeNull();
    expect(child.stdout).not.toBeNull();
  });

  it("passes the SDK's signal on: aborting it ends the child", async () => {
    const controller = new AbortController();
    const child = spawnChildProcess(options({ signal: controller.signal })) as unknown as ChildProcess;
    children.push(child);
    child.on('error', () => undefined);
    const exit = exitOf(child);
    controller.abort();
    await expect(exit).resolves.toBe('SIGTERM');
  });
});

/** Runs `script` under node through the harness's spawn function and waits for it to end. */
async function ran(script: string) {
  const child = spawnChildProcess(options({ args: ['-e', script] }));
  children.push(child as unknown as ChildProcess);
  const ended = await exitOf(child);
  return { child, ended };
}

describe("the child's stderr: drained as it comes, the last whole lines kept (#251, owner rulings 20/11/2026)", () => {
  /** `count` numbered lines of 10 bytes each (`L0000000n\n`), then exit with `code`. */
  const lines = (count: number, code: number): string =>
    `let n = 0; const go = () => { if (n === ${count}) return process.exit(${code}); process.stderr.write('L' + String(n++).padStart(8, '0') + '\\n', go); }; go();`;

  it('a child that writes far more to stderr than a pipe holds still finishes: the pipe is drained whether or not anything fails', async () => {
    // 2 MiB in one write; an unread pipe holds about 64 KiB, and the child would block on the write for ever.
    const { child, ended } = await ran("process.stderr.write(('y'.repeat(1023) + '\\n').repeat(2048), () => process.exit(0))");
    expect(ended).toBe(0);
    // 1,024-byte lines: the cut falls exactly on a line break, so the four last lines are kept whole.
    expect(Buffer.byteLength(await stderrTailOf(child))).toBe(STDERR_TAIL_MAX_BYTES);
  }, 10_000);

  it('keeps what a child wrote when it is under the cap, whole, the first line included', async () => {
    const { child } = await ran("process.stderr.write('first line\\nsecond line\\n', () => process.exit(3))");
    expect(await stderrTailOf(child)).toBe('first line\nsecond line\n');
  });

  it('exactly the cap, never cut, is kept whole too', async () => {
    const { child } = await ran(`process.stderr.write('a'.repeat(${STDERR_TAIL_MAX_BYTES - 1}) + '\\n', () => process.exit(1))`);
    expect(await stderrTailOf(child)).toBe(`${'a'.repeat(STDERR_TAIL_MAX_BYTES - 1)}\n`);
  });

  it('keeps writes that arrive apart, joined in order', async () => {
    const { child } = await ran("process.stderr.write('one,'); setTimeout(() => process.stderr.write('two,'), 60); setTimeout(() => process.stderr.write('three', () => process.exit(1)), 120);");
    expect(await stderrTailOf(child)).toBe('one,two,three');
  });

  it('keeps the LAST lines, not the first, and never more than the cap', async () => {
    const { child } = await ran(lines(2000, 1));
    const tail = await stderrTailOf(child);
    expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(STDERR_TAIL_MAX_BYTES);
    expect(Buffer.byteLength(tail)).toBeGreaterThan(STDERR_TAIL_MAX_BYTES - 20);
    expect(tail.endsWith('L00001999\n')).toBe(true);
    expect(tail).not.toContain('L00000000');
  });

  it('once it has had to cut, it drops the partial first line: the tail starts on a whole line', async () => {
    // 10-byte lines and one extra byte in front, so the cut at 4,096 bytes lands inside a line.
    const { child } = await ran(`process.stderr.write('#', () => { ${lines(1000, 1)} })`);
    const tail = await stderrTailOf(child);
    expect(tail).toMatch(/^(L\d{8}\n)+$/);
    expect(tail.split('\n').filter((line) => line !== '').every((line) => line.length === 9)).toBe(true);
  });

  it('a secret that straddles the cut is not left as a fragment: its line is the partial one, and it goes', async () => {
    // The security review's case: 20 characters of the key fall outside the kept bytes, 88 inside.
    const script = "const sk = 'sk-ant-' + 'api03-' + 'Z'.repeat(95); const after = ' rejected\\n' + 'n'.repeat(4096 - 88 - 10 - 1) + '\\n'; process.stderr.write('x'.repeat(9000) + '\\n' + sk + after, () => process.exit(9));";
    const { child } = await ran(script);
    const tail = await stderrTailOf(child);
    expect(tail).not.toContain('ZZZZ');
    expect(tail).not.toContain('rejected');
    expect(tail).toMatch(/^n+\n$/);
  });

  it('a cut inside a multi-byte character does not throw and leaves no broken character', async () => {
    // 3 bytes each, 20 to a line: 61-byte lines, so the cut lands inside a character.
    const { child } = await ran("process.stderr.write(('\\u20ac'.repeat(20) + '\\n').repeat(300), () => process.exit(1))");
    const tail = await stderrTailOf(child);
    expect(tail).not.toContain('�');
    expect(tail).toMatch(/^(€{20}\n)+$/u);
  });

  it('one line longer than the cap cannot be shown in part, so a fixed note stands in for it', async () => {
    const { child } = await ran("process.stderr.write('SECRET-HEAD' + 'm'.repeat(20000) + 'TAIL-END', () => process.exit(1))");
    const tail = await stderrTailOf(child);
    expect(tail).toBe(STDERR_LINE_TOO_LONG);
    expect(tail).not.toContain('TAIL-END');
  });

  it.each([
    ['a line feed', '\\n'],
    ['a carriage return and line feed', '\\r\\n'],
  ])('one over-long line that ends in %s gives the note too, not an empty tail', async (_name, ending) => {
    const { child } = await ran(`process.stderr.write('m'.repeat(9000) + 'TAIL-END${ending}', () => process.exit(1))`);
    expect(await stderrTailOf(child)).toBe(STDERR_LINE_TOO_LONG);
  });

  it('a cut that lands exactly on a line break drops nothing: the first kept line is a whole one', async () => {
    // The kept 4,096 bytes are exactly one line and its break; the byte before them is the break of the line before.
    const { child } = await ran(`process.stderr.write('a'.repeat(9000) + '\\n' + 'b'.repeat(${STDERR_TAIL_MAX_BYTES - 1}) + '\\n', () => process.exit(1))`);
    expect(await stderrTailOf(child)).toBe(`${'b'.repeat(STDERR_TAIL_MAX_BYTES - 1)}\n`);
  });

  it('a cut one byte later than that is inside the line, and the line goes', async () => {
    const { child } = await ran(`process.stderr.write('a'.repeat(9000) + '\\n' + 'b'.repeat(${STDERR_TAIL_MAX_BYTES}) + '\\nlast\\n', () => process.exit(1))`);
    expect(await stderrTailOf(child)).toBe('last\n');
  });

  it('the cap is 4 KiB', () => {
    expect(STDERR_TAIL_MAX_BYTES).toBe(4096);
  });

  it('a process the harness did not start through its own spawn function has no tail', async () => {
    expect(await stderrTailOf(stub())).toBe('');
  });

  it('lets go of the pipe once the child has exited, though a process the child left behind still holds it open', async () => {
    // The security review's case: the grandchild inherits stderr and outlives the child by seconds.
    const child = spawnChildProcess(options({ command: '/bin/sh', args: ['-c', 'echo before >&2; sleep 4 & exit 0'] })) as unknown as ChildProcess;
    children.push(child);
    const started = Date.now();
    await exitOf(child);
    expect(await stderrTailOf(child as never)).toBe('before\n');
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(child.stderr?.destroyed).toBe(true);
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it('bytes that arrive just after the exit are still kept: the pipe is given a short while before it is destroyed', { retry: 2 }, async () => {
    // The retry is for a starved machine that misses the 250 ms; a pipe destroyed at the exit fails every try.
    // The writer waits until node has reaped its parent, so `late` always comes after the exit. It starts no other
    // program (a `sleep` could miss the 250 ms wait on a loaded machine).
    const child = spawnChildProcess(options({ command: '/bin/sh', args: ['-c', '(while kill -0 $$ 2>/dev/null; do :; done; echo late >&2) & echo early >&2; exit 0'] })) as unknown as ChildProcess;
    children.push(child);
    await exitOf(child);
    expect(await stderrTailOf(child as never)).toBe('early\nlate\n');
  });

  it('a second error on the stderr stream does not throw: the listener stays', () => {
    const child = spawnChildProcess(options()) as unknown as ChildProcess;
    children.push(child);
    expect(() => {
      child.stderr?.emit('error', new Error('first'));
      child.stderr?.emit('error', new Error('second'));
    }).not.toThrow();
  });
});

describe('withStderrTail: the tail goes on the error the SDK threw', () => {
  it('appends the tail to the message of the same error object, trimmed', () => {
    const error = new Error('Claude Code process exited with code 1');
    expect(withStderrTail(error, '  boom\n')).toBe(error);
    expect(error.message).toBe('Claude Code process exited with code 1. stderr: boom');
  });

  it.each(['', ' \n '])('leaves the error alone when the tail is %j', (tail) => {
    const error = new Error('exited');
    expect(withStderrTail(error, tail)).toBe(error);
    expect(error.message).toBe('exited');
  });

  it.each([
    ['a message that cannot be written', (e: Error) => Object.defineProperty(e, 'message', { value: 'fixed', writable: false })],
    ['a frozen error', (e: Error) => Object.freeze(e)],
    ['a message setter that throws', (e: Error) => Object.defineProperty(e, 'message', { get: () => 'got', set: () => { throw new Error('no'); } })],
  ])('never throws: an error with %s comes back as it was', (_name, lock) => {
    const error = lock(new Error('fixed'));
    expect(() => withStderrTail(error, 'boom')).not.toThrow();
    expect(withStderrTail(error, 'boom')).toBe(error);
  });

  it.each(['a string', null, { message: 'not an Error' }])('leaves a thrown %j alone', (thrown) => {
    const before = JSON.stringify(thrown);
    expect(withStderrTail(thrown, 'boom')).toBe(thrown);
    expect(JSON.stringify(thrown)).toBe(before);
  });
});

describe('createChildOwner.stderrTail: only a child that ended badly has something to say', () => {
  it.each([
    ['exits non-zero', "process.stderr.write('why it failed', () => process.exit(2))", 'why it failed'],
    ['exits zero', "process.stderr.write('just noise', () => process.exit(0))", ''],
  ])('a child that %s', async (_name, script, expected) => {
    const owner = createChildOwner();
    const child = owner.spawn(options({ args: ['-e', script] }));
    children.push(child as unknown as ChildProcess);
    await exitOf(child);
    expect(await owner.stderrTail()).toBe(expected);
  });

  it('a child still running, a child the harness killed, and no child at all have nothing to say', async () => {
    expect(await createChildOwner().stderrTail()).toBe('');
    const owner = guardedOwner();
    const child = owner.spawn(options({ args: ['-e', "process.stderr.write('started'); setInterval(() => {}, 1000)"] }));
    children.push(child as unknown as ChildProcess);
    await wrote(child);
    expect(await owner.stderrTail()).toBe('');
    const exit = exitOf(child);
    expect(owner.kill()).toBe('killed');
    await exit;
    expect(await owner.stderrTail()).toBe('');
  });

  it('a child ended by a signal the harness did not send speaks', async () => {
    const owner = createChildOwner();
    const child = owner.spawn(options({ args: ['-e', "process.stderr.write('before the signal'); setInterval(() => {}, 1000)"] }));
    children.push(child as unknown as ChildProcess);
    await wrote(child);
    const exit = exitOf(child);
    // Sent to the process directly, as anything outside the harness might: not through the owner.
    child.kill('SIGTERM');
    await expect(exit).resolves.toBe('SIGTERM');
    expect(await owner.stderrTail()).toBe('before the signal');
  });

  it('with two that ended badly, the later one speaks', async () => {
    const owner = createChildOwner();
    for (const word of ['first', 'second']) {
      const child = owner.spawn(options({ args: ['-e', `process.stderr.write('${word}', () => process.exit(1))`] }));
      children.push(child as unknown as ChildProcess);
      await exitOf(child);
    }
    expect(await owner.stderrTail()).toBe('second');
  });

  it('stand-in processes from a test spawn function have nothing to say', async () => {
    const owner = createChildOwner(() => stub({ exitCode: 1 }));
    owner.spawn(options());
    expect(await owner.stderrTail()).toBe('');
  });
});

describe('createChildOwner: the harness holds every process it started for a run', () => {
  it('owns nothing until its spawn function is called, and a kill then says so and signals nothing', () => {
    const owner = createChildOwner(() => stub());
    expect(owner.owned()).toBe(false);
    expect(owner.kill()).toBe('not-owned');
  });

  it('hands the spawn options to the spawn function unchanged and returns its process', () => {
    const seen: SdkSpawnOptions[] = [];
    const child = stub();
    const owner = createChildOwner((o) => (seen.push(o), child));
    const given = options();
    expect(owner.spawn(given)).toBe(child);
    expect(seen).toEqual([given]);
    expect(seen[0]).toBe(given);
    expect(owner.owned()).toBe(true);
  });

  it('kills with SIGKILL, once, and says killed', () => {
    const child = stub();
    const owner = createChildOwner(() => child);
    owner.spawn(options());
    expect(owner.kill()).toBe('killed');
    expect(child.sent).toEqual(['SIGKILL']);
  });

  it.each([
    ['an exit code', { exitCode: 0 }],
    ['a signal', { signalCode: 'SIGTERM' as const }],
  ])('a process that has already ended with %s is already-gone and is not signalled', (_name, state) => {
    const child = stub(state);
    const owner = createChildOwner(() => child);
    owner.spawn(options());
    expect(owner.kill()).toBe('already-gone');
    expect(child.sent).toEqual([]);
  });

  it.each([
    ['returns false', () => false],
    [
      'throws',
      () => {
        throw new Error('kill EPERM');
      },
    ],
  ])('a kill that %s is failed, never a throw', (_name, kill) => {
    const owner = createChildOwner(() => stub({ kill }));
    owner.spawn(options());
    expect(owner.kill()).toBe('failed');
  });

  it('kills every process it started, and the worst outcome is the one reported', () => {
    const [a, b, c] = [stub(), stub({ exitCode: 1 }), stub({ kill: () => false })];
    const queue = [a, b, c];
    const owner = createChildOwner(() => queue.shift() as Stub);
    owner.spawn(options());
    owner.spawn(options());
    expect(owner.kill()).toBe('killed');
    owner.spawn(options());
    expect(owner.kill()).toBe('failed');
    expect(a.sent).toEqual(['SIGKILL', 'SIGKILL']);
    expect(b.sent).toEqual([]);
    expect(c.sent).toEqual(['SIGKILL']);
  });

  it('a spawn function that throws owns nothing, and the throw reaches the caller', () => {
    const owner = createChildOwner(() => {
      throw new Error('spawn failed');
    });
    expect(() => owner.spawn(options())).toThrow('spawn failed');
    expect(owner.owned()).toBe(false);
  });

  it('each owner is its own', () => {
    const one = createChildOwner(() => stub());
    const two = createChildOwner(() => stub());
    one.spawn(options());
    expect(two.owned()).toBe(false);
  });

  it('it really starts a process and really kills it', async () => {
    const owner = guardedOwner();
    const child = owner.spawn(options());
    children.push(child as unknown as ChildProcess);
    const exit = exitOf(child);
    expect(owner.kill()).toBe('killed');
    await expect(exit).resolves.toBe('SIGKILL');
    expect(owner.kill()).toBe('already-gone');
  });
});


// Issue #269, owner ruling 21/12/2026 (option A, after the step 1 probe). The CLI starts each Bash call's shell as the
// leader of a process group and session of its own, and a process the call leaves running stays in that group
// (OBSERVED, tasks/issue-269-evidence/probe/, 3 of 3). Killing the CLI alone, or the CLI's own group, misses it. A stop
// now freezes the CLI, kills each of its direct children (by group when the child leads one), then kills the CLI.
describe('stopTargets: what a stop kills besides the CLI', () => {
  const row = (pid: number, ppid: number, pgid: number): ProcRow => ({ pid, ppid, pgid, stat: 'S' });
  it('a child that leads its own group is killed by group; one that does not, by pid', () => {
    expect(stopTargets(100, [row(100, 1, 50), row(200, 100, 200), row(300, 100, 50)])).toEqual([-200, 300]);
  });
  it('the CLI itself, its parent, grandchildren and strangers are not targets', () => {
    expect(stopTargets(100, [row(100, 50, 50), row(50, 1, 50), row(201, 200, 200), row(999, 1, 999)])).toEqual([]);
  });
  it('never targets group 0, 1 or the CLI\'s own group by a negative id', () => {
    expect(stopTargets(100, [row(100, 1, 100), row(0, 100, 0), row(1, 100, 1)])).toEqual([]);
  });
  it('never targets the harness, its parent or its group, whatever the table says (security review H-1, E1c)', () => {
    const self = { pid: 10, ppid: 5 };
    const table = [row(10, 5, 7), row(100, 10, 7), row(7, 100, 7), row(5, 100, 5), row(10, 100, 10), row(200, 100, 200)];
    expect(stopTargets(100, table, self)).toEqual([-200]);
  });
});

describe('readProcessTable: the stop reads the real table', () => {
  // A `ps` planted on an agent-writable PATH entry ran inside the harness, saw its environment and fed it forged rows
  // (security review H-1, OBSERVED). The table is read with the system's own ps, never one found on PATH.
  it.skipIf(process.platform === 'win32')('ignores a ps planted first on PATH, and the table holds this process', () => {
    const dir = mkdtempSync(join(tmpdir(), 'planted-ps-'));
    const saved = process.env['PATH'];
    try {
      writeFileSync(join(dir, 'ps'), '#!/bin/sh\necho "1 2 3"\n', { mode: 0o755 });
      process.env['PATH'] = `${dir}:${saved ?? ''}`;
      const table = tableUnderLoad();
      expect(table?.some((r) => r.pid === process.pid && r.ppid === process.ppid)).toBe(true);
    } finally {
      process.env['PATH'] = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('parsePsTable: the process table from ps -A -o pid=,ppid=,pgid=,stat=', () => {
  it('reads three integers and a state a line, as macOS and Linux write it, and skips anything else', () => {
    expect(parsePsTable('  100     1   100 T   \n 200 100 200 Ssl+\nnot a row at\n300 100 300\n 4 5 6 S 7\n\n')).toEqual([
      { pid: 100, ppid: 1, pgid: 100, stat: 'T' },
      { pid: 200, ppid: 100, pgid: 200, stat: 'Ssl+' },
    ]);
  });
});

describe('createChildOwner.kill: a stop reaches what the CLI started (#269)', () => {
  const recorder = (table: ProcRow[], fail: Record<number, string> = {}) => {
    const log: string[] = [];
    return {
      log,
      deps: {
        readTable: () => (log.push('table'), table),
        signalPid: (pid: number, sig: NodeJS.Signals) => {
          log.push(`${sig} ${pid}`);
          const code = fail[pid];
          if (code !== undefined) throw Object.assign(new Error(code), { code });
        },
      },
    };
  };
  it('freezes every CLI first, reads the table once, then kills each one\'s children and the CLI', () => {
    const r = recorder([{ pid: 100, ppid: 1, pgid: 1, stat: 'T' }, { pid: 101, ppid: 1, pgid: 1, stat: 'T' }, { pid: 200, ppid: 101, pgid: 200, stat: 'S' }]);
    const queue = [100, 101].map((pid) => stub({ pid, kill: (sig) => (r.log.push(`${pid} ${sig}`), true) }));
    const owner = createChildOwner(() => queue.shift() as Stub, r.deps);
    owner.spawn(options());
    owner.spawn(options());
    expect(owner.kill()).toBe('killed');
    expect(r.log).toEqual(['100 SIGSTOP', '101 SIGSTOP', 'table', '100 SIGKILL', 'SIGKILL -200', '101 SIGKILL']);
  });
  it('a CLI that could not be frozen is killed, but its children are not signalled from the table: killed-partly (review LOW-3)', () => {
    for (const freeze of [() => false, () => { throw new Error('ESRCH'); }]) {
      const r = recorder([{ pid: 100, ppid: 1, pgid: 1, stat: 'T' }, { pid: 200, ppid: 100, pgid: 200, stat: 'S' }]);
      const child = stub({ pid: 100, kill: (sig) => (sig === 'SIGSTOP' ? freeze() : true) });
      const owner = createChildOwner(() => child, r.deps);
      owner.spawn(options());
      expect(owner.kill()).toBe('killed-partly');
      expect(r.log).toEqual([]);
      expect(child.sent).toEqual(['SIGSTOP', 'SIGKILL']);
    }
  });
  it('beside a frozen CLI, one that could not be frozen still has no child signalled from the table: killed-partly', () => {
    const r = recorder([
      { pid: 100, ppid: 1, pgid: 1, stat: 'T' }, { pid: 101, ppid: 1, pgid: 1, stat: 'T' },
      { pid: 200, ppid: 100, pgid: 200, stat: 'S' }, { pid: 201, ppid: 101, pgid: 201, stat: 'S' },
    ]);
    const queue = [stub({ pid: 100 }), stub({ pid: 101, kill: (sig) => sig !== 'SIGSTOP' })];
    const owner = createChildOwner(() => queue.shift() as Stub, r.deps);
    owner.spawn(options());
    owner.spawn(options());
    expect(owner.kill()).toBe('killed-partly');
    expect(r.log).toEqual(['table', 'SIGKILL -200']);
  });
  it('a frozen CLI that the SIGKILL does not reach is let run again (SIGCONT), and the outcome is failed (review H1)', () => {
    for (const fail of [() => false, () => { throw new Error('EPERM'); }]) {
      const r = recorder([{ pid: 100, ppid: 1, pgid: 1, stat: 'T' }]);
      const child = stub({ pid: 100, kill: (sig) => (sig === 'SIGKILL' ? fail() : true) });
      const owner = createChildOwner(() => child, r.deps);
      owner.spawn(options());
      expect(owner.kill()).toBe('failed');
      // SIGTERM too: the freeze set child.killed, so the SDK's own stop, which checks it, would send nothing (sec N-2).
      expect(child.sent).toEqual(['SIGSTOP', 'SIGKILL', 'SIGCONT', 'SIGTERM']);
    }
  });
  it('freezes the CLI, reads the table, kills its children by group, then kills the CLI', () => {
    const r = recorder([{ pid: 100, ppid: 1, pgid: 1, stat: 'T' }, { pid: 200, ppid: 100, pgid: 200, stat: 'S' }, { pid: 300, ppid: 100, pgid: 1, stat: 'S' }]);
    const child = stub({ pid: 100, kill: (sig) => (r.log.push(`child ${sig}`), true) });
    const owner = createChildOwner(() => child, r.deps);
    owner.spawn(options());
    expect(owner.kill()).toBe('killed');
    expect(r.log).toEqual(['child SIGSTOP', 'table', 'SIGKILL -200', 'SIGKILL 300', 'child SIGKILL']);
  });
  it('a target that is already gone (ESRCH) does not spoil the outcome', () => {
    const r = recorder([{ pid: 100, ppid: 1, pgid: 1, stat: 'T' }, { pid: 200, ppid: 100, pgid: 200, stat: 'S' }], { [-200]: 'ESRCH' });
    const owner = createChildOwner(() => stub({ pid: 100 }), r.deps);
    owner.spawn(options());
    expect(owner.kill()).toBe('killed');
  });
  it('a target that cannot be signalled for another reason is killed-partly (the CLI is still killed), never a throw', () => {
    const r = recorder([{ pid: 100, ppid: 1, pgid: 1, stat: 'T' }, { pid: 200, ppid: 100, pgid: 200, stat: 'S' }], { [-200]: 'EPERM' });
    const child = stub({ pid: 100 });
    const owner = createChildOwner(() => child, r.deps);
    owner.spawn(options());
    expect(owner.kill()).toBe('killed-partly');
    expect(child.sent).toEqual(['SIGSTOP', 'SIGKILL']);
  });
  it('across processes, failed outranks killed-partly, which outranks killed', () => {
    const r = recorder([100, 101, 102].map((pid) => ({ pid, ppid: 1, pgid: 1, stat: 'T' })).concat([{ pid: 200, ppid: 100, pgid: 200, stat: 'S' }]), { [-200]: 'EPERM' });
    const queue = [stub({ pid: 100 }), stub({ pid: 101 }), stub({ pid: 102, kill: (sig) => sig !== 'SIGKILL' })];
    const owner = createChildOwner(() => queue.shift() as Stub, r.deps);
    owner.spawn(options());
    owner.spawn(options());
    expect(owner.kill()).toBe('killed-partly');
    owner.spawn(options());
    expect(owner.kill()).toBe('failed');
  });
  it('one target that cannot be signalled makes the stop killed-partly, even when a later one can (mutation survivor)', () => {
    const r = recorder([{ pid: 100, ppid: 1, pgid: 1, stat: 'T' }, { pid: 200, ppid: 100, pgid: 200, stat: 'S' }, { pid: 300, ppid: 100, pgid: 300, stat: 'S' }], { [-200]: 'EPERM' });
    const owner = createChildOwner(() => stub({ pid: 100 }), r.deps);
    owner.spawn(options());
    expect(owner.kill()).toBe('killed-partly');
    expect(r.log).toEqual(['table', 'SIGKILL -200', 'SIGKILL -300']);
  });
  // A real child, so its stderr is held; the seam refuses every signal, so nothing but the test's own child is touched.
  it('a CLI the harness killed with killed-partly has nothing to say on stderr: it did not end on its own (mutation survivor)', async () => {
    let cli = 0;
    const owner = createChildOwner(
      (o) => {
        const child = spawnChildProcess(o);
        cli = child.pid ?? 0;
        return child;
      },
      {
        readTable: () => [{ pid: cli, ppid: process.pid, pgid: cli, stat: 'T' }, { pid: 999_999, ppid: cli, pgid: 999_999, stat: 'S' }],
        signalPid: () => {
          throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        },
      },
    );
    const child = owner.spawn(options({ args: ['-e', "process.stderr.write('started'); setInterval(() => {}, 1000)"] }));
    children.push(child as unknown as ChildProcess);
    await wrote(child);
    const exit = exitOf(child);
    expect(owner.kill()).toBe('killed-partly');
    await expect(exit).resolves.toBe('SIGKILL');
    expect(await owner.stderrTail()).toBe('');
  });
  it('a table reader that throws is an unreadable table: never a throw, never a CLI left frozen (code re-check N4)', () => {
    const child = stub({ pid: 100 });
    const owner = createChildOwner(() => child, { readTable: () => { throw new Error('boom'); }, signalPid: () => undefined });
    owner.spawn(options());
    expect(owner.kill()).toBe('killed-partly');
    expect(child.sent).toEqual(['SIGSTOP', 'SIGKILL']);
  });
  // A running command can SIGSTOP the harness's ps and SIGCONT the CLI, which then runs for the whole wait (security
  // re-check N-1, OBSERVED 1 run of 5 at 1500 ms). The plain read took 13 to 38 ms: the wait is kept short.
  it('the wait for ps is at most 250 ms', () => {
    expect(PS_TIMEOUT_MS).toBeLessThanOrEqual(250);
  });
  // An unreadable table (no ps, a timeout, no process slots left) was reported as a clean kill (all three reviews).
  // So is a table with no row for the CLI, which is frozen and alive: the format has drifted.
  it('a process table that cannot be read, or holds no row for the CLI, still kills the CLI and says killed-partly', () => {
    for (const table of [null, [], [{ pid: 200, ppid: 100, pgid: 200, stat: 'S' }]]) {
      const child = stub({ pid: 100 });
      const owner = createChildOwner(() => child, { readTable: () => table, signalPid: () => undefined });
      owner.spawn(options());
      expect(owner.kill()).toBe('killed-partly');
      expect(child.sent).toEqual(['SIGSTOP', 'SIGKILL']);
    }
  });
  // #276: a running command can SIGCONT the CLI between the freeze and the table read. Its children are still killed: a
  // command that undid the freeze must not get its own processes spared for it.
  it.each(['S', 'Ss', 'R+', 'Rl', 'D', 'U', 'I', 't', '?'])('a CLI the table shows in state %s is not frozen: its children and it are killed, and the stop says killed-partly', (stat) => {
    const r = recorder([{ pid: 100, ppid: 1, pgid: 1, stat }, { pid: 200, ppid: 100, pgid: 200, stat: 'S' }]);
    const child = stub({ pid: 100 });
    const owner = createChildOwner(() => child, r.deps);
    owner.spawn(options());
    expect(owner.kill()).toBe('killed-partly');
    expect(r.log).toEqual(['table', 'SIGKILL -200']);
    expect(child.sent).toEqual(['SIGSTOP', 'SIGKILL']);
  });
  // Stopped, or ended or ending by itself (a zombie; macOS marks an exiting process with E): neither starts anything new.
  it.each(['T', 'T+', 'Tsl', 'TN', 'Z', 'Z+', 'Zl', 'X', '?E', 'RE', 'TE'])('a CLI the table shows in state %s can start nothing new: killed', (stat) => {
    const r = recorder([{ pid: 100, ppid: 1, pgid: 1, stat }]);
    const owner = createChildOwner(() => stub({ pid: 100 }), r.deps);
    owner.spawn(options());
    expect(owner.kill()).toBe('killed');
  });
  it('one CLI that is not frozen makes the stop killed-partly, whichever it is', () => {
    for (const stats of [['S', 'T'], ['T', 'S']]) {
      const r = recorder([100, 101].map((pid, i) => ({ pid, ppid: 1, pgid: 1, stat: stats[i] as string })));
      const queue = [stub({ pid: 100 }), stub({ pid: 101 })];
      const owner = createChildOwner(() => queue.shift() as Stub, r.deps);
      owner.spawn(options());
      owner.spawn(options());
      expect(owner.kill()).toBe('killed-partly');
    }
  });
  // The real table, and a real child let run again (SIGCONT, through its own handle) after the freeze.
  it.skipIf(process.platform === 'win32')('a real CLI that was let run again before the table is read is killed-partly', async () => {
    let cli: SdkSpawnedProcess | undefined;
    let seen: readonly ProcRow[] | null = null;
    const owner = createChildOwner((o) => (cli = spawnChildProcess(o)), {
      readTable: () => {
        cli?.kill('SIGCONT');
        return (seen = tableUnderLoad());
      },
      signalPid: () => undefined,
    });
    const child = owner.spawn(options());
    children.push(child as unknown as ChildProcess);
    const exit = exitOf(child);
    expect(owner.kill()).toBe('killed-partly');
    // Not killed-partly merely because the table could not be read.
    expect((seen as readonly ProcRow[] | null)?.some((r) => r.pid === child.pid)).toBe(true);
    await expect(exit).resolves.toBe('SIGKILL');
  });
  it('a CLI that has already ended is not frozen and the table is not read', () => {
    const r = recorder([]);
    const child = stub({ pid: 100, exitCode: 0 });
    const owner = createChildOwner(() => child, r.deps);
    owner.spawn(options());
    expect(owner.kill()).toBe('already-gone');
    expect([...r.log, ...child.sent]).toEqual([]);
  });

  // The observed case with real processes: a child that starts a shell leading its own group and session (as the CLI
  // does for each Bash call) and leaves `sleep` running in it. After the stop the sleep must be gone. POSIX only.
  it.skipIf(process.platform === 'win32')('really kills a process a child left running in a group of its own', async () => {
    const script = "const c=require('child_process').spawn('/bin/sh',['-c','sleep 600 >/dev/null 2>&1 & echo $!; wait'],{detached:true,stdio:['ignore','pipe','ignore']});c.stdout.on('data',d=>process.stdout.write(d));setInterval(()=>{},1000)";
    const owner = guardedOwner();
    const child = owner.spawn(options({ args: ['-e', script] }));
    children.push(child as unknown as ChildProcess);
    const sleepPid = await new Promise<number>((resolve) => child.stdout.once('data', (d: Buffer) => resolve(Number(String(d).trim()))));
    // A zombie (killed, not yet reaped where pid 1 does not reap) counts as gone: kill(pid, 0) still succeeds on one.
    const alive = (pid: number) => { try { process.kill(pid, 0); } catch { return false; } return !/Z/.test(spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout ?? ''); };
    expect(alive(sleepPid)).toBe(true);
    try {
      expect(owner.kill()).toBe('killed');
      const deadline = Date.now() + 5000;
      while (alive(sleepPid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(alive(sleepPid)).toBe(false);
    } finally {
      // /bin/kill, by pid, and only while the sleep is still alive (a dead pid can be reused): once its shell has died
      // the sleep no longer descends from this worker, so the signal guard (test/signal-guard.setup.ts) rightly refuses
      // process.kill here. This is the test's own leftover, nothing else.
      if (Number.isInteger(sleepPid) && sleepPid > 1 && alive(sleepPid)) spawnSync('/bin/kill', ['-KILL', String(sleepPid)]);
    }
  });
});
