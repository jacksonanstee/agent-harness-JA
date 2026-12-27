import {
  ALLOWED_TOOL_NAMES,
  CODE_EXECUTING_TOOLS,
  DENIED_TOOLS,
  MCP_TOOL_PREFIX,
  REVIEWED_REFUSED_TOOLS,
} from '../internal/tool-targets.js';
import { sanitizeControlChars, stripBidi, truncateTailWellFormed, truncateWellFormed } from '../internal/sanitize.js';
import type { SettingSource } from './sdk-settings.js';

/**
 * Run-time check of the SDK's `system/init` message (issue #229, ADR-0046).
 * `init.tools` is the CLI's own statement of the tools a session has, so it
 * catches a tool an SDK bump adds on an operator's machine, which the CI count
 * of definition sites cannot (ADR-0045 D6). `init.agents` lists the agent
 * names that won precedence; a name that is neither bundled nor defined by a
 * scanned file came from somewhere the scan does not read (a plugin, a plugin
 * registering one at run time). Both stay refused: the default-deny refuses an
 * unruled tool, and the session refuses an Agent call naming an unscanned
 * agent. This check only makes them visible.
 *
 * `init.plugins` lists what the CLI loaded as a plugin (ADR-0051). A run with
 * no setting source should have the CLI's own and no other: one more was named
 * by a file in the config folder, which a script the agent runs can write, or
 * by managed settings. Such a run also sets `disableAllHooks`, and the CLI
 * lists the plugin all the same (OBSERVED, CLI 2.1.357, 26/12/2026).
 */

/** didn't run / ran clean / ran and found something. */
export type InitCheckState = 'not-run' | 'clean' | 'found';

export interface InitCheck {
  readonly state: InitCheckState;
  /** At most INIT_CHECK_LIST_MAX names, cleaned and bounded. */
  readonly unruledTools: readonly string[];
  readonly unknownAgents: readonly string[];
  /** How many distinct names each list had before the cap, so a truncated list says so. */
  readonly unruledToolCount: number;
  readonly unknownAgentCount: number;
  /** Paths of plugins that are not the CLI's own, capped like the names; with their count, only in a run with no setting source that has one. */
  readonly foreignPlugins?: readonly string[];
  readonly foreignPluginCount?: number;
}

export const INIT_CHECK_NOT_RUN: InitCheck = Object.freeze({
  state: 'not-run',
  unruledTools: [],
  unknownAgents: [],
  unruledToolCount: 0,
  unknownAgentCount: 0,
});

/** At most this many names per list are kept; each name at most INIT_CHECK_NAME_MAX characters, the ellipsis included. */
export const INIT_CHECK_LIST_MAX = 16;
export const INIT_CHECK_NAME_MAX = 64;
const NON_STRING = '(non-string)';

/** What `init.tools` calls the Agent tool (CLI 2.1.312); requests and hooks say `Agent`. */
const INIT_AGENT_NAME = 'Task';

/** The path `init.plugins` gives for each of the CLI's own plugins (CLI 2.1.357). A loaded folder has its full path there. */
const BUILT_IN_PLUGIN_PATH = 'builtin';

/** True when the harness has a ruling for `name`: allowed, denied, reviewed-refused, or an MCP tool (ruled by the server list). */
export function isRuledTool(name: string): boolean {
  if (name.startsWith(MCP_TOOL_PREFIX) && name.length > MCP_TOOL_PREFIX.length) return true;
  return (
    name === INIT_AGENT_NAME ||
    ALLOWED_TOOL_NAMES.has(name) ||
    Object.hasOwn(DENIED_TOOLS, name) ||
    Object.hasOwn(CODE_EXECUTING_TOOLS, name) ||
    Object.hasOwn(REVIEWED_REFUSED_TOOLS, name)
  );
}

const display = (name: unknown, cut: typeof truncateWellFormed): string =>
  typeof name === 'string' ? cut(stripBidi(sanitizeControlChars(name)), INIT_CHECK_NAME_MAX - 1) : NON_STRING;

/** Each entry failing `isKnown`, judged on the raw value and shown cleaned and `cut`, deduplicated; the list is capped, the count is not. */
function unknownNames(list: readonly unknown[], isKnown: (name: string) => boolean, cut = truncateWellFormed): { names: string[]; count: number } {
  const seen = new Set<string>();
  for (const entry of list) {
    if (typeof entry === 'string' && isKnown(entry)) continue;
    seen.add(display(entry, cut));
  }
  return { names: [...seen].slice(0, INIT_CHECK_LIST_MAX), count: seen.size };
}

const pathOf = (plugin: unknown): unknown => (plugin as { path?: unknown } | null)?.path;

/**
 * Checks an init message's tools against the rulings, its agents against the admitted names and, for a run with no
 * setting source, its plugins against the CLI's own. A message without a plugin list is not judged on it.
 */
export function checkInit(message: unknown, admittedAgents: ReadonlySet<string>, settingSources: readonly SettingSource[] = []): InitCheck {
  if (typeof message !== 'object' || message === null) return INIT_CHECK_NOT_RUN;
  const { tools, agents, plugins } = message as Record<string, unknown>;
  if (!Array.isArray(tools) || !Array.isArray(agents)) return INIT_CHECK_NOT_RUN;
  const toolNames = unknownNames(tools as unknown[], isRuledTool);
  const agentNames = unknownNames(agents as unknown[], (name) => admittedAgents.has(name));
  const pluginPaths = settingSources.length === 0 && Array.isArray(plugins) ? plugins.map(pathOf) : [];
  const foreign = unknownNames(pluginPaths, (path) => path === BUILT_IN_PLUGIN_PATH, truncateTailWellFormed);
  const state: InitCheckState = toolNames.count + agentNames.count + foreign.count === 0 ? 'clean' : 'found';
  return {
    state,
    unruledTools: toolNames.names,
    unknownAgents: agentNames.names,
    unruledToolCount: toolNames.count,
    unknownAgentCount: agentNames.count,
    ...(foreign.count > 0 ? { foreignPlugins: foreign.names, foreignPluginCount: foreign.count } : {}),
  };
}

/** The operator line for a check, or null when it ran clean. */
export function initCheckWarning(check: InitCheck): string | null {
  if (check.state === 'clean') return null;
  if (check.state === 'not-run') {
    return 'init check did not run: the SDK sent no init message with tool and agent lists, so new tools and unscanned agents are not reported (they are still refused) (#229)';
  }
  const parts: string[] = [];
  const listed = (names: readonly string[], count: number): string =>
    `${names.join(', ')}${count > names.length ? ` and ${count - names.length} more` : ''}`;
  if (check.unruledToolCount > 0) {
    parts.push(`tools the harness has not ruled on, refused by the default-deny: ${listed(check.unruledTools, check.unruledToolCount)}`);
  }
  if (check.unknownAgentCount > 0) {
    parts.push(
      `agents no scanned file or bundled definition names (a plugin?), refused if called: ${listed(check.unknownAgents, check.unknownAgentCount)}`,
    );
  }
  if (check.foreignPlugins !== undefined) {
    parts.push(
      `plugins, though this run has no setting source to bring them (disableAllHooks is set): ${listed(check.foreignPlugins, check.foreignPluginCount ?? 0)}`,
    );
  }
  return `init check: ${parts.join('; ')} (#229)`;
}
