import { describe, expect, it } from 'vitest';
import { REVIEWED_REFUSED_TOOLS } from '../internal/tool-targets.js';
import { BUNDLED_AGENT_NAMES } from './agent-definitions.js';
import { checkInit, initCheckWarning, isRuledTool, INIT_CHECK_LIST_MAX } from './init-check.js';

const init = (tools: unknown, agents: unknown = ['general-purpose']): Record<string, unknown> => ({
  type: 'system',
  subtype: 'init',
  tools,
  agents,
});
const admitted = new Set([...BUNDLED_AGENT_NAMES, 'helper']);

describe('isRuledTool: every name the harness has ruled on', () => {
  it.each([
    ['Read', 'a gated table tool'],
    ['Bash', 'a gated code runner'],
    ['REPL', 'a denied code runner'],
    ['Monitor', 'a denied code runner (#248)'],
    ['Artifact', 'DENIED_TOOLS'],
    ['ArtifactCheck', 'DENIED_TOOLS (binary-only)'],
    ['AskUserQuestion', 'an acknowledged tool'],
    ['mcp__github__create_issue', 'an MCP tool (ruled by the server list)'],
  ])('%s is ruled (%s)', (name) => {
    expect(isRuledTool(name)).toBe(true);
  });

  it('every reviewed-refused tool is ruled', () => {
    for (const name of Object.keys(REVIEWED_REFUSED_TOOLS)) expect(isRuledTool(name), name).toBe(true);
  });

  it("the CLI's init name for the Agent tool is ruled: an ordinary run's list is clean (#105)", () => {
    // The built-in names CLI 2.1.312 sent in a default run's init message (keyless run, 23/12/2026).
    const tools = [
      'Task', 'Bash', 'Edit', 'EnterWorktree', 'ExitWorktree', 'ListAgents', 'Monitor', 'NotebookEdit', 'Read', 'ReportFindings',
      'ScheduleWakeup', 'SendMessage', 'Skill', 'TaskStop', 'ToolSearch', 'WebFetch', 'WebSearch', 'Workflow', 'Write',
    ];
    expect(checkInit(init(tools), admitted)).toMatchObject({ state: 'clean', unruledTools: [], unruledToolCount: 0 });
    expect(checkInit(init([...tools, 'FutureTool']), admitted)).toMatchObject({ state: 'found', unruledTools: ['FutureTool'] });
  });

  it.each(['FutureTool', 'read', 'task', 'Tasks', 'mcp_', ''])('%j is unruled', (name) => {
    expect(isRuledTool(name)).toBe(false);
  });
});

describe('checkInit: three states', () => {
  it('clean when every tool is ruled and every agent admitted', () => {
    expect(checkInit(init(['Read', 'Bash', 'mcp__x__y'], ['general-purpose', 'helper']), admitted)).toEqual({
      state: 'clean',
      unruledTools: [],
      unknownAgents: [],
      unruledToolCount: 0,
      unknownAgentCount: 0,
    });
  });

  it('found: names each unruled tool and each unknown agent, in init order, deduplicated', () => {
    expect(checkInit(init(['Read', 'NewTool', 'Other', 'NewTool'], ['Explore', 'plugin:spy', 'plugin:spy']), admitted)).toEqual({
      state: 'found',
      unruledTools: ['NewTool', 'Other'],
      unknownAgents: ['plugin:spy'],
      unruledToolCount: 2,
      unknownAgentCount: 1,
    });
  });

  it.each([
    ['tools missing', { type: 'system', subtype: 'init', agents: [] }],
    ['tools not an array', init('Read')],
    ['agents missing', { type: 'system', subtype: 'init', tools: [] }],
    ['agents not an array', init([], { a: 1 })],
    ['not an object', null],
  ])('not-run when %s', (_label, message) => {
    expect(checkInit(message, admitted).state).toBe('not-run');
  });

  it('a non-string entry counts as unruled / unknown (it cannot be shown to be ruled)', () => {
    const result = checkInit(init(['Read', 7], [null]), admitted);
    expect(result.state).toBe('found');
    expect(result.unruledTools).toEqual(['(non-string)']);
    expect(result.unknownAgents).toEqual(['(non-string)']);
  });

  it('strips control characters and bounds each name and the list', () => {
    const tools = ['Evil\u001b[2J', 'x'.repeat(500), ...Array.from({ length: 40 }, (_, i) => `T${i}`)];
    const result = checkInit(init(tools), admitted);
    expect(result.unruledTools[0]).toBe('Evil [2J');
    expect(result.unruledTools[1]?.length).toBeLessThanOrEqual(64);
    expect(result.unruledTools).toHaveLength(INIT_CHECK_LIST_MAX);
    expect(result.unruledToolCount).toBe(42);
  });

  it('strips bidi controls from a shown name', () => {
    expect(checkInit(init(['Evil\u202Eloot']), admitted).unruledTools).toEqual(['Evil loot']);
  });

  it('a name that only cleans to a ruled name stays unruled (judged on the raw name)', () => {
    expect(checkInit(init(['Re\u0000ad']), admitted).unruledTools).toEqual(['Re ad']);
  });
});

describe('checkInit: the plugins of a run with no setting source (ADR-0051)', () => {
  // Entries as CLI 2.1.357 sends them (keyless run, 26/12/2026): its own, and one a file in the config folder named.
  const BUILT_IN = { name: 'cc-plugin-verbs', path: 'builtin', source: 'cc-plugin-verbs@builtin' };
  const PLANTED = { name: 'planted', path: '/h/planted-plugin', source: 'planted@inline', version: '0.1.0' };
  const withPlugins = (plugins: unknown): Record<string, unknown> => ({ ...init(['Read']), plugins });
  const CLEAN = { state: 'clean', unruledTools: [], unknownAgents: [], unruledToolCount: 0, unknownAgentCount: 0 };

  it('finds each one that is not built in, once, by its path', () => {
    const found = checkInit(withPlugins([PLANTED, BUILT_IN, PLANTED]), admitted, []);
    expect(found).toEqual({ ...CLEAN, state: 'found', foreignPlugins: ['/h/planted-plugin'], foreignPluginCount: 1 });
  });

  it('tells two apart that lie deep in the same folder, by the end of their paths', () => {
    const cache = '/Users/jess/.harness/claude-config/plugins/cache/some-market-place';
    const found = checkInit(withPlugins(['first', 'second'].map((name) => ({ name, path: `${cache}/${name}/1.0.0` }))), admitted, []);
    expect([found.foreignPluginCount, found.foreignPlugins?.map((path) => path.slice(-13))]).toEqual([2, ['e/first/1.0.0', '/second/1.0.0']]);
  });

  it.each([
    ['only built-in ones', [BUILT_IN], []],
    ['no plugin list in the message', undefined, []],
    ['a setting source, which may bring some', [BUILT_IN, PLANTED], ['project']],
  ] as const)('is clean with %s, and says nothing of plugins', (_label, plugins, sources) => {
    expect(checkInit(withPlugins(plugins), admitted, sources)).toEqual(CLEAN);
  });

  it.each([
    ['no path', { name: 'p' }],
    ['a path that is not a string', { name: 'p', path: 7 }],
    ['a name in place of an entry', 'builtin'],
    ['null', null],
  ])('an entry with %s counts: it cannot be shown to be built in', (_label, entry) => {
    expect(checkInit(withPlugins([BUILT_IN, entry]), admitted, [])).toMatchObject({ state: 'found', foreignPlugins: ['(non-string)'], foreignPluginCount: 1 });
  });

  it('cleans each path and caps the list, not the count', () => {
    const many = Array.from({ length: INIT_CHECK_LIST_MAX + 3 }, (_, i) => ({ name: 'p', path: `/p${i}\u001b[2J` }));
    const found = checkInit(withPlugins(many), admitted, []);
    expect(found.foreignPlugins).toHaveLength(INIT_CHECK_LIST_MAX);
    expect(found.foreignPlugins?.[0]).toBe('/p0 [2J');
    expect(found.foreignPluginCount).toBe(INIT_CHECK_LIST_MAX + 3);
  });
});

describe('initCheckWarning', () => {
  it('names the plugins a run with no setting source got', () => {
    const line = initCheckWarning({ state: 'found', unruledTools: [], unknownAgents: [], unruledToolCount: 0, unknownAgentCount: 0, foreignPlugins: ['/h/a', '/h/b'], foreignPluginCount: 3 });
    expect(line).toBe('init check: plugins, though this run has no setting source to bring them (disableAllHooks is set): /h/a, /h/b and 1 more (#229)');
  });

  it('is null when clean', () => {
    expect(initCheckWarning({ state: 'clean', unruledTools: [], unknownAgents: [], unruledToolCount: 0, unknownAgentCount: 0 })).toBeNull();
  });

  it('says the check did not run', () => {
    expect(initCheckWarning({ state: 'not-run', unruledTools: [], unknownAgents: [], unruledToolCount: 0, unknownAgentCount: 0 })).toMatch(/^init check did not run/);
  });

  it('names the unruled tools and the unknown agents and says both are refused', () => {
    const line = initCheckWarning({ state: 'found', unruledTools: ['NewTool'], unknownAgents: ['spy'], unruledToolCount: 1, unknownAgentCount: 1 });
    expect(line).toContain('NewTool');
    expect(line).toContain('spy');
    expect(line).toMatch(/refuse/);
    expect(line).not.toMatch(/more/);
  });

  it('says how many names a capped list left out', () => {
    const line = initCheckWarning({ state: 'found', unruledTools: ['A', 'B'], unknownAgents: [], unruledToolCount: 5, unknownAgentCount: 0 });
    expect(line).toContain('A, B and 3 more');
    expect(line).not.toContain('agents');
  });
});
