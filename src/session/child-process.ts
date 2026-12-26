import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { Readable } from 'node:stream';

import type { SdkSpawnedProcess, SdkSpawnOptions, SpawnChildFn } from './types.js';

/**
 * The harness starts the bundled CLI itself (issue #251; ADR-0040 D-8 as
 * amended 20/11/2026, owner ruling of that day).
 *
 * The SDK's `spawnClaudeCodeProcess` option replaces its own spawn: the SDK
 * builds the command, the arguments and the environment and hands them to
 * the function, which returns the process. Every bundled-CLI child the
 * harness starts (the primary session, the judge, the eval adversary) goes
 * through `spawnChildProcess`, so the harness holds the process object and
 * can kill it without being told a process id. The build before this asked
 * the SDK for the id through an option its declarations do not list, and a
 * run in which no id arrived could only be stopped by the SDK's abort, which
 * waits about two seconds (`hook-canary.ts` has the runs).
 *
 * What the SDK's own spawn did, and what this one does about it (READ,
 * sdk.mjs 0.3.312). It kept the tail of the child's stderr and put it in the
 * message of its exit error (`. stderr: ...`, 2,048 characters); under a
 * spawn function of the caller's it has no stderr to keep. So this module
 * drains the child's stderr as it arrives, keeps the last whole lines of it
 * within `STDERR_TAIL_MAX_BYTES`, and the session puts that tail on the error
 * the SDK throws when the child ended badly (owner ruling 20/11/2026). The
 * drain does not wait for a failure: an unread pipe fills, and a child that
 * writes more than the pipe holds would stop on the write. The SDK's spawn
 * also checked that the executable exists before starting it; here a missing
 * executable shows as the spawn's own error event.
 *
 * The tail is the CLI's own words, not the harness's, and the session does
 * not redact it: it goes where the SDK's tail went before this change, into
 * the message of the error `Session.run` rejects with, and a library caller
 * gets it as it is. The command line redacts that message at every place it
 * prints or stores it (`redactedErrorMessage` in `src/cli/shared.ts`; the
 * eval scorecard's cleaner).
 */

/**
 * Starts the CLI as the SDK's own spawn does (READ, sdk.mjs 0.3.312: the same
 * command, arguments, working directory, environment and signal, three
 * pipes, no shell, no window on Windows). Its stderr is drained from the
 * start into a bounded tail (`stderrTailOf`). The signal is the SDK's
 * forwarded one, which aborts only after its two-second grace.
 */
export const spawnChildProcess: SpawnChildFn = (options: SdkSpawnOptions): SdkSpawnedProcess => {
  const child = spawn(options.command, options.args, {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    env: options.env,
    signal: options.signal,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  drainStderr(child, child.stderr);
  return child;
};

/** How much of a child's stderr is kept: the last 4 KiB. */
export const STDERR_TAIL_MAX_BYTES = 4096;
/** How long a reader waits for a child's stderr to close before it takes the tail as it stands. The exit event can come first. */
const STDERR_SETTLE_MS = 250;

/** What stands in for a tail that is one line longer than the cap: no part of such a line can be shown safely. */
export const STDERR_LINE_TOO_LONG = '(the last line of stderr was longer than the kept tail, so none of it is shown)';

interface StderrState {
  tail: Buffer;
  /** Bytes read in all. More than the cap means the tail has been cut. */
  total: number;
  readonly closed: Promise<void>;
}
const stderrStates = new WeakMap<SdkSpawnedProcess, StderrState>();

/** One byte more than the tail is held: the byte before it says whether the tail starts on a whole line. */
const STDERR_HELD_BYTES = STDERR_TAIL_MAX_BYTES + 1;
const LINE_FEED = 0x0a;

/** The last `STDERR_HELD_BYTES` of `held` followed by `chunk`. A fresh buffer; neither input is changed. */
function keepLast(held: Buffer, chunk: Buffer): Buffer {
  const joined = Buffer.concat([held, chunk]);
  return joined.length <= STDERR_HELD_BYTES ? joined : Buffer.from(joined.subarray(joined.length - STDERR_HELD_BYTES));
}

/**
 * Reads the stream from now on, whatever happens to the child, and keeps the
 * last bytes. A read error is swallowed, however many come: the listener is
 * permanent, because an `error` event with no listener throws.
 *
 * When the child exits, the pipe is let go, as the SDK's own spawn does
 * (READ, sdk.mjs 0.3.312): a process the child left behind can hold the
 * write end open long after, and a pipe still being read would keep this
 * process alive with it (OBSERVED by the security review, `t-hang`: 6 s). It
 * is unref'd at once, so it no longer holds the event loop, and destroyed a
 * short while later, which gives bytes already written time to arrive.
 */
function drainStderr(child: SdkSpawnedProcess, stderr: Readable & { unref?: () => unknown }): void {
  const state: StderrState = {
    tail: Buffer.alloc(0),
    total: 0,
    closed: new Promise((resolve) => stderr.once('close', resolve)),
  };
  stderr.on('error', () => undefined);
  stderr.on('data', (chunk: Buffer | string) => {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    state.tail = keepLast(state.tail, bytes);
    state.total += bytes.length;
  });
  child.once('exit', () => {
    stderr.unref?.();
    setTimeout(() => stderr.destroy(), STDERR_SETTLE_MS).unref();
  });
  stderrStates.set(child, state);
}

/**
 * The kept tail of a child's stderr, as text. Waits a short while for the
 * stream to close, since the exit event can arrive before the last bytes.
 *
 * Once the tail has been cut, its first line is a partial one, and it is
 * dropped: the cut can land inside a secret, and the half that is left is
 * not something a redactor can recognise (OBSERVED by the security review,
 * run `headcut`: 88 characters of an API key survived that way). The same
 * drop removes a multi-byte character the cut broke. A cut that falls
 * exactly on a line break drops nothing. A tail that is all one line, with
 * or without a break at its end, has no whole line to show, and
 * `STDERR_LINE_TOO_LONG` stands in for it. Empty for a process `spawnChildProcess` did not start. Never throws.
 */
export async function stderrTailOf(child: SdkSpawnedProcess): Promise<string> {
  const state = stderrStates.get(child);
  if (state === undefined) return '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([state.closed, new Promise<void>((resolve) => (timer = setTimeout(resolve, STDERR_SETTLE_MS)))]);
  clearTimeout(timer);
  if (state.total <= STDERR_TAIL_MAX_BYTES) return state.tail.toString('utf8');
  // Cut: more than the cap was read, so what is held is the one byte before the tail, then the tail.
  const tail = state.tail.subarray(1);
  // The cut fell exactly on a line break: the tail starts on a whole line and nothing is dropped.
  if (state.tail[0] === LINE_FEED) return tail.toString('utf8');
  const text = tail.toString('utf8');
  const firstBreak = text.indexOf('\n');
  const whole = firstBreak < 0 ? '' : text.slice(firstBreak + 1);
  // Nothing whole is left when the tail is one over-long line, whether or not that line ends in a break.
  return whole.trim() === '' ? STDERR_LINE_TOO_LONG : whole;
}

/**
 * The error with the child's stderr tail on its message, as the SDK's own
 * spawn wrote it (`. stderr: ...`). The SAME object, so its class and stack
 * are the SDK's; only an `Error` with a non-empty tail is touched. Never
 * throws.
 */
export function withStderrTail<T>(error: T, tail: string): T {
  const text = tail.trim();
  try {
    if (error instanceof Error && text !== '') error.message = `${error.message}. stderr: ${text}`;
  } catch {
    // A message that cannot be written (a frozen error, a setter that throws): the error goes on as it was.
  }
  return error;
}

/** What became of the processes when the harness tried to kill them. */
export type ChildKillOutcome =
  /** SIGKILL was sent, to the CLI and to every process it had started that a stop reaches. */
  | 'killed'
  /**
   * SIGKILL was sent to the CLI, but a process it had started may still be running: one could not be signalled, its
   * children could not be looked for (#269), or the CLI was not frozen when they were (#276).
   */
  | 'killed-partly'
  /** The harness started no process for this run, so there was nothing to signal. */
  | 'not-owned'
  /** Every process had already ended. */
  | 'already-gone'
  /** A process was still running and the signal could not be sent. */
  | 'failed';

/** The processes the harness started for one run of one child. */
export interface ChildOwner {
  /** Passed to the SDK as `spawnClaudeCodeProcess`. Starts the process and keeps it. */
  readonly spawn: SpawnChildFn;
  /** True once `spawn` has returned a process. */
  owned(): boolean;
  /**
   * Kill every process started, and say what happened. Never throws.
   * SIGKILL cannot be caught, so the child gets no grace period. The CLI is
   * frozen first, then each of its direct children is killed (by process
   * group when it leads one: #269), then the CLI. See `stopTargets` for what
   * this does not reach.
   */
  kill(): ChildKillOutcome;
  /**
   * What a child that ended badly wrote last on stderr: the tail of the most
   * recent process that exited non-zero, or on a signal this owner did not
   * send. Empty when there is none. For the message of the SDK's exit error.
   */
  stderrTail(): Promise<string>;
}

/** One row of the process table: enough to find what the CLI started. */
export interface ProcRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  /** The state as `ps` writes it: a letter, then flags (`Ss`, `T+`). */
  readonly stat: string;
}

/** Rows of `ps -A -o pid=,ppid=,pgid=,stat=` output: three integers and a state a line; any other line is skipped. */
export function parsePsTable(text: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of text.split('\n')) {
    const cols = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
    if (cols === null) continue;
    rows.push({ pid: Number(cols[1]), ppid: Number(cols[2]), pgid: Number(cols[3]), stat: cols[4] as string });
  }
  return rows;
}

/**
 * How long a stop waits for `ps`. Past it `ps` is SIGKILLed and the table
 * taken as unreadable. Short on purpose: a running command can SIGSTOP the
 * harness's `ps` and SIGCONT the CLI, which then runs for the whole wait
 * (security re-check N-1, OBSERVED 1 run of 5 at 1500 ms); the plain read
 * took 13 to 38 ms.
 */
export const PS_TIMEOUT_MS = 250;

/**
 * Where the system's own `ps` lives. Never looked up on PATH: a `ps` planted on
 * an agent-writable PATH entry ran inside the harness, saw its environment and
 * fed the stop forged rows (security review H-1, OBSERVED, 21/12/2026).
 */
const PS_PATHS: readonly string[] = ['/bin/ps', '/usr/bin/ps'];

/**
 * The process table, read with the system's `ps` (POSIX), with a fixed
 * environment. Null when it cannot be read (Windows, no `ps`, a timeout, no
 * process slots left, output too large): the stop then reports that the CLI's
 * children may not have been reached, never a clean kill.
 */
export function readProcessTable(): ProcRow[] | null {
  if (process.platform === 'win32') return null;
  const ps = PS_PATHS.find((path) => existsSync(path));
  if (ps === undefined) return null;
  const r = spawnSync(ps, ['-A', '-o', 'pid=,ppid=,pgid=,stat='], {
    encoding: 'utf8',
    env: { LC_ALL: 'C' },
    timeout: PS_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return r.status === 0 && typeof r.stdout === 'string' ? parsePsTable(r.stdout) : null;
}

/**
 * What a stop kills besides the CLI (issue #269, owner ruling 21/12/2026,
 * option A): each direct child of the CLI, as a negative id (its whole process
 * group) when the child leads a group, else by its pid. The CLI starts each
 * Bash call's shell as the leader of a group and session of its own, and a
 * process the call left running stays in that group (OBSERVED,
 * `tasks/issue-269-evidence/probe/`, 3 of 3, CLI 2.1.312, macOS). Not
 * reached: a process left by an earlier call whose shell has already exited
 * (it is re-parented away from the CLI), and one that moved itself to a group
 * of its own (`set -m; cmd &` is enough: security review E2b, OBSERVED). Ids 0
 * and 1 are never targets, nor the harness, its parent or its group, whatever
 * the table says. Only direct children are signalled because the CLI is
 * frozen: a frozen parent cannot reap, so a child's pid and group id cannot be
 * reused between the read and the signal. When the table shows the CLI running
 * again its children are signalled anyway: reuse then needs a reap and a pid
 * wrap within a few ms. A command still running can undo
 * the freeze (SIGCONT to its parent, security review M-2, OBSERVED); the CLI
 * then runs on for the table read: 13 to 38 ms observed, at most
 * `PS_TIMEOUT_MS` if the command also stops the harness's `ps`.
 */
export function stopTargets(cliPid: number, table: readonly ProcRow[], self: { readonly pid: number; readonly ppid: number } = process): number[] {
  const selfPgid = table.find((r) => r.pid === self.pid)?.pgid ?? self.pid;
  const spared = new Set([0, 1, cliPid, self.pid, self.ppid, selfPgid]);
  return table
    .filter((r) => r.ppid === cliPid && !spared.has(r.pid))
    .map((r) => (r.pgid === r.pid ? -r.pid : r.pid));
}

/** The seams a stop uses: the process table and the signal call. Real by default. */
export interface StopDeps {
  /** Null when the table cannot be read. */
  readonly readTable: () => readonly ProcRow[] | null;
  readonly signalPid: (pid: number, signal: NodeJS.Signals) => void;
}

const realStopDeps: StopDeps = {
  readTable: readProcessTable,
  signalPid: (pid, signal) => {
    process.kill(pid, signal);
  },
};

/** Signals one target; a target already gone (ESRCH) is not a failure. */
function signalTarget(deps: StopDeps, pid: number): boolean {
  try {
    deps.signalPid(pid, 'SIGKILL');
    return true;
  } catch (e) {
    return (e as { code?: unknown }).code === 'ESRCH';
  }
}

/** The table, or null when the reader cannot give one: kill() never throws and never leaves a CLI frozen. */
function readOrNull(deps: StopDeps): readonly ProcRow[] | null {
  try {
    return deps.readTable();
  } catch {
    return null;
  }
}

const isLive = (child: SdkSpawnedProcess): boolean => child.exitCode === null && (child.signalCode ?? null) === null;

/** Freezes a CLI so it starts nothing new while the table is read. False when it cannot be frozen (or on Windows). */
function freeze(child: SdkSpawnedProcess): boolean {
  if (child.pid === undefined || process.platform === 'win32') return false;
  try {
    return child.kill('SIGSTOP');
  } catch {
    return false;
  }
}

/**
 * True when a CLI in this state starts nothing new: stopped (`T`), or ended (`Z`; `X` on Linux) or exiting (an `E` flag
 * on macOS), as one that ends by itself just before the stop is. Linux's `t` is a debugger's stop, not the freeze.
 * shortcut: Linux does not mark an exiting process before it is a zombie, so one read in that gap is killed-partly.
 */
const startsNothing = (stat: string): boolean => /^[TZX]|E/.test(stat);

/**
 * Kills a frozen (or unfreezable) CLI's children from the table, then the CLI.
 * Its children are found by parent id, which they lose once the CLI is dead,
 * so they go first. A CLI not frozen, or missing from the table, has children
 * the table cannot be trusted to find: killed-partly. So is one the table
 * shows running, because a command of its undid the freeze (#276); the
 * children in the table are still killed then. The row is read in the first
 * few ms (3 to 5 observed, macOS): a CLI let run after that, for up to
 * `PS_TIMEOUT_MS` if the command also holds `ps`, is still reported killed.
 */
function killOne(child: SdkSpawnedProcess, frozen: boolean, table: readonly ProcRow[] | null, deps: StopDeps): Exclude<ChildKillOutcome, 'not-owned' | 'already-gone'> {
  // A Node child with no pid never started (exitCode -2, so it is not live here). shortcut: a live process from a
  // custom spawnChild that has no pid is reported killed without a sweep (security re-check N-3); give it a pid.
  const row = table?.find((r) => r.pid === child.pid);
  let childrenReached = child.pid === undefined || (frozen && row !== undefined);
  if (childrenReached && table !== null && child.pid !== undefined) {
    for (const target of stopTargets(child.pid, table)) childrenReached = signalTarget(deps, target) && childrenReached;
  }
  if (row !== undefined && !startsNothing(row.stat)) childrenReached = false;
  let sent: boolean;
  try {
    sent = child.kill('SIGKILL');
  } catch {
    sent = false;
  }
  if (!sent) {
    // Not left frozen, and asked to stop: the freeze set child.killed, so the SDK's own SIGTERM, which checks it, is
    // skipped (security re-check N-2).
    if (frozen) {
      for (const signal of ['SIGCONT', 'SIGTERM'] as const) {
        try {
          child.kill(signal);
        } catch {
          // Nothing more to do.
        }
      }
    }
    return 'failed';
  }
  return childrenReached ? 'killed' : 'killed-partly';
}

/** A fresh owner for one run. `spawnChild` is the seam the session's `spawnChild` dependency fills; `deps` the stop's. */
export function createChildOwner(spawnChild: SpawnChildFn = spawnChildProcess, deps: StopDeps = realStopDeps): ChildOwner {
  const children: SdkSpawnedProcess[] = [];
  let killSent = false;
  const endedBadly = (child: SdkSpawnedProcess): boolean =>
    (child.exitCode !== null && child.exitCode !== 0) || (!killSent && (child.signalCode ?? null) !== null);
  return {
    spawn: (options) => {
      const child = spawnChild(options);
      children.push(child);
      return child;
    },
    owned: () => children.length > 0,
    kill: () => {
      if (children.length === 0) return 'not-owned';
      // Freeze every live CLI first, read the table once, then kill.
      const live = children.filter(isLive);
      const frozen = live.map(freeze);
      const table = frozen.some(Boolean) ? readOrNull(deps) : null;
      const outcomes: Exclude<ChildKillOutcome, 'not-owned'>[] = [
        ...live.map((c, i) => killOne(c, frozen[i] === true, table, deps)),
        ...(live.length < children.length ? (['already-gone'] as const) : []),
      ];
      killSent = killSent || outcomes.includes('killed') || outcomes.includes('killed-partly');
      if (outcomes.includes('failed')) return 'failed';
      if (outcomes.includes('killed-partly')) return 'killed-partly';
      return outcomes.includes('killed') ? 'killed' : 'already-gone';
    },
    stderrTail: async () => {
      const failed = children.filter(endedBadly).at(-1);
      return failed === undefined ? '' : stderrTailOf(failed);
    },
  };
}
