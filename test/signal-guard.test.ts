import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { endStranger, startStranger } from './fixtures/signal-guard/stranger.js';
import type { SignalGuardHandle } from './signal-guard.setup.js';

// The guard in signal-guard.setup.ts runs in every worker. These tests send only SIGCONT (or signal 0 for the
// broadcast targets): both are harmless if the guard is broken, so a mutation run of the guard cannot hurt a process
// the user owns. A real signal goes only to a child the test started itself. The handle comes from globalThis: this
// file must not import the setup module, or it would install the guard itself and pass with the guard unwired.

const handle = (globalThis as { [k: symbol]: SignalGuardHandle | undefined })[Symbol.for('agent-harness.test.signal-guard')];
const takeRefused = (): string[] => handle?.takeRefused() ?? [];

const own: ChildProcess[] = [];
const strangers: number[] = [];
afterEach(() => {
  for (const child of own.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  for (const pid of strangers.splice(0)) endStranger(pid);
});
function stranger(): number {
  const pid = startStranger();
  strangers.push(pid);
  return pid;
}
const alive = (pid: number): boolean => { try { return process.kill(pid, 0); } catch { return false; } };
const parentOf = (pid: number): number => Number(spawnSync('/bin/ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
const descendsFrom = (pid: number, ancestor: number): boolean => {
  for (let at = parentOf(pid); at > 1; at = parentOf(at)) if (at === ancestor) return true;
  return false;
};
const exitOf = (child: ChildProcess) => new Promise((resolve) => child.once('exit', (code, signal) => resolve(signal ?? code)));
async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe.skipIf(process.platform === 'win32')('the signal guard: a test can signal only what its worker started', () => {
  it('is installed in this worker by vitest.config.ts', () => {
    expect(handle, 'test/signal-guard.setup.ts is not in vitest.config.ts setupFiles').toBeDefined();
  });

  it('refuses a process this worker did not start, by pid and by its group, and it stays alive', () => {
    const pid = stranger();
    for (const target of [pid, -pid]) {
      expect(() => process.kill(target, 'SIGCONT')).toThrow(expect.objectContaining({ code: 'EPERM' }));
    }
    expect(takeRefused()).toEqual([`${pid} SIGCONT`, `${-pid} SIGCONT`]);
    expect(alive(pid)).toBe(true);
  });

  it('refuses every process (-1) and its own group (0) whatever the signal, even signal 0', () => {
    for (const target of [-1, 0]) expect(() => process.kill(target, 0)).toThrow(expect.objectContaining({ code: 'EPERM' }));
    expect(takeRefused()).toEqual(['-1 0', '0 0']);
  });

  it('lets signal 0 (a liveness check, which sends nothing) through to any pid', () => {
    expect(process.kill(stranger(), 0)).toBe(true);
    expect(takeRefused()).toEqual([]);
  });

  it('answers ESRCH, not a refusal, for a process or group that is already gone, as the kernel would', async () => {
    // The stop code reads ESRCH as "already gone"; a refusal there would fail a test over a race (review, 21/12/2026).
    const child = spawn('/bin/sleep', ['30'], { stdio: 'ignore', detached: true });
    const exit = exitOf(child);
    child.kill('SIGKILL');
    await exit;
    for (const target of [child.pid as number, -(child.pid as number)]) {
      expect(() => process.kill(target, 'SIGCONT')).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    }
    expect(takeRefused()).toEqual([]);
  });

  it("lets a real signal through to a child it started, and to that child's own group", async () => {
    const child = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
    const leader = spawn('/bin/sleep', ['30'], { stdio: 'ignore', detached: true });
    own.push(child, leader);
    const exits = [exitOf(child), exitOf(leader)];
    expect(process.kill(child.pid as number, 'SIGTERM')).toBe(true);
    expect(process.kill(-(leader.pid as number), 'SIGTERM')).toBe(true);
    expect(await Promise.all(exits)).toEqual(['SIGTERM', 'SIGTERM']);
    expect(takeRefused()).toEqual([]);
  });

  it('refuses a group led by its own child when one member no longer descends from the worker', async () => {
    // The leader is a child of this worker. A subshell inside it starts a sleep and exits, so that sleep is orphaned
    // (its parent becomes launchd/init) but stays in the leader's group. The check must look at every member.
    const leader = spawn('/bin/sh', ['-c', '( /bin/sleep 30 >/dev/null 2>&1 & echo $! ); exec /bin/sleep 30'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      detached: true,
    });
    own.push(leader);
    const member = Number(await new Promise<string>((r) => leader.stdout?.once('data', (d) => r(String(d)))));
    expect(member).toBeGreaterThan(1);
    strangers.push(member);
    // Not just "its parent is not the leader": that already holds while the subshell between them is still alive.
    await until(() => parentOf(member) > 0 && !descendsFrom(member, leader.pid as number), 'the member to be orphaned');
    expect(() => process.kill(-(leader.pid as number), 'SIGCONT')).toThrow(expect.objectContaining({ code: 'EPERM' }));
    expect(takeRefused()).toEqual([`${-(leader.pid as number)} SIGCONT`]);
    expect(alive(member)).toBe(true);
  });

  it('fails a test whose code swallows the refusal', { timeout: 65_000 }, () => {
    // A vitest of its own, on a fixture that catches the EPERM; the guard's after-each must still fail the test.
    // It must fail THAT test, not just the file: the after-all check alone would fail the file too (mutation, 21/12).
    const run = spawnSync(join('node_modules', '.bin', 'vitest'), ['run', '--config', 'test/fixtures/signal-guard/vitest.config.ts', '--reporter=json'], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(run.status, run.stderr).toBe(1);
    const report = JSON.parse(run.stdout) as { testResults: { assertionResults: { title: string; status: string; failureMessages: string[] }[] }[] };
    const results = report.testResults.flatMap((r) => r.assertionResults);
    expect(results.map((a) => [a.title, a.status])).toEqual([['swallows a refused signal', 'failed'], ['passes on its own', 'passed']]);
    expect(results[0]?.failureMessages.join('\n')).toContain('a test tried to signal a process its worker did not start');
  });

  it('keeps the kill-command escape hatch to the two cleanup sites it has', () => {
    // A kill command (kill, /bin/kill, /usr/bin/kill, pkill, killall) goes around the guard. Each new use widens the
    // hole, so a new site must be added here, in review. Seen: a quoted command followed by its argument list
    // (spawnSync('kill', [...])) and a string that starts with one and its arguments ('kill -9 ...'), outside
    // comments. Not seen: a kill further inside a longer shell string.
    const command = String.raw`['"\x60](?:/(?:usr/)?bin/)?(?:p?kill|killall)`;
    const killCommand = new RegExp(`${command}['"\x60]\\s*,\\s*\\[|${command}\\s+[-$\\d]`);
    const code = (text: string): string => text.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
    const allowed = ['src/session/child-process.test.ts', 'test/fixtures/signal-guard/stranger.ts'];
    const uses = ['src', 'test']
      .flatMap((dir) => readdirSync(dir, { recursive: true, encoding: 'utf8' }).map((f) => join(dir, f)))
      .filter((f) => /\.(ts|mts|js|mjs)$/.test(f) && killCommand.test(code(readFileSync(f, 'utf8'))))
      .sort();
    expect(uses).toEqual(allowed);
  });
});
