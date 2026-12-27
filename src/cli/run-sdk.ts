import { SETTING_SOURCES } from '../security/index.js';
import type { SettingSource } from '../security/index.js';

// #140, ADR-0040 D2: the operator start line for inherited Claude Code settings.
// Null for the isolated default (`[]`), so a default run prints nothing. The
// members print in SETTING_SOURCES order, deduplicated, whatever the file order.
export function sdkStartLine(sources: readonly SettingSource[]): string | null {
  const inherited = SETTING_SOURCES.filter((source) => sources.includes(source));
  if (inherited.length === 0) return null;
  const line = `[harness] claude code settings: inherited (${inherited.join(', ')}); their permission rules, hooks, plugins, MCP servers and CLAUDE.md files apply to this run`;
  // Without "user" the CLI has a config folder of its own, and the `.claude.json` in it holds nothing of the user's (ADR-0051).
  return inherited.includes('user') ? line : `${line}; what your ~/.claude.json holds for this project does not`;
}
