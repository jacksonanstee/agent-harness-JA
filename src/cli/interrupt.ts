// Ctrl-C for `run` (issue #187 D5, ADR-0041). Before #187 the harness
// installed no SIGINT handler, so Node's default killed the process with no
// stop hook and no turn-cost row (R-21).

/**
 * Installs a one-shot SIGINT listener that calls `onFirst`. The listener
 * removes itself before calling it, so a SECOND Ctrl-C finds no listener and
 * Node's default action kills the process at once (the hard-kill escape when
 * cleanup hangs). Returns an idempotent uninstall for the end of the run.
 */
export function installSigintHandler(onFirst: () => void): () => void {
  const handler = (): void => {
    process.removeListener('SIGINT', handler);
    onFirst();
  };
  process.on('SIGINT', handler);
  return () => {
    process.removeListener('SIGINT', handler);
  };
}

/** The usual exit codes: 128 plus the signal's number. */
const END_SIGNALS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;

/**
 * Calls `cleanup` when this process ends, whether by a signal, a crash or a
 * normal exit (review-catch, #244: a paid child must not outlive the harness).
 * `cleanup` must be synchronous. SIGKILL cannot be caught, so it is not
 * covered. Returns an uninstall for the end of the run.
 *
 * Beside another SIGINT listener it leaves Ctrl-C to that one: `run`'s own
 * (installSigintHandler) stops the run at the first and removes itself, so
 * the second ends the process here.
 */
export function onHarnessEnd(cleanup: () => void): () => void {
  const signals = Object.entries(END_SIGNALS).map(([signal, code]) => {
    const end = (): void => {
      if (signal !== 'SIGINT' || process.listenerCount(signal) === 1) process.exit(code);
    };
    return [signal, end] as const;
  });
  for (const [signal, handler] of signals) process.on(signal, handler);
  process.on('exit', cleanup);
  return () => {
    for (const [signal, handler] of signals) process.removeListener(signal, handler);
    process.removeListener('exit', cleanup);
  };
}
