import { sanitizeControlChars, truncateWellFormed } from '../internal/sanitize.js';
import type { ChildKillOutcome, ChildOwner } from './child-process.js';
import { killLine } from './hook-canary.js';
import type { SdkMessage } from './types.js';

/**
 * The dropped-settings stop (ADR-0051). One wrong type in a settings object, and the CLI leaves the whole object out: the
 * deny rules, the forced variables and, without `failIfUnavailable`, the sandbox. Then it carries on, and the model read a
 * file that a rule in that object denied. A bad entry in a list is left out alone.
 *
 * The CLI's one sign of either is a message with this tag; the answer to `initialize` still says `settings_applied: true`.
 * The message came right after the init message and before the first request, so before any tool. The CLI sends it only to
 * the SDK: when CLAUDE_CODE_ENTRYPOINT and CLAUDE_AGENT_SDK_VERSION are the ones the SDK sets. It leaves an inherited entry
 * point as it is, so `buildChildEnv` has to take that away. All OBSERVED in keyless runs, CLI 2.1.357, 25/12/2026;
 * settings-types.sdk-parity.test.ts asks the installed CLI again.
 *
 * The session stops whichever settings the message names, those of a file it was told to load too: the CLI's words are not
 * for parsing, and a rule left out of a project's file is protection its owner counts on. A file the run does not load
 * gives no message.
 *
 * Not seen by this: a wrong type inside `managedSettings` or inside one variable of `env`, which the CLI drops in silence.
 * Both are fixed objects of the harness's own, pinned by their tests.
 */
const SETTINGS_NOT_IN_EFFECT_TAG = 'settings_not_in_effect';

/** Bounds the CLI's words in the warning: enough for several entries. */
const CLI_WORDS_MAX = 1000;

/** Thrown by `Session.run` when the CLI says it left settings out. The run is stopped first; the stop hook and the telemetry rows are still written. */
export class SettingsNotInEffect extends Error {
  /** What the kill did. */
  readonly killOutcome: ChildKillOutcome;
  constructor(killOutcome: ChildKillOutcome) {
    super(
      'settings not in effect: the bundled CLI left out settings it was given, so rules that keep the agent away from files ' +
        'may be off. The run was stopped. Fix the settings the CLI names in the warning',
    );
    this.name = 'SettingsNotInEffect';
    this.killOutcome = killOutcome;
  }
}

export interface SettingsDroppedStop {
  readonly error: SettingsNotInEffect;
  readonly warnings: readonly string[];
}

/**
 * The check on one message, made before the session uses it. Null to carry on. Otherwise the child has been killed, and the
 * caller must abort the query, read nothing more and end the run with `error`. `redact` gets the CLI's words whole: they can
 * quote a rule from a settings file, and a secret in it.
 */
export function settingsDropped(message: SdkMessage, child: Pick<ChildOwner, 'kill'>, redact: (text: string) => string): SettingsDroppedStop | null {
  const { type, tag, content } = message as { type: string; tag?: unknown; content?: unknown };
  if (type !== 'system' || tag !== SETTINGS_NOT_IN_EFFECT_TAG) return null;
  const error = new SettingsNotInEffect(child.kill());
  const words = typeof content === 'string' ? truncateWellFormed(sanitizeControlChars(redact(content)), CLI_WORDS_MAX) : '(no text)';
  return { error, warnings: [error.message, `settings not in effect: the CLI said: ${words}`, killLine('settings not in effect', error.killOutcome)] };
}
