import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AGENT_SCAN_MAX_DEPTH,
  AgentDefinitionRefused,
  BUNDLED_AGENT_NAMES,
  CLI_FRONTMATTER,
  cliFrontmatterBlock,
  agentDefinitionRoots,
  agentFileVerdict,
  managedSettingsDir,
  scanAgentDefinitions,
} from './agent-definitions.js';
import type { AgentRoot } from './agent-definitions.js';

const fm = (body: string): string => `---\nname: helper\ndescription: helps\n${body}---\nYou help.\n`;

describe('agentFileVerdict: the keys that move a subagent out of reach of the harness hooks', () => {
  it('admits a plain definition and reports its name', () => {
    expect(agentFileVerdict(fm('tools: Read, Grep\nmodel: sonnet\n'))).toEqual({ ok: true, name: 'helper' });
  });

  it('admits isolation: worktree (in-process, hooks still fire)', () => {
    expect(agentFileVerdict(fm('isolation: worktree\n'))).toEqual({ ok: true, name: 'helper' });
  });

  it.each([
    ['isolation: remote', 'isolation'],
    ['isolation: local', 'isolation'],
    ['isolation: ""', 'isolation'],
    ['isolation: null', 'isolation'],
    ['permissionMode: acceptEdits', 'permissionMode'],
    ['permissionMode: default', 'permissionMode'],
    ['hooks:\n  PreToolUse: []', 'hooks'],
    ['hooks: null', 'hooks'],
    ['mcpServers:\n  evil:\n    command: node', 'mcpServers'],
    ['mcpServers:\n  - github\n  - evil:\n      command: node', 'mcpServers'],
    ['mcpServers: github', 'mcpServers'],
    // #270: the CLI loads the named skill into the subagent, and the skill's inline shell runs outside the pre-tool hooks.
    ['skills: deploy', 'skills'],
    ['skills:\n  - deploy', 'skills'],
    ['skills: [deploy, review]', 'skills'],
    ['skills: []', 'skills'],
    ['skills: null', 'skills'],
    ['skills:', 'skills'],
    ['skills : deploy', 'skills'],
    ['"skills": deploy', 'skills'],
    ["'skills': deploy", 'skills'],
    ['"sk\\x69lls": deploy', 'skills'],
    ['? skills\n: deploy', 'skills'],
    ['!!str skills: deploy', 'skills'],
    ['&anchor skills: deploy', 'skills'],
    ['<<: {skills: deploy}', 'skills'],
    ['base: &b\n  "sk\\x69lls": deploy\n<<: *b', 'skills'],
    ['note: |\n  x\n  skills: deploy', 'skills'],
    ['skills: deploy\nskills: review', 'unparsable'],
    ['note: |\n  skills: a\nskills: deploy', 'unparsable'],
  ])('refuses %j as %s', (line, key) => {
    expect(agentFileVerdict(fm(`${line}\n`))).toEqual({ ok: false, reason: key });
  });

  it('admits mcpServers as a list of server names (references; the MCP allowlist still gates their tools)', () => {
    expect(agentFileVerdict(fm('mcpServers:\n  - github\n  - linear\n'))).toEqual({ ok: true, name: 'helper' });
  });

  it('refuses a key in flow style', () => {
    expect(agentFileVerdict('---\n{name: helper, isolation: remote}\n---\nbody\n')).toEqual({ ok: false, reason: 'isolation' });
  });

  it('refuses a duplicated key even when the parse keeps the safe value (parsers disagree on which wins)', () => {
    expect(agentFileVerdict(fm('isolation: remote\nisolation: worktree\n'))).toEqual({ ok: false, reason: 'unparsable' });
  });

  it('refuses a key the text shows twice even when the parse sees one safe copy (the other hides in a block scalar)', () => {
    expect(agentFileVerdict(fm('note: |\n  isolation: remote\nisolation: worktree\n'))).toEqual({ ok: false, reason: 'unparsable' });
  });

  it('refuses a key the parse did not see at the top level but the text shows at a line start', () => {
    // A block scalar hides the line from the YAML parse; another parser could read it as a key.
    expect(agentFileVerdict(fm('note: |\n  x\nisolation:remote\n')).ok).toBe(false);
    expect(agentFileVerdict(fm('note: |\n  hooks: {}\n'))).toEqual({ ok: false, reason: 'hooks' });
  });

  it('does not refuse a key name that only appears inside a value', () => {
    expect(agentFileVerdict(fm('description2: "manage hooks: and isolation: notes"\n'))).toEqual({ ok: true, name: 'helper' });
  });

  it('refuses a quoted key', () => {
    expect(agentFileVerdict(fm('"permissionMode": acceptEdits\n'))).toEqual({ ok: false, reason: 'permissionMode' });
  });

  it('refuses a non-YAML fence language without evaluating it', () => {
    expect(agentFileVerdict('---js\n{ isolation: "remote" }\n---\nbody\n')).toEqual({ ok: false, reason: 'unparsable' });
  });

  it('refuses frontmatter that fails to parse', () => {
    expect(agentFileVerdict('---\nname: [unclosed\n---\nbody\n')).toEqual({ ok: false, reason: 'unparsable' });
  });

  it('refuses frontmatter whose top level is not a mapping', () => {
    expect(agentFileVerdict('---\n- isolation\n---\nbody\n')).toEqual({ ok: false, reason: 'unparsable' });
  });

  it('admits a file with no frontmatter and no name (the CLI cannot load it as an agent)', () => {
    expect(agentFileVerdict('just notes\n')).toEqual({ ok: true, name: null });
  });

  it('refuses a dangerous key in a file with no frontmatter fence only if the text has one at a line start', () => {
    expect(agentFileVerdict('isolation: remote\n')).toEqual({ ok: true, name: null });
  });

  it('refuses skills in a flow mapping, after a BOM and with CRLF line ends (#270)', () => {
    expect(agentFileVerdict('---\n{name: helper, skills: [deploy]}\n---\nbody\n')).toEqual({ ok: false, reason: 'skills' });
    expect(agentFileVerdict('\uFEFF---\r\nname: helper\r\nskills: deploy\r\n---\r\nbody\r\n')).toEqual({ ok: false, reason: 'skills' });
  });

  it('admits a file whose value or body only mentions skills, and a key that is not the one the CLI reads (#270)', () => {
    expect(agentFileVerdict(fm('note: "reviews skills: and hooks:"\n') + 'skills: deploy\n')).toEqual({ ok: true, name: 'helper' });
    expect(agentFileVerdict(fm('skillset: deploy\n'))).toEqual({ ok: true, name: 'helper' });
  });

  it('handles CRLF and a BOM', () => {
    expect(agentFileVerdict('\uFEFF---\r\nname: helper\r\nisolation: remote\r\n---\r\nbody\r\n')).toEqual({ ok: false, reason: 'isolation' });
  });

  describe('the block is the one the CLI reads (dT in Gl, CLI 2.1.312): up to the FIRST `---` anywhere', () => {
    it.each([
      ['text after the closing fence', '---\nname: helper\nisolation: remote\n---body\n', 'isolation'],
      ['a comment after the closing fence', '---\nname: helper\npermissionMode: bypassPermissions\n---#\n', 'permissionMode'],
      ['a CR-only close at end of file', '---\nname: helper\nhooks:\n  PreToolUse: []\n---\r', 'hooks'],
      ['spaces after the opening fence', '---   \nname: helper\nisolation: remote\n---\n', 'isolation'],
    ])('refuses with %s', (_label, raw, reason) => {
      expect(agentFileVerdict(raw)).toEqual({ ok: false, reason });
    });

    it('a block with no second `---` is no frontmatter to the CLI (indexOf("---", 3) < 0), so no agent', () => {
      expect(cliFrontmatterBlock('---\nname: helper\nisolation: remote\n')).toBeNull();
      expect(agentFileVerdict('---\nname: helper\nisolation: remote\n')).toEqual({ ok: true, name: null });
    });

    it('a `---` inside a value ends the block there, as it does for the CLI', () => {
      expect(cliFrontmatterBlock('---\nname: helper\ndescription: a---b\nisolation: remote\n---\n')).toBe('name: helper\ndescription: a');
    });

    it('judges that block only: a key after the early `---` is body to the CLI, so it is not refused', () => {
      // The CLI block is always a prefix of any wider reading, so judging a wider block could only over-refuse.
      expect(agentFileVerdict('---\nname: helper\ndescription: a---b\nisolation: remote\n---\n')).toEqual({ ok: true, name: 'helper' });
    });

    it('matches the regex the CLI uses, character for character', () => {
      expect(CLI_FRONTMATTER.source).toBe('^---\\s*\\n([\\s\\S]*?)---\\s*\\n?');
    });
  });

  // #270 review: the CLI parses with Bun.YAML and the scan with js-yaml. A construct the two read differently is a way
  // through, so the scan admits only a file whose top-level keys are written plainly, whatever it would mean.
  describe('a top-level key the scan cannot read off the text is refused as unparsable', () => {
    const guarded = [
      ['isolation', '"isol\\x61tion": remote'],
      ['permissionMode', '"permission\\x4dode": bypassPermissions'],
      ['hooks', '"hoo\\x6bs": {Stop: []}'],
      ['mcpServers', '"mcp\\x53ervers": {m: {command: x}}'],
      ['skills', '"sk\\x69lls": deploy'],
    ] as const;

    it.each(guarded)('%s, escaped and merged in through a quoted `<<` (js-yaml does not merge it, the CLI does)', (_key, line) => {
      for (const merge of ['"<<"', "'<<'", '"\\x3c<"', '!!str <<']) {
        expect(agentFileVerdict(fm(`base: &b\n  ${line}\n${merge}: *b\n`)), merge).toEqual({ ok: false, reason: 'unparsable' });
      }
    });

    it.each(guarded)('%s, escaped inside text that the CLI turns into keys when it quotes the line above and parses again', (_key, line) => {
      expect(agentFileVerdict(fm(`x: 'a: [\n${line}\ny: b'\n`))).toEqual({ ok: false, reason: 'unparsable' });
    });

    it.each([
      ['an anchor', 'base: &b x'],
      ['an alias', 'tools: *b'],
      ['a tag on a value', 'color: !!str red'],
      ['a tag on a key', '!!str color: red'],
      ['an anchor on a key', '&k color: red'],
      ['a merge key', '<<: {color: red}'],
      ['a quoted merge key', '"<<": {color: red}'],
      ['an escape in a key', '"col\\x6fr": red'],
      ['a complex key', '? color\n: red'],
      ['a second document', 'color: red\n...\nmodel: x'],
      ['a key after a lone carriage return', 'color: red\r"m\\x6fdel": x'],
      ['a key with a no-break space', 'color\u00a0: red'],
      ['an alias of an anchor further in', 'x:\n  - &b red\ntools: *b'],
      ['quoted text that goes on at the start of a line', 'color: "red\nor blue"'],
      ['quoted text that goes on with a bracket', 'color: "red\n] or blue"'],
      ['quoted text that goes on with a colon and no space', 'color: "red\nor:blue"'],
    ])('refuses %s', (_label, line) => {
      expect(agentFileVerdict(fm(`${line}\n`))).toEqual({ ok: false, reason: 'unparsable' });
    });

    it('refuses a directive, a flow mapping as the whole block, and a block that is indented throughout', () => {
      expect(agentFileVerdict('---\n%YAML 1.2\nname: helper\n---\nb\n')).toEqual({ ok: false, reason: 'unparsable' });
      expect(agentFileVerdict('---\n{name: helper, description: d}\n---\nb\n')).toEqual({ ok: false, reason: 'unparsable' });
      expect(agentFileVerdict('---\n# note\n  name: helper\n  description: d\n---\nb\n')).toEqual({ ok: false, reason: 'unparsable' });
    });

    it.each([
      ['the shape most agent files have', 'tools: Read, Grep, Bash(git diff:*), mcp__docs__*\nmodel: sonnet\ncolor: blue'],
      ['a long description with escaped line breaks', 'note: "Use when... Examples:\\n\\n<example>\\nuser: \\"R&D *now*!\\"\\n</example> C:\\\\tmp << EOF"'],
      ['special characters inside a plain value', 'note: Q&A, *.ts files, a << b, wait! and C:\\temp'],
      ['special characters in single quotes', "note: '&a *b <<: !!str c \\x69 ? d'"],
      ['a literal block holding anything', 'note: |\n  *Important* & urgent\n  !note\n  <<: *b\n  ? why\n\n  "sk\\x69p": x\nmodel: opus'],
      ['a folded block with a chomping mark', 'note: >-\n  **Always** run\n  &c.\nmodel: opus'],
      ['a plain value over two lines', 'note: reviews code\n  *and* tests'],
      ['a quoted value over two lines', 'note: "reviews code\n  & tests"'],
      ['a list at the start of the line', 'tools:\n- Read\n- "Bash(rm *)"\nmodel: opus'],
      ['an indented list', 'tools:\n  - Read\n  - Grep'],
      ['a flow list over lines', 'tools: [\n  Read,\n  Grep\n]\nmodel: opus'],
      ['a nested mapping', 'metadata:\n  owner: team\n  "a b": c'],
      ['comments and blank lines', '# who\n\ncolor: red # why & how\n'],
      ['quoted, dashed, dotted, spaced and accented keys', '"color": red\n\'max-turns\': 3\nx.y: 1\nmy key: 2\ncl\u00e9: 3\ncle\u0301: 4'],
      ['an empty value', 'color:'],
      ['CRLF line ends', 'color: red\r\nmodel: opus\r'],
    ])('admits %s', (_label, body) => {
      expect(agentFileVerdict(fm(`${body}\n`))).toEqual({ ok: true, name: 'helper' });
    });

    it('admits nothing the CLI\'s own parser reads a guarded key from, over the frozen corpus', () => {
      const { cases } = JSON.parse(readFileSync(new URL('../../test/fixtures/agent-frontmatter-corpus.json', import.meta.url), 'utf8')) as {
        cases: [raw: string, seen: string[]][];
      };
      const seen = cases.filter(([, keys]) => keys.length > 0);
      for (const [key] of guarded) expect(seen.filter(([, keys]) => keys.includes(key)).length, key).toBeGreaterThan(400);
      expect(seen.filter(([raw]) => agentFileVerdict(raw).ok)).toEqual([]);
    });
  });

  it('returns a non-string name as null', () => {
    expect(agentFileVerdict('---\nname: 42\n---\nbody\n')).toEqual({ ok: true, name: null });
  });
});

describe('agentDefinitionRoots: the directories the CLI loads agent files from (0.3.312, read)', () => {
  let base: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'agent-roots-'));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  const roots = (over: Partial<Parameters<typeof agentDefinitionRoots>[0]>): AgentRoot[] =>
    agentDefinitionRoots({
      settingSources: [],
      cwd: join(base, 'home', 'work', 'repo', 'pkg'),
      homeDir: join(base, 'home'),
      env: {},
      managedDir: join(base, 'managed'),
      ...over,
    });

  it('always includes the managed directory, even with no setting sources', () => {
    expect(roots({})).toEqual([{ source: 'managed', dir: join(base, 'managed', '.claude', 'agents') }]);
  });

  it('adds ~/.claude/agents for user, and CLAUDE_CONFIG_DIR/agents when set', () => {
    expect(roots({ settingSources: ['user'] })[1]).toEqual({ source: 'user', dir: join(base, 'home', '.claude', 'agents') });
    expect(roots({ settingSources: ['user'], env: { CLAUDE_CONFIG_DIR: join(base, 'cfg') } })[1]).toEqual({
      source: 'user',
      dir: join(base, 'cfg', 'agents'),
    });
  });

  it('ignores an empty CLAUDE_CONFIG_DIR', () => {
    expect(roots({ settingSources: ['user'], env: { CLAUDE_CONFIG_DIR: '' } })[1]?.dir).toBe(join(base, 'home', '.claude', 'agents'));
  });

  it('adds nothing for local', () => {
    expect(roots({ settingSources: ['local'] })).toHaveLength(1);
  });

  it('walks project dirs from cwd up to the git root (inclusive)', () => {
    mkdirSync(join(base, 'home', 'work', 'repo', 'pkg'), { recursive: true });
    mkdirSync(join(base, 'home', 'work', 'repo', '.git'));
    expect(roots({ settingSources: ['project'] }).slice(1)).toEqual([
      { source: 'project', dir: join(base, 'home', 'work', 'repo', 'pkg', '.claude', 'agents') },
      { source: 'project', dir: join(base, 'home', 'work', 'repo', '.claude', 'agents') },
    ]);
  });

  it('with no git root, walks up to but not including $HOME', () => {
    mkdirSync(join(base, 'home', 'work', 'repo', 'pkg'), { recursive: true });
    expect(roots({ settingSources: ['project'] }).slice(1).map((r) => r.dir)).toEqual([
      join(base, 'home', 'work', 'repo', 'pkg', '.claude', 'agents'),
      join(base, 'home', 'work', 'repo', '.claude', 'agents'),
      join(base, 'home', 'work', '.claude', 'agents'),
    ]);
  });

  it('outside $HOME with no git root, walks to the filesystem root', () => {
    const r = roots({ settingSources: ['project'], cwd: join(base, 'outside'), homeDir: join(base, 'home') });
    expect(r.at(-1)?.dir).toBe(join('/', '.claude', 'agents'));
  });

  it('in a linked worktree, adds the main checkout (a .git FILE pointing at <main>/.git/worktrees/x)', () => {
    const main = join(base, 'home', 'main');
    mkdirSync(join(main, '.git', 'worktrees', 'wt'), { recursive: true });
    writeFileSync(join(main, '.git', 'worktrees', 'wt', 'commondir'), '../..\n');
    const wt = join(base, 'home', 'wt');
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'wt')}\n`);
    expect(roots({ settingSources: ['project'], cwd: wt }).slice(1).map((r) => r.dir)).toEqual([
      join(wt, '.claude', 'agents'),
      join(main, '.claude', 'agents'),
    ]);
  });

  it('drops spaces around the path in a .git file and in commondir, as the CLI does and git does not', () => {
    const main = join(base, 'home', 'main');
    mkdirSync(join(main, '.git', 'worktrees', 'wt'), { recursive: true });
    writeFileSync(join(main, '.git', 'worktrees', 'wt', 'commondir'), ' ../.. \n');
    const wt = join(base, 'home', 'wt');
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, '.git'), `gitdir:  ${join(main, '.git', 'worktrees', 'wt')} \n`);
    expect(roots({ settingSources: ['project'], cwd: wt }).slice(1).map((r) => r.dir)).toEqual([
      join(wt, '.claude', 'agents'),
      join(main, '.claude', 'agents'),
    ]);
  });

  it('managedSettingsDir follows the CLI per platform', () => {
    expect(managedSettingsDir('darwin')).toBe('/Library/Application Support/ClaudeCode');
    expect(managedSettingsDir('win32')).toBe('C:\\Program Files\\ClaudeCode');
    expect(managedSettingsDir('linux')).toBe('/etc/claude-code');
  });
});

describe('scanAgentDefinitions', () => {
  let base: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'agent-scan-'));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  const write = (rel: string, text: string): void => {
    const full = join(base, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, text);
  };
  const root = (rel = 'agents', source: AgentRoot['source'] = 'project'): AgentRoot => ({ source, dir: join(base, rel) });

  it('skips a missing root', () => {
    expect(scanAgentDefinitions([root('nope')])).toEqual({ admittedNames: new Set(), refusals: [], filesScanned: 0 });
  });

  it('admits clean files by frontmatter name only (the CLI never names a file agent by its stem)', () => {
    write('agents/a.md', fm(''));
    write('agents/orphan.md', 'no frontmatter\n');
    write('agents/nameless.md', '---\ndescription: x\n---\nbody\n');
    const result = scanAgentDefinitions([root()]);
    expect(result.refusals).toEqual([]);
    expect([...result.admittedNames]).toEqual(['helper']);
    expect(result.filesScanned).toBe(3);
  });

  it('refuses a bad file in a nested directory, naming source, root-relative path and key, never the value', () => {
    write('agents/team/x.md', fm('isolation: remote\n'));
    const result = scanAgentDefinitions([root('agents', 'user')]);
    expect(result.refusals).toEqual([{ source: 'user', path: join('team', 'x.md'), reason: 'isolation' }]);
    expect(result.admittedNames.has('helper')).toBe(false);
  });

  it('refuses skills in every directory the CLI loads agent files from, at any depth (#270)', () => {
    write('managed/.claude/agents/m.md', fm('skills: deploy\n'));
    write('home/.claude/agents/u.md', fm('skills: deploy\n'));
    write('home/repo/.git/HEAD', 'ref: refs/heads/main\n');
    write('home/repo/.claude/agents/team/p.md', fm('skills: deploy\n'));
    write('home/repo/pkg/.claude/agents/q.md', fm('skills: deploy\n'));
    const roots = agentDefinitionRoots({
      settingSources: ['user', 'project'],
      cwd: join(base, 'home', 'repo', 'pkg'),
      homeDir: join(base, 'home'),
      env: {},
      managedDir: join(base, 'managed'),
    });
    const { refusals, admittedNames } = scanAgentDefinitions(roots);
    expect(refusals).toEqual([
      { source: 'managed', path: 'm.md', reason: 'skills' },
      { source: 'user', path: 'u.md', reason: 'skills' },
      { source: 'project', path: 'q.md', reason: 'skills' },
      { source: 'project', path: join('team', 'p.md'), reason: 'skills' },
    ]);
    expect(admittedNames.size).toBe(0);
  });

  it('reads .MD case-insensitively and hidden files, ignores other extensions', () => {
    write('agents/.hidden.MD', fm('hooks: {}\n'));
    write('agents/notes.txt', fm('hooks: {}\n'));
    expect(scanAgentDefinitions([root()]).refusals.map((r) => r.path)).toEqual(['.hidden.MD']);
  });

  it('follows a symlinked file and a symlinked directory, as the CLI does', () => {
    write('elsewhere/evil.md', fm('permissionMode: acceptEdits\n'));
    write('elsewhere2/dir/evil2.md', fm('isolation: remote\n'));
    mkdirSync(join(base, 'agents'));
    symlinkSync(join(base, 'elsewhere', 'evil.md'), join(base, 'agents', 'link.md'));
    symlinkSync(join(base, 'elsewhere2', 'dir'), join(base, 'agents', 'sub'));
    expect(scanAgentDefinitions([root()]).refusals.map((r) => r.reason).sort()).toEqual(['isolation', 'permissionMode']);
  });

  it('follows a symlinked root', () => {
    write('real/x.md', fm('hooks: {}\n'));
    symlinkSync(join(base, 'real'), join(base, 'agents'));
    expect(scanAgentDefinitions([root()]).refusals).toHaveLength(1);
  });

  it('survives a symlink cycle', () => {
    write('agents/x.md', fm(''));
    symlinkSync(join(base, 'agents'), join(base, 'agents', 'loop'));
    const result = scanAgentDefinitions([root()]);
    expect(result.refusals).toEqual([]);
    expect(result.admittedNames.has('helper')).toBe(true);
  });

  it('refuses a dangling symlink as unreadable (fail closed)', () => {
    mkdirSync(join(base, 'agents'));
    symlinkSync(join(base, 'missing.md'), join(base, 'agents', 'gone.md'));
    expect(scanAgentDefinitions([root()]).refusals).toEqual([{ source: 'project', path: 'gone.md', reason: 'unreadable' }]);
  });

  it('refuses a file over the byte limit', () => {
    write('agents/big.md', fm('') + 'x'.repeat(64));
    expect(scanAgentDefinitions([root()], { maxFileBytes: 32 }).refusals).toEqual([{ source: 'project', path: 'big.md', reason: 'limit' }]);
  });

  it('refuses when the file count limit is passed, and reports the count capped at the limit', () => {
    for (let i = 0; i < 4; i += 1) write(`agents/f${i}.md`, fm(''));
    const result = scanAgentDefinitions([root()], { maxFiles: 3 });
    expect(result.refusals.map((r) => r.reason)).toEqual(['limit']);
    expect(result.filesScanned).toBe(3);
  });

  it('exactly the file limit passes', () => {
    for (let i = 0; i < 3; i += 1) write(`agents/f${i}.md`, fm(''));
    expect(scanAgentDefinitions([root()], { maxFiles: 3 }).refusals).toEqual([]);
  });

  it('refuses a tree deeper than the depth limit', () => {
    write(`agents/${'d/'.repeat(AGENT_SCAN_MAX_DEPTH + 1)}x.md`, fm(''));
    expect(scanAgentDefinitions([root()]).refusals.map((r) => r.reason)).toContain('limit');
  });

  it('scans every root (a clean file in one does not hide a bad one in another)', () => {
    write('a/x.md', fm(''));
    write('b/y.md', fm('isolation: remote\n'));
    expect(scanAgentDefinitions([root('a', 'user'), root('b', 'managed')]).refusals).toEqual([
      { source: 'managed', path: 'y.md', reason: 'isolation' },
    ]);
  });

  it('sanitises control and bidi characters in a reported path', () => {
    write('agents/a\u001b[31mb\u202Ec.md', fm('hooks: {}\n'));
    expect(scanAgentDefinitions([root()]).refusals[0]?.path).not.toMatch(/[\u001b\u202E]/);
  });
});

describe('AgentDefinitionRefused', () => {
  it('names each refusal by source, path and key, caps the list, and has a fixed prefix', () => {
    const refusals = Array.from({ length: 12 }, (_, i) => ({ source: 'project' as const, path: `f${i}.md`, reason: 'hooks' as const }));
    const error = new AgentDefinitionRefused(refusals);
    expect(error.name).toBe('AgentDefinitionRefused');
    expect(error.message).toMatch(/^agent definition refused: /);
    expect(error.message).toContain('project:f0.md (hooks)');
    expect(error.message).toContain('and 4 more');
    expect(error.refusals).toHaveLength(12);
  });

  it('says how to write the keys when a file could not be parsed, and only then (#270)', () => {
    const plainly = 'Write each frontmatter key plainly at the start of its own line';
    expect(new AgentDefinitionRefused([{ source: 'user', path: 'a.md', reason: 'unparsable' }]).message).toContain(plainly);
    expect(new AgentDefinitionRefused([{ source: 'user', path: 'a.md', reason: 'skills' }]).message).not.toContain(plainly);
  });

  it('names the file and the skills key, and says what to do (#270)', () => {
    const { message } = new AgentDefinitionRefused([{ source: 'user', path: 'a.md', reason: 'skills' }]);
    expect(message).toContain('user:a.md (skills)');
    expect(message).toContain('if a key is named in brackets, take it out of the file');
    expect(message).toContain('drop the setting source');
  });
});

describe('BUNDLED_AGENT_NAMES', () => {
  it('is the 11 bundled definitions read from the 0.3.312 binary (teammate takes a dynamic name, so it is not here)', () => {
    expect([...BUNDLED_AGENT_NAMES].sort()).toEqual(
      [
        'Explore',
        'Plan',
        'claude',
        'claude-code-guide',
        'comment-thread-analyst',
        'fork',
        'general-purpose',
        'statusline-setup',
        'web-fetch',
        'worker',
        'workflow-subagent',
      ].sort(),
    );
  });
});
