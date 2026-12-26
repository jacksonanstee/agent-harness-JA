import type { ChildOwner } from './child-process.js';
import type { SdkPostToolUseFailureInput, SdkPreCompactCallback, SdkResultMessage } from './types.js';

/**
 * The full-context stop (issue #258): a run whose context is full ends there,
 * with one stop reason, whichever of three layers sees it first.
 *
 * 1. The CLI ends the run itself, because the harness sets
 *    `FULL_CONTEXT_STOP_SWITCH` (`src/internal/child-env.ts`). This is the
 *    normal way. Its result says `success` with `is_error` and a
 *    `terminal_reason`, and the SDK then throws (OBSERVED, loopback mock,
 *    CLI 2.1.312, 23/12/2026); `endedAtFullContext` recognises it.
 * 2. The CLI calls the `PreCompact` hook: the callback kills the child.
 * 3. The stream carries a `compact_boundary` message: the session kills the
 *    child. The last resort, since it does not depend on a hook being called.
 *    It covers the main conversation only: a subagent's boundary was not on
 *    the stream (OBSERVED, 3 runs, same date), while 1 and 2 cover both.
 */

/** The `resultSubtype` of a run that ended at a full context. The harness's own value: the SDK has none for this. */
export const CONTEXT_FULL_SUBTYPE = 'error_context_full';

const CONTEXT_FULL_REASONS: ReadonlySet<unknown> = new Set(['blocking_limit', 'prompt_too_long']);

/** True for the result the CLI sends when it ended the run at a full context. */
export function endedAtFullContext(message: SdkResultMessage): boolean {
  return message.is_error === true && CONTEXT_FULL_REASONS.has(message.terminal_reason);
}

/** The line for a subagent that ended at a full context. Only the subagent ends, and the run can still succeed. */
export const SUBAGENT_CONTEXT_FULL_WARNING = 'context full: a subagent ended before it finished its task; the run goes on without the rest of its work';

/** The CLI's own words for it (OBSERVED, CLI 2.1.312, 23/12/2026). If they change, only the warning is lost. */
const SUBAGENT_CONTEXT_FULL_ERROR = 'Agent terminated early due to an API error: Prompt is too long';

export function subagentEndedAtFullContext(input: SdkPostToolUseFailureInput): boolean {
  return input.tool_name === 'Agent' && typeof input.error === 'string' && input.error.startsWith(SUBAGENT_CONTEXT_FULL_ERROR);
}

export interface ContextStop {
  /** Registered by the session under `PreCompact`. Reads nothing. Never throws: the CLI carries on after a hook that fails. */
  readonly preCompactCallback: SdkPreCompactCallback;
  /** Kills the child, then aborts the query. Once; never throws. */
  stop(): void;
  /** The line to warn with, once there has been a stop. */
  stopped(): string | null;
}

/** A fresh stop for one run, over the processes that run's owner holds. */
export function createContextStop(child: Pick<ChildOwner, 'kill'>, abort: () => void): ContextStop {
  let line: string | null = null;
  const stop = (): void => {
    if (line !== null) return;
    let ended = false;
    try {
      const outcome = child.kill();
      ended = outcome === 'killed' || outcome === 'already-gone';
    } catch {
      // Reported below as a process that may still be running.
    }
    line = `context full: the CLI did not end the run itself, so the harness did; the CLI process ${ended ? 'was ended at once' : 'or one it started may still be running'}`;
    try {
      abort();
    } catch {
      // The child has been dealt with and the stop is recorded; an abort that throws changes neither.
    }
  };
  return {
    preCompactCallback: async () => {
      stop();
      return { decision: 'block', reason: 'harness: the context is full, so the run was stopped (#258)' };
    },
    stop,
    stopped: () => line,
  };
}
