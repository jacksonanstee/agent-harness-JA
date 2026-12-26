# ADR-0047: offer the model only reviewed built-in tools

- **Status:** Accepted
- **Date:** 2026-12-23
- **Requirements:** issue #105; security-model R-9 (narrowed), R-24, R-25.
- **Amends:** ADR-0033, ADR-0040, ADR-0044, ADR-0045 and ADR-0046 (their #105 revisit items are closed by this record, except `skills` in ADR-0040).

## Context

Since ADR-0045 a hook refuses every built-in tool the harness has not reviewed. The model was still offered those tools, so it could spend turns on calls that were always refused. The owner first ruled for a default-on `allowedTools` list with an operator opt-in (19/10/2026), subject to a live check.

The check ran the bundled CLI 2.1.312 (SDK 0.3.312, macOS arm64) against a mock API, three runs per case:

- `allowedTools` removes nothing. It pre-approves what it names: a Write that is normally refused in a headless run went through.
- `disallowedTools` removes only the names it lists, so it cannot cover a tool nobody knows about.
- `tools` removes every built-in tool it does not list, except StructuredOutput, which the CLI adds when a run asks for an output format. It can also switch on tools the CLI leaves off by default, such as Grep and Glob. It does not affect MCP tools.
- A removed tool did not come back through ToolSearch, a `general-purpose` subagent or an agent file that named it.

## Decision

1. The primary session always passes `tools`. The list (`OFFERED_TOOLS`) holds only tools that the CLI offers by default and the harness allows. `allowedTools` is never passed.
2. Every other allowed tool is recorded with the reason it is not offered. A test fails for a tool that is in neither list.
3. There is no operator opt-in. The hook would still refuse an unreviewed tool, so offering one only wastes turns.
4. Workflow is offered only when Claude Code settings are inherited. Without them nothing can approve it, except perhaps a managed settings file (not tested).
5. Grep and Glob are not offered. A rule that denies Read by name would not cover them.
6. The hook and the MCP server list stay as the second check.

## Consequences

- The first request's tool definitions shrink by about 47% by default. They grow by about 32% when settings are inherited.
- A removed tool never reaches the hooks, so a run records no denial for it.
- A library caller that used a refused tool with its own hooks loses that tool.
- The init check would not notice a CLI that ignored `tools`. Repeat the check above on each SDK bump.

**Not tested:** paid runs, other bundled agents, Workflow's own agents, managed settings, and an inherited `permissions.allow` rule together with `tools`.

*Amended 23/12/2026:* the list has a second effect. With `project` settings inherited, the CLI gives a subagent that has the Skill tool a list of skill and command descriptions, which no harness scan reads. Without Skill in `tools` there is no such list. A test keeps Skill out of the list, and the `skill-list` scenario in `scripts/mock-cli-probe.mjs` checks the CLI: run it on each SDK bump.

## Revisit if

- A later CLI changes what `tools` does or which tools it offers by default.
- A use case needs Grep, Glob or a refused tool.
- Workflow can be approved without inherited settings (#211).
