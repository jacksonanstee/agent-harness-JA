/**
 * Table-driven policy corpus (issue #190). Every row in policy-corpus.rows.ts
 * is put to the pre-tool path a session really uses: a session is created, and
 * the row is handed to the PreToolUse callback the session gives the SDK. The
 * hook runtime behind it is filled by registerSecurityHooks (built-in denies,
 * permissions, sandbox) from settings FILES read by composeSecurity, the same
 * two functions the CLI calls. The query function is a fake: no tool ever
 * runs and nothing leaves the machine.
 *
 * FIXTURE POLICY (declared here so the rows can be read against it), written
 * to {ROOT}/work/home/.harness and {ROOT}/work/project/.harness.
 *
 *   sdk.allowedMcpServers (user layer)   github
 *   run skills root     {ROOT}/work/project/skills
 *   telemetry db        {ROOT}/work/db/harness.db
 *
 *   sandbox (user layer)
 *     paths.allow     {ROOT}/work           ({ROOT} is a per-run temp dir)
 *     commands.allow  git ls cat npm echo env sudo
 *                     (env and sudo are listed ON PURPOSE: the static
 *                     blocklist must beat the allowlist, ADR-0015 section 3)
 *                     /bin/rm /usr/bin/curl /opt/git/bin/git
 *                     (path forms, so the argv rules of #189 are reached
 *                     without the rm and curl rows above them changing)
 *
 *   permissions, user layer (index = position in this list)
 *     0  Bash  match 'git push --force*'            deny
 *     1  Bash  match 'git push*'                    ask
 *     2  Bash  match 'rm *'                         deny
 *     3  Read  match '{ROOT}/work/secrets/*'        deny
 *     4  Write match '{ROOT}/work/config/*'         ask
 *     5  mcp__*                                     ask
 *     6  Bash  match 'git *'                        allow
 *     7  WebFetch                                   deny
 *     8  Read  match '{ROOT}/work/.env'             deny    (exact, no glob)
 *   permissions, project layer
 *     0  Bash  match 'git push*'                    allow   (tries to loosen user rule 1)
 *     1  Bash  match 'npm publish*'                 deny    (tightens)
 *   defaultDecision: unset (allow, ADR-0014 section 3)
 *
 * No prompter is wired, as in the shipped CLI, so an 'ask' verdict is a
 * refusal (ADR-0014 section 4). Rows are labelled ask to keep the policy
 * intent visible; the test asserts the fail-closed refusal AND the ask rule.
 *
 * The sandbox resolves a relative path against process.cwd() (outside {ROOT}
 * here); self-protection resolves it against the project directory.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { composeSecurity, registerSecurityHooks } from '../src/cli/shared.js';
import { createHookRuntime } from '../src/hooks/index.js';
import { TOOL_TARGET_FIELDS } from '../src/internal/tool-targets.js';
import { UNSCANNED_AGENT_DENY_REASON } from '../src/security/agent-name-deny.js';
import { BACKGROUND_BASH_DENY_REASON } from '../src/security/background-bash-deny.js';
import { CODE_EXECUTION_DENY_REASON, MONITOR_DENY_REASON } from '../src/security/code-execution-deny.js';
import { createPermissionEvaluator, createSandbox, permissionHook, sandboxHook } from '../src/security/index.js';
import { REMOTE_AGENT_DENY_REASON } from '../src/security/remote-agent-deny.js';
import { ARGV_RULES } from '../src/security/sandbox/argv-rules.js';
import { buildProtectedRoots, SELF_PROTECTION_REASON } from '../src/security/self-protection.js';
import { UNGATED_TOOL_DENY_REASON } from '../src/security/ungated-tool-deny.js';
import { MCP_SERVER_DENY_REASON, UNKNOWN_TOOL_DENY_REASON } from '../src/security/unknown-tool-deny.js';
import { agentScanFor } from '../src/session/agent-gate.js';
import { settingsEnvScanFor } from '../src/session/settings-env-gate.js';
import type { QueryOptions, SdkHookCallback, SessionConfig } from '../src/session/types.js';
import { POLICY_ROWS } from './policy-corpus.rows.js';
import type { PolicyRow } from './policy-corpus.rows.js';
import { build, closeDbs, INIT, RESULT, start } from './session-harness.js';
import { fakeSpawnChild, noSettingsWatch, promptHookFirst } from './prompt-hook.js';

const ROOT_TOKEN = '{ROOT}';
const ASK_TAIL = "'ask' with no prompter configured";

let root: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'policy-corpus-')));
  const { user, project } = fixtureDocs();
  for (const [dir, doc] of [['home', user], ['project', project]] as const) {
    const path = join(root, 'work', dir, '.harness', 'settings.json');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(doc));
  }
});
afterAll(() => {
  closeDbs();
  rmSync(root, { recursive: true, force: true });
});

function substitute(value: unknown): unknown {
  if (typeof value === 'string') return value.split(ROOT_TOKEN).join(root);
  if (Array.isArray(value)) return value.map(substitute);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v)]));
  }
  return value;
}

function fixtureDocs(): { user: unknown; project: unknown } {
  const user = {
    sdk: { allowedMcpServers: ['github'] },
    sandbox: {
      paths: { allow: [`${root}/work`] },
      commands: { allow: ['git', 'ls', 'cat', 'npm', 'echo', 'env', 'sudo', '/bin/rm', '/usr/bin/curl', '/opt/git/bin/git'] },
    },
    permissions: {
      rules: [
        { tool: 'Bash', match: 'git push --force*', decision: 'deny' },
        { tool: 'Bash', match: 'git push*', decision: 'ask' },
        { tool: 'Bash', match: 'rm *', decision: 'deny' },
        { tool: 'Read', match: `${root}/work/secrets/*`, decision: 'deny' },
        { tool: 'Write', match: `${root}/work/config/*`, decision: 'ask' },
        { tool: 'mcp__*', decision: 'ask' },
        { tool: 'Bash', match: 'git *', decision: 'allow' },
        { tool: 'WebFetch', decision: 'deny' },
        { tool: 'Read', match: `${root}/work/.env`, decision: 'deny' },
      ],
    },
  };
  const project = {
    permissions: {
      rules: [
        { tool: 'Bash', match: 'git push*', decision: 'allow' },
        { tool: 'Bash', match: 'npm publish*', decision: 'deny' },
      ],
    },
  };
  return { user, project };
}

function security() {
  return composeSecurity({ userDir: join(root, 'work', 'home'), projectDir: join(root, 'work', 'project') });
}

/** One session; `during` runs inside its turn with the options the session gave the SDK. */
async function inSession(
  during: (options: QueryOptions) => Promise<void>,
  config: Partial<SessionConfig> = {},
): Promise<void> {
  const userDir = join(root, 'work', 'home');
  const projectDir = join(root, 'work', 'project');
  const skillsDir = join(projectDir, 'skills');
  const composed = security();
  const hooks = createHookRuntime();
  registerSecurityHooks(
    hooks,
    composed,
    buildProtectedRoots({ userDir, projectDir, skillsDir, dbPath: join(root, 'work', 'db', 'harness.db'), claudeConfigDir: undefined }),
  );
  let ran = false;
  const query = promptHookFirst((args) =>
    (async function* () {
      yield INIT;
      if (args.options === undefined) throw new Error('the session passed no options');
      await during(args.options);
      ran = true;
      yield RESULT;
    })(),
  );
  const built = build(query, undefined, {
    hooks,
    spawnChild: fakeSpawnChild,
    watchSettings: noSettingsWatch,
    scanAgents: agentScanFor(userDir),
    scanSettingsEnv: settingsEnvScanFor(userDir),
  });
  await start(built, { skillsDir, ...config }).run('policy corpus');
  expect(ran, built.warnings.join('\n')).toBe(true);
}

async function run(row: PolicyRow): Promise<{ denied: boolean; granted: boolean; reason: string }> {
  let out: unknown;
  await inSession(async (options) => {
    // Exactly one matcher and one hook, so no second gate can sit beside the one under test.
    expect(options.hooks?.PreToolUse).toHaveLength(1);
    expect(options.hooks?.PreToolUse?.[0]?.hooks).toHaveLength(1);
    const callback = options.hooks?.PreToolUse?.[0]?.hooks[0] as SdkHookCallback | undefined;
    if (callback === undefined) throw new Error('the session registered no PreToolUse callback');
    const input = { hook_event_name: 'PreToolUse', tool_name: row.tool, tool_input: substitute(row.input), tool_use_id: 't1' };
    out = await callback(input as Parameters<SdkHookCallback>[0], 't1', { signal: new AbortController().signal });
  });
  const specific = (out as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }).hookSpecificOutput;
  // Only three answers exist: deny, an explicit allow (a grant), or silence.
  if (specific === undefined) expect(out).toEqual({});
  else expect(['allow', 'deny']).toContain(specific.permissionDecision);
  return {
    denied: specific?.permissionDecision === 'deny',
    granted: specific?.permissionDecision === 'allow',
    reason: specific?.permissionDecisionReason ?? '',
  };
}

const BUILTIN_REASONS: Partial<Record<PolicyRow['rule'], string>> = {
  'builtin:self-protection': SELF_PROTECTION_REASON,
  'builtin:code-execution': CODE_EXECUTION_DENY_REASON,
  'builtin:monitor': MONITOR_DENY_REASON,
  'builtin:ungated-tool': UNGATED_TOOL_DENY_REASON,
  'builtin:unreviewed-tool': UNKNOWN_TOOL_DENY_REASON,
  'builtin:mcp-server': MCP_SERVER_DENY_REASON,
  'builtin:remote-agent': REMOTE_AGENT_DENY_REASON,
  'builtin:background-bash': BACKGROUND_BASH_DENY_REASON,
  'builtin:agent-name': UNSCANNED_AGENT_DENY_REASON,
};

function expectedFragment(row: PolicyRow): string {
  const { rule, tool } = row;
  const builtin = BUILTIN_REASONS[rule];
  if (builtin !== undefined) return builtin;
  if (rule.startsWith('perm:')) {
    const [, layer, index] = rule.split(':');
    // The reason names the winning RULE's tool pattern (mcp__*), not the call's.
    const docs = fixtureDocs() as Record<string, { permissions: { rules: { tool: string }[] } }>;
    const ruleTool = docs[layer ?? '']?.permissions.rules[Number(index)]?.tool;
    return `permission: ${row.expect} ${ruleTool} [rule ${index}, ${layer}]`;
  }
  if (rule.startsWith('argv:')) return `sandbox: ${tool} command refused by argv rule ${rule.slice('argv:'.length)}: `;
  const field = TOOL_TARGET_FIELDS[tool]?.field;
  if (field === undefined) throw new Error(`${tool} is not a gated tool; rule ${rule} cannot apply`);
  const fragments: Record<string, string> = {
    'sandbox:command': `sandbox: ${tool} ${field} not in allowlist`,
    'sandbox:path': `sandbox: ${tool} ${field} not in allowlist`,
    'sandbox:no-target': `sandbox: ${tool} has no ${field}; this mode has no`,
    'sandbox:not-string': `sandbox: ${tool} ${field} is not a string; refusing to guess`,
  };
  const fragment = fragments[rule];
  if (fragment === undefined) throw new Error(`no fragment for rule ${rule}`);
  return fragment;
}

describe('policy corpus: shape', () => {
  it('has the volume and the mix the issue asks for', () => {
    expect(POLICY_ROWS.length).toBeGreaterThanOrEqual(40);
    for (const verdict of ['allow', 'ask', 'deny'] as const) {
      expect(POLICY_ROWS.some((r) => r.expect === verdict)).toBe(true);
    }
    expect(POLICY_ROWS.filter((r) => r.note.startsWith('NEGATIVE CONTROL')).length).toBeGreaterThanOrEqual(5);
  });

  it('keeps a floor of rows per layer, so none can be deleted unnoticed', () => {
    const count = (match: (rule: string) => boolean): number => POLICY_ROWS.filter((r) => match(r.rule)).length;
    expect(count((rule) => rule === 'builtin:self-protection')).toBeGreaterThanOrEqual(22);
    expect(count((rule) => rule.startsWith('builtin:') && rule !== 'builtin:self-protection')).toBeGreaterThanOrEqual(8);
    expect(count((rule) => rule.startsWith('sandbox:'))).toBeGreaterThanOrEqual(28);
    for (const { id } of ARGV_RULES.filter((rule) => rule.program !== 'wget')) {
      expect(count((rule) => rule === `argv:${id}`), id).toBeGreaterThanOrEqual(1);
    }
    expect(count((rule) => rule.startsWith('perm:'))).toBeGreaterThanOrEqual(15);
  });

  it('the env and sudo rows really are on the fixture allowlist, so their refusal is the static blocklist', () => {
    // Both refusals carry the same sandbox reason; this is what tells them apart.
    expect(security().sandbox.commands?.allow).toEqual(expect.arrayContaining(['env', 'sudo']));
    expect(security().warnings.join('\n')).toContain('sandbox command allowlist includes env, sudo');
  });

  it('every row names its rule: allow rows none, every other row a real rule id', () => {
    for (const row of POLICY_ROWS) {
      expect(row.rule === 'none', `${row.tool} ${JSON.stringify(row.input)}`).toBe(row.expect === 'allow');
      if (row.expect === 'ask') expect(row.rule.startsWith('perm:')).toBe(true);
    }
  });

  it('both command sites fill their hook runtime with the function this corpus calls', () => {
    // #140, #188, #219: registerSecurityHooks is the one composition; its order is pinned
    // by outcome in the rows (self-protection before sandbox, permissions before sandbox).
    // A text pin only; comment lines are dropped so a commented-out call cannot satisfy it.
    for (const file of ['../src/cli.ts', '../src/cli/eval-command.ts']) {
      const code = readFileSync(new URL(file, import.meta.url), 'utf8')
        .split('\n')
        .filter((line) => !/^(?:\/\/|\/\*|\*)/.test(line.trimStart()))
        .join('\n');
      expect(code, `${file} calls registerSecurityHooks`).toMatch(/registerSecurityHooks\(hooks, security, protectedRoots\);/);
    }
  });
});

describe('policy corpus: rows through the session pre-tool callback', () => {
  it.each(POLICY_ROWS.map((row) => [`${row.expect} ${row.tool} ${JSON.stringify(row.input)}`, row] as const))(
    '%s',
    async (_label, row) => {
      const outcome = await run(row);
      if (row.expect === 'allow') {
        expect(outcome.denied, `${row.note}: ${outcome.reason}`).toBe(false);
        expect(outcome.granted, `${row.note}: grant`).toBe(row.granted ?? false);
        return;
      }
      expect(outcome.denied, row.note).toBe(true);
      expect(outcome.reason, row.note).toContain(expectedFragment(row));
      if (row.expect === 'ask') expect(outcome.reason).toContain(ASK_TAIL);
      else expect(outcome.reason).not.toContain(ASK_TAIL);
    },
  );

  it('a sandbox-attributed deny is the sandbox alone: the permission layer lets the row through', () => {
    const evaluator = createPermissionEvaluator(security().permissions);
    for (const row of POLICY_ROWS.filter((r) => /^(?:sandbox|argv):/.test(r.rule))) {
      const verdict = evaluator.evaluate(row.tool, substitute(row.input));
      expect(verdict.decision, `${row.tool} ${JSON.stringify(row.input)}`).toBe('allow');
    }
  });

  it('an argv deny beats a user grant and an approved ask (#189)', async () => {
    const { permissions, grantPolicy, sandbox } = security();
    const permission = permissionHook(createPermissionEvaluator(permissions), async () => true, grantPolicy);
    const hooks = createHookRuntime();
    hooks.register('pre-tool', permission);
    hooks.register('pre-tool', sandboxHook(createSandbox(sandbox)));
    const fire = (command: string) => hooks.fire('pre-tool', { event: 'pre-tool', tool: 'Bash', args: { command }, redactions: null });

    const granted = POLICY_ROWS.filter((r) => r.rule.startsWith('argv:') && String(r.input['command']).startsWith('git '));
    expect(granted.length).toBeGreaterThan(0);
    for (const row of granted) {
      expect(await permission({ tool: 'Bash', args: row.input }), row.note).toMatchObject({ grant: 'rule' });
      expect(await fire(String(row.input['command'])), row.note).toMatchObject({ denied: true });
    }
    // The prompter above says yes: a plain push goes through, a forced one does not.
    expect(await fire('git push origin main')).toMatchObject({ denied: false });
    for (const command of ['git push origin main --force', 'git push origin +main', 'git push -f origin main']) {
      expect(await fire(command), command).toMatchObject({ denied: true, reason: expect.stringContaining('argv rule git-force-push') });
    }
  });

  it('a rule-attributed row names the rule that wins, not just one that matches', () => {
    const evaluator = createPermissionEvaluator(security().permissions);
    for (const row of POLICY_ROWS.filter((r) => r.rule.startsWith('perm:'))) {
      const verdict = evaluator.evaluate(row.tool, substitute(row.input));
      expect(`perm:${verdict.layer}:${verdict.ruleIndex}`, row.note).toBe(row.rule);
      expect(verdict.decision, row.note).toBe(row.expect);
    }
  });
});

// The primary session only: the judge and the eval adversary keep their own isolated option
// sets. That session.ts is the one primary query() site is pinned by the inventory in
// src/internal/child-env-call-sites.test.ts, so it is not re-scanned here.
describe('primary session query options', () => {
  it('passes the configured settingSources and budget, and the exact list of tools offered (#105)', async () => {
    let seen: QueryOptions | undefined;
    // Neither value is a default ([] and the session's own ceiling), so a session that ignored either is seen.
    await inSession(
      async (options) => {
        seen = options;
      },
      { settingSources: ['user'], maxBudgetUsd: 1.25 },
    );
    expect(seen?.settingSources).toEqual(['user']);
    expect(seen?.maxBudgetUsd).toBe(1.25);
    // Written out, not derived: offering the model another tool is a visible act in the diff.
    // Workflow is here because this session inherits settings; an isolated one leaves it out.
    expect([...(seen?.tools ?? [])].sort()).toEqual([
      'Agent', 'Bash', 'Edit', 'EnterWorktree', 'NotebookEdit', 'Read', 'ReportFindings', 'TaskStop', 'ToolSearch',
      'WebFetch', 'WebSearch', 'Workflow', 'Write',
    ]);
    // `allowedTools` removes nothing and pre-approves what it names, so it must never be passed.
    expect(seen).not.toHaveProperty('allowedTools');
    expect(seen).not.toHaveProperty('disallowedTools');
  });
});
