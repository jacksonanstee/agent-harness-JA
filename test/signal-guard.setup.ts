import { spawnSync } from 'node:child_process';

import { afterAll, afterEach } from 'vitest';

// No test may signal a process its worker did not start. On 21/12/2026 a mutation run of the #269 stop code
// (mutant 3 dropped the "only the CLI's children" filter) ran tests that used the real `ps` and `process.kill`, and
// SIGKILLed every app the user had open, twice. The file-level guard added then covered one test file; this one wraps
// `process.kill` in every worker (vitest.config.ts, setupFiles), so a new test, or code under test signalling through
// its `process` default, is covered too.
//
// A signal goes through only to this worker or a process that descends from it: by pid, or, for a group (a negative
// pid), when every member of the group descends from it. -1 (every process the user owns) and 0 (this worker's own
// group, which vitest and the shell that started it share) are always refused. Signal 0 to any other pid sends
// nothing, so it passes. A pid with no process, or a group with no members, gets ESRCH, as the kernel would give: the
// stop code reads that as "already gone", and a process that exits between its table read and its signal is a race,
// not a breach. Anything else is refused with EPERM and recorded; the after-each check below then fails the test that
// sent it, and the after-all check catches one sent from the last test's own after-each. A refusal swallowed in a
// file's own afterAll is still refused, but not reported: vitest 1.x runs after-hooks in parallel, so this file's
// after-all has already run (test/fixtures/signal-guard showed it, 21/12/2026).
//
// The process table is read with /bin/ps here, NOT with the harness's readProcessTable: a mutant of the stop code must
// not be able to weaken its own guard. No table means refuse (untested: nothing here can make /bin/ps fail).
//
// The handle tests use is published on globalThis, not exported: a test that imported this module would install the
// guard itself and stay green with the guard unwired from vitest.config.ts.
//
// shortcut: covers process.kill only. ChildProcess.kill() reaches only its own child, so it needs no guard. Not
// covered: /bin/kill, pkill or a shell `kill` run by a test (the cleanup sites test/signal-guard.test.ts allows do so,
// by pid, on purpose), and a `kill` imported by name from 'node:process' (nothing in the repo does; check before
// adding one). Not installed on Windows, where /bin/ps does not exist; CI runs on Linux. Not covered either:
// scripts/mock-cli-probe runs dist/cli.js in a subprocess of its own, so never build inside a mutation command.
// A mutation command for stop code must include test/signal-guard.test.ts: without it, an unwired guard stays green.

interface Row {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
}

/**
 * What test/signal-guard.test.ts reads from globalThis[Symbol.for('agent-harness.test.signal-guard')]. The refusals
 * live here, not in this module, so a second evaluation of this file (isolate: false) checks the list the live wrapper
 * fills.
 */
export interface SignalGuardHandle {
  /** The refusals since the last call, as "pid signal", and clears them. A test that expects a refusal takes it. */
  takeRefused(): string[];
}
const SIGNAL_GUARD = Symbol.for('agent-harness.test.signal-guard');

function table(): readonly Row[] | null {
  const out = spawnSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid='], { encoding: 'utf8', env: { LC_ALL: 'C' }, timeout: 10_000 });
  if (out.status !== 0 || typeof out.stdout !== 'string') return null;
  const rows = out.stdout
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter((cols) => cols.length === 3 && cols.every(Number.isInteger))
    .map(([pid, ppid, pgid]) => ({ pid: pid as number, ppid: ppid as number, pgid: pgid as number }));
  return rows.length > 0 ? rows : null;
}

function descends(pid: number, rows: readonly Row[]): boolean {
  const parentOf = new Map(rows.map((r) => [r.pid, r.ppid]));
  for (let at: number | undefined = pid, hops = 0; at !== undefined && at > 1 && hops < 64; at = parentOf.get(at), hops++) {
    if (at === process.pid) return true;
  }
  return false;
}

/** 'send', 'gone' (no such process or group: ESRCH) or 'refuse' (EPERM). */
function verdict(pid: number, signal: string | number | undefined): 'send' | 'gone' | 'refuse' {
  if (pid === 0 || pid === -1) return 'refuse';
  if (signal === 0) return 'send';
  const rows = table();
  if (rows === null) return 'refuse';
  const targets = pid > 0 ? rows.filter((r) => r.pid === pid) : rows.filter((r) => r.pgid === -pid);
  if (targets.length === 0) return 'gone';
  return targets.every((r) => descends(r.pid, rows)) ? 'send' : 'refuse';
}

function errno(code: 'EPERM' | 'ESRCH', message: string): Error {
  return Object.assign(new Error(message), { code, errno: code === 'EPERM' ? -1 : -3, syscall: 'kill' });
}

function install(): SignalGuardHandle {
  const refused: string[] = [];
  const realKill = process.kill.bind(process);
  process.kill = ((pid: number, signal?: string | number): true => {
    const sig = signal ?? 'SIGTERM';
    const decision = verdict(pid, signal);
    if (decision === 'gone') throw errno('ESRCH', `kill ESRCH: no process or group ${pid} (test signal guard)`);
    if (decision === 'refuse') {
      refused.push(`${pid} ${sig}`);
      throw errno('EPERM', `test signal guard refused to send ${sig} to ${pid}: not started by this test worker`);
    }
    return realKill(pid, signal);
  }) as typeof process.kill;
  return { takeRefused: () => refused.splice(0) };
}

const guarded = globalThis as typeof globalThis & { [SIGNAL_GUARD]?: SignalGuardHandle };
if (process.platform !== 'win32') guarded[SIGNAL_GUARD] ??= install();

function assertNoneRefused(): void {
  const left = guarded[SIGNAL_GUARD]?.takeRefused() ?? [];
  if (left.length > 0) {
    throw new Error(`a test tried to signal a process its worker did not start (refused: ${left.join(', ')}); see test/signal-guard.setup.ts`);
  }
}
afterEach(assertNoneRefused);
afterAll(assertNoneRefused);
